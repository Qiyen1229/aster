import type { Budget, Transaction } from '@/db/types';
import { buildSchedule, periodTotal } from '@/domain/installment';
import { loanStatus, simulatePrepayment } from '@/domain/loan';
import { accountingMonth, addDays } from '@/domain/period';
import { occurrences } from '@/domain/recurrence';
import {
  balanceLine,
  baseOnly,
  blockedStep,
  dateOrNull,
  findAccount,
  findCategory,
  fmt,
  minorOf,
  num,
  spentInMonth,
  str,
  usableCat,
} from './helpers';
import type { AgentData, ResolvedStep, ToolName, Work } from './types';

function stripBase(b: Budget): Omit<Budget, 'id' | 'createdAt' | 'updatedAt'> {
  const { id: _i, createdAt: _c, updatedAt: _u, ...rest } = b;  
  return rest;
}

export function setBudget(a: Record<string, unknown>, d: AgentData, work: Transaction[], draftBudgets: Budget[]): ResolvedStep {
  const blocked = (why: string): ResolvedStep => ({ op: null, preview: { tool: 'set_budget', title: '設定預算', lines: [], warnings: [], blocked: why } });
  const amount = num(a.amount);
  if (!(amount > 0)) return blocked('預算金額必須大於 0');
  const catName = str(a.category);
  const cat = catName ? findCategory(d.categories, catName, 'expense') : undefined;
  if (catName && !cat) return blocked(`找不到支出分類「${catName}」`);
  const pctRaw = num(a.alert_percent);
  const pct = pctRaw >= 1 && pctRaw <= 100 ? Math.round(pctRaw) : 80;
  const cur = d.baseCurrency;
  const amountMinor = minorOf(amount, cur);
  const catMap = new Map(d.categories.map((c) => [c.id, c]));
  const categoryId = cat?.id ?? '';
  const existing = draftBudgets.find((b) => b.active && b.periodType === 'month' && !b.projectId && b.categoryId === categoryId);
  if (existing?.id.startsWith('draft-')) return blocked('同一份計畫裡已經設定過這個分類的預算了');
  const name = existing?.name ?? (cat ? `${cat.name}預算` : '每月總預算');
  const month = accountingMonth(d.today, d.monthStartDay);
  const spent = spentInMonth(work, categoryId, catMap, month);
  const used = Math.round((spent / amountMinor) * 100);
  const lines = [
    existing ? `把「${existing.name}」從 ${fmt(existing.amountMinor, cur)} 調成 ${fmt(amountMinor, cur)}／月` : `新增每月預算 ${fmt(amountMinor, cur)}（${cat ? `分類「${cat.name}」` : '全部支出'}）`,
    `花到 ${pct}% 時提醒你`,
    `本月已花 ${fmt(spent, cur)}（用掉 ${used}%）${used > 100 ? '，新額度一建立就已超支' : used >= pct ? `，一建立就會超過 ${pct}% 提醒線` : ''}`,
    '帳戶餘額：不受影響',
  ];
  const warnings: string[] = [];
  if (existing && existing.alertPercents[0] !== undefined && existing.alertPercents[0] !== pct) warnings.push(`提醒門檻會從 ${existing.alertPercents[0]}% 改成 ${pct}%`);
  const input: Omit<Budget, 'id' | 'createdAt' | 'updatedAt'> = existing
    ? { ...stripBase(existing), amountMinor, alertPercents: [pct] }
    : { name, periodType: 'month', startDate: `${d.today.slice(0, 8)}01`, amountMinor, currency: cur, categoryId, projectId: '', rollover: false, alertPercents: [pct], active: 1 };
  // 模擬：後面的步驟看得到這個預算
  if (existing) Object.assign(existing, { amountMinor, alertPercents: [pct] });
  else draftBudgets.push({ ...input, id: `draft-${draftBudgets.length}`, createdAt: 0, updatedAt: 0 });
  return {
    op: { kind: 'budget', id: existing?.id, input },
    preview: { tool: 'set_budget', title: existing ? `調整「${existing.name}」為 ${fmt(amountMinor, cur)}` : `新增「${name}」${fmt(amountMinor, cur)}／月`, lines, warnings, budgetChanges: 1 },
  };
}

export function addRecurring(a: Record<string, unknown>, d: AgentData): ResolvedStep {
  const blocked = (why: string): ResolvedStep => ({ op: null, preview: { tool: 'add_recurring', title: '建立週期帳目', lines: [], warnings: [], blocked: why } });
  const name = str(a.name).slice(0, 30);
  const amount = num(a.amount);
  if (!name || !(amount > 0)) return blocked('名稱或金額不正確');
  const kind = a.kind === 'income' ? 'income' : 'expense';
  let cat = str(a.category) ? findCategory(d.categories, str(a.category), kind) : undefined;
  let catNote = '';
  if (!cat && !str(a.category)) {
    // 使用者沒說分類（例如「建立每月 12 號 Netflix 390 的訂閱」）：訂閱類優先找「訂閱」，否則放「其他」，並在預覽提醒
    cat = (a.kind === 'subscription' ? d.categories.find((c) => c.kind === kind && usableCat(c) && /訂閱/.test(c.name)) : undefined) ?? d.categories.find((c) => c.kind === kind && usableCat(c) && /^其他/.test(c.name));
    if (cat) catNote = `你沒有指定分類，先放在「${cat.name}」，之後可到週期帳目修改`;
  }
  if (!cat) return blocked(str(a.category) ? `找不到${kind === 'income' ? '收入' : '支出'}分類「${str(a.category)}」` : '請說明要記在哪個分類');
  const acc = (str(a.account) ? findAccount(d.accounts, str(a.account)) : undefined) ?? d.accounts.find((x) => x.id === d.defaultAccountId && !x.archived) ?? d.accounts.find((x) => !x.archived && !x.deletedAt && (x.type === 'bank' || x.type === 'cash'));
  if (!acc) return blocked('找不到可用的帳戶');
  const freq = a.freq === 'week' || a.freq === 'year' ? a.freq : 'month';
  const startGiven = dateOrNull(a.start_date);
  const dayRaw = num(a.day);
  const day = freq === 'month' && dayRaw >= 1 && dayRaw <= 31 ? Math.round(dayRaw) : null;
  // 第一次發生日：有給就用；每月幾號 → 今天（含）之後最近的那天；否則今天
  let start = startGiven ?? d.today;
  const rule = freq === 'month'
    ? { freq: 'month' as const, interval: 1, ...(day ? { byMonthDay: day, monthEndPolicy: 'clamp' as const } : {}) }
    : freq === 'week' ? { freq: 'week' as const, interval: 1 } : { freq: 'year' as const, interval: 1 };
  if (!startGiven && day) {
    const first = occurrences(rule, `${d.today.slice(0, 8)}01`, d.today, addDays(d.today, 400), 1)[0];
    if (first) start = first;
  }
  const next = occurrences(rule, start, d.today, addDays(d.today, 800), 3);
  const cur = acc.currency;
  const amountMinor = minorOf(amount, cur);
  const warnings: string[] = catNote ? [catNote] : [];
  const dup = d.recurring.find((r) => r.active && r.name.trim().toLowerCase() === name.toLowerCase());
  if (dup) warnings.push(`已經有一條同名的週期帳目「${dup.name}」，執行後會有兩條；要取代請先到「規劃 → 週期」刪掉舊的`);
  const freqText = freq === 'month' ? `每月${day ? ` ${day} 號` : ''}` : freq === 'week' ? '每週' : '每年';
  return {
    op: {
      kind: 'recurring',
      input: {
        kind: a.kind === 'subscription' ? 'subscription' : 'normal', name, mode: 'confirm', remindDaysBefore: 3, active: 1, startDate: start, rule,
        template: { type: kind, accountId: acc.id, categoryId: cat.id, amountMinor, currency: cur, note: name },
        ...(a.kind === 'subscription' ? { subscription: { service: name, priceHistory: [{ date: d.today, amountMinor }] } } : {}),
      },
    },
    preview: {
      tool: 'add_recurring', title: `建立週期帳目「${name}」${freqText} ${fmt(amountMinor, cur)}`,
      lines: [`分類「${cat.name}」，帳戶「${acc.name}」`, next.length ? `接下來的日期：${next.join('、')}` : '找不到下一次日期',
        '到期時提醒你確認入帳，不會自動記帳', '帳戶餘額：現在不受影響（到期確認後才會入帳）'],
      warnings, rulesCreated: 1,
    },
  };
}

export function manageRecurringTool(a: Record<string, unknown>, d: AgentData, W: Work): ResolvedStep {
  const tool: ToolName = 'manage_recurring';
  const title = '管理週期帳目';
  const name = str(a.name);
  const same = d.recurring.filter((r) => r.name.trim() === name);
  if (!same.length) return blockedStep(tool, title, `找不到週期帳目「${name}」`);
  if (same.length > 1) return blockedStep(tool, title, `有 ${same.length} 條同名的「${name}」，請先到「規劃 → 週期」改名`);
  const r = same[0];
  const action = a.action;
  const cur = r.template.currency ?? d.baseCurrency;
  const acc = d.accounts.find((x) => x.id === r.template.accountId);
  const pending = [...r.pendingDates].sort();
  const pickDate = (): string | null => {
    const given = dateOrNull(a.date);
    if (given) return pending.includes(given) ? given : null;
    return pending[0] ?? null;
  };
  if (action === 'confirm' || action === 'skip') {
    const date = pickDate();
    if (!date) return blockedStep(tool, title, dateOrNull(a.date) ? `「${name}」沒有 ${dateOrNull(a.date)} 這期待確認` : `「${name}」目前沒有待確認的期數`);
    const amtRaw = num(a.amount);
    const amountMinor = action === 'confirm' && amtRaw > 0 ? minorOf(amtRaw, cur) : undefined;
    if (action === 'skip') {
      r.pendingDates = r.pendingDates.filter((x) => x !== date);
      return {
        op: { kind: 'recurring_manage', ruleId: r.id, action: 'skip', date },
        preview: { tool, title: `略過「${name}」${date} 這期`, lines: ['這期不入帳，從待確認移除', '帳戶餘額：不受影響'], warnings: ['略過的那期不會自動補回；執行後可按「還原」救回'] },
      };
    }
    const amt = amountMinor ?? r.template.amountMinor ?? 0;
    const warnings: string[] = [];
    const lines = [`${date} 這期入帳 ${fmt(amt, cur)}${amountMinor !== undefined ? `（原 ${fmt(r.template.amountMinor ?? 0, cur)}）` : ''}`];
    if (acc) {
      const before = W.balances.get(acc.id) ?? acc.balanceMinor;
      const after = before + (r.template.type === 'income' ? amt : -amt);
      W.balances.set(acc.id, after);
      lines.push(balanceLine(acc, before, after, warnings));
    }
    if (r.kind === 'subscription' && amountMinor !== undefined && amountMinor !== r.template.amountMinor) {
      lines.push(`訂閱價格更新為 ${fmt(amountMinor, cur)}，之後每期以新價格入帳（會記錄價格歷史）`);
      r.template = { ...r.template, amountMinor };
    }
    r.pendingDates = r.pendingDates.filter((x) => x !== date);
    return {
      op: { kind: 'recurring_manage', ruleId: r.id, action: 'confirm', date, amountMinor },
      preview: { tool, title: `確認入帳「${name}」${date}`, lines, warnings, txCreated: 1, accountsTouched: acc ? 1 : 0, accountIds: acc ? [acc.id] : [] },
    };
  }
  if (action === 'pause' || action === 'resume') {
    const pause = action === 'pause';
    if (pause && !r.active) return blockedStep(tool, title, `「${name}」已經暫停了`);
    if (!pause && r.active) return blockedStep(tool, title, `「${name}」已經是啟用狀態`);
    r.active = pause ? 0 : 1;
    return {
      op: { kind: 'recurring_manage', ruleId: r.id, action },
      preview: { tool, title: `${pause ? '暫停' : '恢復'}「${name}」`, lines: [pause ? '暫停後到期不會入帳、不會提醒，隨時可以恢復' : '恢復後到期會照常入帳／提醒', '帳戶餘額：現在不受影響'], warnings: [] },
    };
  }
  if (action === 'delete') {
    return {
      op: { kind: 'recurring_manage', ruleId: r.id, action: 'delete' },
      preview: { tool, title: `刪除週期帳目「${name}」`, lines: ['之後不會再產生新的期數', '已經入帳的帳目會保留', '執行後可按「還原」把規則整條救回來'], warnings: [] },
    };
  }
  if (action === 'edit') {
    const amtRaw = num(a.amount), dayRaw = num(a.day);
    const amountMinor = amtRaw > 0 ? minorOf(amtRaw, cur) : undefined;
    const day = dayRaw >= 1 && dayRaw <= 31 ? Math.round(dayRaw) : undefined;
    const mode = a.mode === 'auto' || a.mode === 'confirm' ? a.mode : undefined;
    if (amountMinor === undefined && day === undefined && !mode) return blockedStep(tool, title, '請說明要改什麼（金額、每月幾號、自動入帳或待確認）');
    if (day !== undefined && r.rule.freq !== 'month') return blockedStep(tool, title, '這條不是每月週期，不能改「幾號」');
    const lines: string[] = [];
    if (amountMinor !== undefined) lines.push(`金額 ${fmt(r.template.amountMinor ?? 0, cur)} → ${fmt(amountMinor, cur)}`);
    if (day !== undefined) lines.push(`每月 ${r.rule.freq === 'month' ? r.rule.byMonthDay ?? '（未設）' : ''} 號 → ${day} 號`);
    if (mode) lines.push(mode === 'auto' ? '改成自動入帳：到期直接記帳，不再等確認' : '改成待確認：到期先通知，確認後才入帳');
    lines.push('帳戶餘額：現在不受影響（下一期開始生效）');
    return {
      op: { kind: 'recurring_manage', ruleId: r.id, action: 'edit', amountMinor, day, mode },
      preview: { tool, title: `修改週期帳目「${name}」`, lines, warnings: [] },
    };
  }
  return blockedStep(tool, title, '不支援的操作');
}

export function addInstallmentTool(a: Record<string, unknown>, d: AgentData, W: Work): ResolvedStep {
  const tool: ToolName = 'add_installment';
  const title = '建立分期付款';
  const name = str(a.name).slice(0, 30);
  const acc = findAccount(d.accounts, str(a.account));
  const amount = num(a.amount);
  const periods = Math.round(num(a.periods));
  if (!name || !(amount > 0)) return blockedStep(tool, title, '請說明名稱與總金額');
  if (!acc) return blockedStep(tool, title, str(a.account) ? `找不到帳戶「${str(a.account)}」` : '請說明扣款帳戶');
  if (!baseOnly(acc, d)) return blockedStep(tool, title, '外幣分期請到「規劃 → 分期」建立（需要匯率）');
  if (!(periods >= 2 && periods <= 60)) return blockedStep(tool, title, '期數要介於 2 到 60 期');
  const apr = Math.max(0, num(a.apr) || 0);
  if (apr > 50) return blockedStep(tool, title, '年利率不合理（超過 50%），請確認');
  const fee = Math.max(0, num(a.fee) || 0);
  const firstDate = dateOrNull(a.first_date) ?? d.today;
  const cat = str(a.category) ? findCategory(d.categories, str(a.category), 'expense') : d.categories.find((c) => c.kind === 'expense' && usableCat(c) && /^其他/.test(c.name));
  if (!cat) return blockedStep(tool, title, str(a.category) ? `找不到支出分類「${str(a.category)}」` : '請說明分類');
  const principalMinor = minorOf(amount, acc.currency);
  const schedule = buildSchedule({ principalMinor, periods, aprDec: String(apr), feeMinor: minorOf(fee, acc.currency), feeMode: 'first', firstDate });
  const dueNow = schedule.filter((s) => s.date <= d.today);
  const warnings: string[] = [];
  const lines = [`總本金 ${fmt(principalMinor, acc.currency)}，${periods} 期，年利率 ${apr}%${fee > 0 ? `，手續費 ${fmt(minorOf(fee, acc.currency), acc.currency)}（第一期收取）` : ''}`,
    `第一期 ${firstDate}，每期約 ${fmt(periodTotal(schedule[0]), acc.currency)}${apr > 0 ? '（本息平均攤還）' : ''}`];
  if (dueNow.length) {
    const amt = dueNow.reduce((s, x) => s + periodTotal(x), 0);
    const before = W.balances.get(acc.id) ?? acc.balanceMinor;
    W.balances.set(acc.id, before - amt);
    lines.push(`已到期的 ${dueNow.length} 期會立刻入帳（共 ${fmt(amt, acc.currency)}）`, balanceLine(acc, before, before - amt, warnings));
  } else lines.push('帳戶餘額：現在不受影響（第一期到期才入帳）');
  lines.push('之後每期到期自動記帳，可在「規劃 → 分期」查看攤還表');
  return {
    op: { kind: 'installment', input: { name, accountId: acc.id, categoryId: cat.id, principalMinor, currency: acc.currency, periods, aprDec: String(apr), feeMinor: minorOf(fee, acc.currency), feeMode: 'first', firstDate } },
    preview: { tool, title: `建立分期「${name}」${periods} 期`, lines, warnings, txCreated: dueNow.length, accountsTouched: dueNow.length ? 1 : 0, accountIds: dueNow.length ? [acc.id] : [] },
  };
}

export function prepayment(a: Record<string, unknown>, d: AgentData): ResolvedStep {
  const base = (lines: string[], blocked?: string): ResolvedStep => ({ op: null, preview: { tool: 'prepayment_sim', title: '貸款提前還款試算', lines, warnings: [], readonly: true, blocked } });
  const acc = findAccount(d.accounts, str(a.account));
  if (!acc) return base([], `找不到帳戶「${str(a.account)}」`);
  if (!acc.loan) return base([], `「${acc.name}」沒有設定貸款資料（本金、年利率、期數、首期日），請先到帳戶補上`);
  const st = loanStatus(acc.loan, acc.balanceMinor, d.today);
  if (!st || st.actualBalanceMinor <= 0) return base([], `「${acc.name}」目前沒有欠款或貸款資料不完整`);
  const cur = acc.currency;
  const lump = minorOf(Math.max(0, num(a.lump_sum) || 0), cur), extra = minorOf(Math.max(0, num(a.extra_monthly) || 0), cur);
  if (!lump && !extra) return base([], '請說明要一次還多少，或每月多還多少');
  const sim = simulatePrepayment({ balanceMinor: st.actualBalanceMinor, aprDec: acc.loan.aprDec, paymentMinor: st.paymentMinor, lumpMinor: lump, extraMonthlyMinor: extra });
  if (!sim) return base([], '以目前的月付算不出還清時間（月付可能不夠付利息），請確認貸款資料');
  const yrs = (m: number) => `${Math.floor(m / 12) ? `${Math.floor(m / 12)} 年 ` : ''}${m % 12 ? `${m % 12} 個月` : ''}`.trim() || '0 個月';
  const lines = [`目前欠款 ${fmt(st.actualBalanceMinor, cur)}、年利率 ${acc.loan.aprDec}%、月付約 ${fmt(st.paymentMinor, cur)}`,
    `照現在的繳法：還要 ${yrs(sim.baseline.months)}，還要付利息約 ${fmt(sim.baseline.interestMinor, cur)}`];
  if (sim.shorten) lines.push(`① 一次還 ${fmt(lump, cur)}、月付不變 → 縮短 ${yrs(sim.shorten.savedMonths)}，省利息約 ${fmt(sim.shorten.savedInterestMinor, cur)}`);
  if (sim.lowerPayment) lines.push(`② 一次還 ${fmt(lump, cur)}、年限不變 → 月付降 ${fmt(sim.lowerPayment.paymentDropMinor, cur)}，省利息約 ${fmt(sim.lowerPayment.savedInterestMinor, cur)}`);
  if (sim.extra) lines.push(`每月多還 ${fmt(extra, cur)} → 縮短 ${yrs(sim.extra.savedMonths)}，省利息約 ${fmt(sim.extra.savedInterestMinor, cur)}`);
  lines.push('只是試算，不會動你的帳戶；實際以銀行試算為準（可能有提前還款違約金）');
  return { op: null, preview: { tool: 'prepayment_sim', title: `「${acc.name}」提前還款試算`, lines, warnings: [], readonly: true } };
}

export function addRule(a: Record<string, unknown>, d: AgentData, work: Transaction[]): ResolvedStep {
  const blocked = (why: string): ResolvedStep => ({ op: null, preview: { tool: 'add_rule', title: '建立自動分類規則', lines: [], warnings: [], blocked: why } });
  const pattern = str(a.pattern).slice(0, 20);
  if (pattern.length < 2) return blocked('關鍵字至少要兩個字');
  const cat = findCategory(d.categories, str(a.category));
  if (!cat) return blocked(`找不到分類「${str(a.category)}」`);
  const acc = str(a.account) ? findAccount(d.accounts, str(a.account)) : undefined;
  const key = pattern.toLowerCase();
  const warnings: string[] = [];
  const same = (d.rules ?? []).find((r) => r.enabled && r.match === 'contains' && r.keyword.trim().toLowerCase() === key);
  if (same) warnings.push(`已經有一條關鍵字相同的規則（歸到另一個分類時以優先順序較前的為準），執行後會有兩條`);
  // 目前已有幾筆帳目符合（模擬過前面步驟的改分類）：提醒「過去的帳要不要一起改」
  const hits = work.filter((t) => !t.deletedAt && t.type === cat.kind && `${t.note} ${t.merchant ?? ''}`.toLowerCase().includes(key));
  const already = hits.filter((t) => t.categoryId === cat.id).length;
  const lines = [
    `之後記帳時，備註或商家含「${pattern}」→ 自動歸入「${cat.name}」${acc ? `、記到「${acc.name}」` : ''}`,
    hits.length ? `目前近一年有 ${hits.length} 筆帳目含「${pattern}」（其中 ${already} 筆已在「${cat.name}」）；規則只管以後的帳，過去的要改請搭配「改分類」` : `目前近一年沒有帳目含「${pattern}」`,
    '帳戶餘額：不受影響',
  ];
  const existingPriorities = (d.rules ?? []).map((r) => r.priority).filter((p) => Number.isFinite(p));
  const priority = existingPriorities.length ? Math.min(...existingPriorities) - 1 : 1;
  return {
    op: { kind: 'rule', input: { keyword: pattern, match: 'contains', kind: cat.kind, categoryId: cat.id, accountId: acc?.id, priority, enabled: true, status: 'active' } },
    preview: { tool: 'add_rule', title: `新增自動分類規則：「${pattern}」→「${cat.name}」`, lines, warnings, autoRulesCreated: 1 },
  };
}
