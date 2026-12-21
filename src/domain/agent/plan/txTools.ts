import type { Category, Transaction } from '@/db/types';
import { statAmount } from '@/domain/ledger';
import { loanStatus, simulatePrepayment } from '@/domain/loan';
import { accountingMonth } from '@/domain/period';
import {
  balanceLine,
  baseOnly,
  blockedStep,
  budgetCovers,
  countsForBudget,
  dateOrNull,
  findAccount,
  findCategory,
  fmt,
  inRange,
  isDebtAccount,
  minorOf,
  num,
  sampleOf,
  spentInMonth,
  str,
  usableAcc,
  usableCat,
} from './helpers';
import { MAX_AFFECTED, MAX_DELETE, type AgentData, type Op, type ResolvedStep, type ToolName, type Work } from './types';

export function reclassify(a: Record<string, unknown>, d: AgentData, work: Transaction[]): ResolvedStep {
  const wantKind = a.type === 'income' || a.type === 'expense' ? a.type : undefined; // 同名的收入／支出分類不要挑錯
  const to = findCategory(d.categories, str(a.to_category), wantKind) ?? (wantKind ? undefined : findCategory(d.categories, str(a.to_category)));
  const blocked = (why: string): ResolvedStep => ({ op: null, preview: { tool: 'reclassify', title: '批次改分類', lines: [], warnings: [], blocked: why } });
  if (!to) return blocked(`找不到分類「${str(a.to_category)}」`);
  const from = str(a.from_category) ? findCategory(d.categories, str(a.from_category)) : undefined;
  const acc = str(a.account) ? findAccount(d.accounts, str(a.account)) : undefined;
  const kws = (Array.isArray(a.keywords) ? a.keywords : []).map((k) => str(k).toLowerCase()).filter(Boolean).slice(0, 4);
  const ds = dateOrNull(a.date_start), de = dateOrNull(a.date_end);
  if (!kws.length && !from && !acc && !ds && !de) return blocked('沒有任何篩選條件（會變成整本帳都改分類），請描述得更具體');
  const catMap = new Map(d.categories.map((c) => [c.id, c]));

  const hits = work.filter((t) =>
    !t.deletedAt && !t.transferId && !t.stockTradeId && !t.dividendId && !t.categoryId.startsWith('sys-') &&
    t.type === to.kind && t.categoryId !== to.id &&
    (!ds || t.date >= ds) && (!de || t.date <= de) && (!acc || t.accountId === acc.id) &&
    (!from || t.categoryId === from.id || catMap.get(t.categoryId)?.parentId === from.id) &&
    (!kws.length || kws.some((k) => `${t.note} ${t.merchant ?? ''}`.toLowerCase().includes(k))));

  const label = [kws.length ? kws.join('、') : '', from ? `「${from.name}」` : '', acc ? `帳戶「${acc.name}」` : '',
    ds || de ? `${ds ?? ''}～${de ?? ''}` : ''].filter(Boolean).join('、');
  if (!hits.length) return blocked(`找不到符合條件的帳目（${label}）。候選範圍是最近一年；備註與商家名稱都有比對`);
  if (hits.length > MAX_AFFECTED) return blocked(`符合的帳目有 ${hits.length} 筆，超過一次最多 ${MAX_AFFECTED} 筆的上限，請縮小日期範圍`);

  const cur = d.baseCurrency;
  const total = hits.reduce((s, t) => s + (countsForBudget(t) ? statAmount(t) : 0), 0);
  const byFrom = new Map<string, number>();
  for (const t of hits) byFrom.set(t.categoryId, (byFrom.get(t.categoryId) ?? 0) + 1);
  const lines = [`符合條件：${label}`, `共 ${hits.length} 筆${total ? `，合計 ${fmt(total, cur)}` : ''}（註：僅搜尋最近一年內未刪除帳目）`,
    `原本的分類：${[...byFrom].map(([id, n]) => `${catMap.get(id)?.name ?? '其他'} ${n} 筆`).join('、')}`];

  // 預算影響：本期各預算涵蓋範圍的花費變化（只算改分類造成的位移）
  const month = accountingMonth(d.today, d.monthStartDay);
  let budgetLines = 0;
  for (const b of d.budgets) {
    if (!b.active || b.categoryId === '') continue;
    let delta = 0;
    for (const t of hits) {
      if (!countsForBudget(t) || !inRange(t.date, month)) continue;
      const was = budgetCovers(b.categoryId, t.categoryId, catMap), will = budgetCovers(b.categoryId, to.id, catMap);
      if (was && !will) delta -= statAmount(t);
      else if (!was && will) delta += statAmount(t);
    }
    if (!delta) continue;
    const before = spentInMonth(work, b.categoryId, catMap, month), after = before + delta;
    const pct = b.amountMinor > 0 ? Math.round((after / b.amountMinor) * 100) : 0;
    const alert = b.alertPercents[0] ?? 80;
    lines.push(`「${b.name}」預算：本月已花 ${fmt(before, cur)} → ${fmt(after, cur)}（額度 ${fmt(b.amountMinor, cur)}，${pct}%${pct > 100 ? '，會超支' : pct >= alert ? `，會超過 ${alert}% 提醒線` : ''}）`);
    budgetLines++;
  }
  if (!budgetLines) lines.push('預算：目前沒有任何預算會因此改變');
  lines.push('帳戶餘額：不受影響（只改分類）');

  const samples = [...hits].sort((x, y) => (x.date < y.date ? 1 : -1)).slice(0, 5).map((t) => ({
    date: t.date, note: t.note || t.merchant || '（無備註）', amountMinor: statAmount(t), from: catMap.get(t.categoryId)?.name ?? '其他',
  }));
  // 模擬：後面的步驟看得到這一步的結果
  const ids = new Set(hits.map((t) => t.id));
  for (const t of work) if (ids.has(t.id)) t.categoryId = to.id;
  return {
    op: { kind: 'recat', ids: hits.map((t) => t.id), categoryId: to.id },
    preview: { tool: 'reclassify', title: `把 ${hits.length} 筆帳目改歸到「${to.name}」`, lines, samples, warnings: [], affectedTx: hits.length },
  };
}

export function addTransactionTool(a: Record<string, unknown>, d: AgentData, W: Work, work: Transaction[]): ResolvedStep {
  const title = '記一筆帳';
  const type = a.type === 'income' ? 'income' : 'expense';
  const acc = (str(a.account) ? findAccount(d.accounts, str(a.account)) : undefined) ?? d.accounts.find((x) => x.id === d.defaultAccountId && usableAcc(x));
  if (!acc) return blockedStep('add_transaction', title, str(a.account) ? `找不到帳戶「${str(a.account)}」` : '請說明記到哪個帳戶');
  if (!baseOnly(acc, d)) return blockedStep('add_transaction', title, `「${acc.name}」是外幣帳戶，需要匯率，請用記帳面板記這一筆`);
  const amount = num(a.amount);
  if (!(amount > 0)) return blockedStep('add_transaction', title, '金額必須大於 0');
  const cat = str(a.category) ? findCategory(d.categories, str(a.category), type) : d.categories.find((c) => c.kind === type && usableCat(c) && /^其他/.test(c.name));
  if (!cat) return blockedStep('add_transaction', title, str(a.category) ? `找不到${type === 'income' ? '收入' : '支出'}分類「${str(a.category)}」` : '請說明分類');
  const date = dateOrNull(a.date) ?? d.today;
  if (date > d.today) return blockedStep('add_transaction', title, '日期不能是未來（未來的固定收支請用週期帳目）');
  const named = str(a.project) ? (d.projects ?? []).find((p) => p.name === str(a.project) && p.status === 'active') : undefined;
  if (str(a.project) && !named) return blockedStep('add_transaction', title, `找不到專案「${str(a.project)}」（可以先說「建立專案 ${str(a.project)}」）`);
  // 旅遊模式：沒明寫專案就自動歸入目前的旅遊專案（和執行層一致）
  const project = named ?? (d.travelProjectId ? (d.projects ?? []).find((p) => p.id === d.travelProjectId && p.status === 'active') : undefined);
  const tagNames = [...new Set((Array.isArray(a.tags) ? a.tags : []).map((t) => str(t).slice(0, 20)).filter(Boolean))].slice(0, 6);
  const amountMinor = minorOf(amount, acc.currency);
  const note = str(a.note).slice(0, 60) || cat.name;
  // 分帳：支援多人 shares（[{ person, amount }]）或單人（{ my_share, person }）
  const sp = a.split && typeof a.split === 'object' ? (a.split as Record<string, unknown>) : null;
  const rawShares = Array.isArray(sp?.shares) ? sp.shares : Array.isArray(a.shares) ? a.shares : null;
  let split: { myShareMinor: number; personName?: string; shares?: { personName: string; amountMinor: number }[] } | undefined;
  let splitInvalid = false;
  if (type === 'expense' && rawShares && rawShares.length > 0) {
    const parsedShares: { personName: string; amountMinor: number }[] = [];
    let valid = true;
    for (const item of rawShares) {
      if (!item || typeof item !== 'object') { valid = false; break; }
      const rec = item as Record<string, unknown>;
      const pName = str(rec.person).slice(0, 30);
      const sAmt = num(rec.amount);
      if (!pName || !(sAmt > 0)) { valid = false; break; }
      parsedShares.push({ personName: pName, amountMinor: minorOf(sAmt, acc.currency) });
    }
    const sumSharesMinor = parsedShares.reduce((s, x) => s + x.amountMinor, 0);
    if (valid && parsedShares.length > 0 && sumSharesMinor > 0 && sumSharesMinor <= amountMinor) {
      split = {
        myShareMinor: amountMinor - sumSharesMinor,
        ...(parsedShares.length === 1 ? { personName: parsedShares[0].personName } : {}),
        shares: parsedShares,
      };
    } else {
      splitInvalid = true;
    }
  } else if (sp) {
    const myShare = num(sp.my_share);
    const person = str(sp.person).slice(0, 30);
    if (type === 'expense' && myShare > 0 && myShare < amount && person) {
      split = { myShareMinor: minorOf(myShare, acc.currency), personName: person };
    } else {
      splitInvalid = true;
    }
  }
  const before = W.balances.get(acc.id) ?? acc.balanceMinor;
  const after = before + (type === 'income' ? amountMinor : -amountMinor);
  W.balances.set(acc.id, after);
  const warnings: string[] = [];
  const lines = [`${type === 'income' ? '收入' : '支出'}${fmt(amountMinor, acc.currency)}，分類「${cat.name}」，${date}`, balanceLine(acc, before, after, warnings)];
  if (project) lines.push(`歸入專案「${project.name}」`);
  if (tagNames.length) lines.push(`標籤：${tagNames.join('、')}${tagNames.some((t) => !(d.tags ?? []).some((x) => x.name === t)) ? '（不存在的名稱會自動建立）' : ''}`);
  if (split?.shares?.length) {
    const shareDesc = split.shares.map((s) => `${s.personName} 欠我 ${fmt(s.amountMinor, acc.currency)}`).join('、');
    lines.push(`分帳：我付 ${fmt(split.myShareMinor, acc.currency)}，${shareDesc}（會建立 ${split.shares.length} 筆應收，帳目只算我的份額）`);
  } else if (split) {
    lines.push(`分帳：我付 ${fmt(split.myShareMinor, acc.currency)}，${split.personName} 欠我 ${fmt(amountMinor - split.myShareMinor, acc.currency)}（會建立一筆應收，帳目只算我的份額）`);
  }
  if (a.exclude_budget === true) lines.push('不計入預算');
  if (a.exclude_stats === true) lines.push('不計入收支統計');
  if (!str(a.category)) warnings.push(`你沒有指定分類，先放在「${cat.name}」`);
  if (splitInvalid) warnings.push('分帳資訊不完整（分攤金額或對象有誤，或超過總金額），這筆不分帳');
  const draftId = `draft-tx-${W.draftSeq++}`;
  const createdAt = Math.max(Date.now(), ...work.map((t) => t.createdAt)) + 1;
  work.push({ id: draftId, type, accountId: acc.id, categoryId: cat.id, amountMinor, currency: acc.currency, date, note,
    accountAmountMinor: amountMinor, baseAmountMinor: amountMinor, ts: new Date(`${date}T12:00:00`).getTime(),
    createdAt, updatedAt: createdAt, tagIds: [], attachmentIds: [], projectId: project?.id,
    merchant: str(a.merchant) || undefined, excludeFromBudget: a.exclude_budget === true, excludeFromStats: a.exclude_stats === true,
    ...(split ? { split: { myShareMinor: split.myShareMinor, debtIds: [] } } : {}),
  });
  const debtsCreated = split ? (split.shares?.length ?? 1) : 0;
  return {
    op: { kind: 'tx', draftId, input: { type, accountId: acc.id, categoryId: cat.id, amountMinor, currency: acc.currency, date, note, projectId: project?.id, tagNames: tagNames.length ? tagNames : undefined, merchant: str(a.merchant).slice(0, 30) || undefined, excludeFromBudget: a.exclude_budget === true || undefined, excludeFromStats: a.exclude_stats === true || undefined, split } },
    preview: { tool: 'add_transaction', title: `${type === 'income' ? '收入' : '支出'} ${fmt(amountMinor, acc.currency)}（${note}）→「${acc.name}」`, lines, warnings, txCreated: 1, accountsTouched: 1, accountIds: [acc.id], debtsCreated },
  };
}

export function transferTool(a: Record<string, unknown>, d: AgentData, W: Work): ResolvedStep {
  const title = '轉帳／還款';
  const from = findAccount(d.accounts, str(a.from_account)), to = findAccount(d.accounts, str(a.to_account));
  if (!from) return blockedStep('transfer', title, `找不到轉出帳戶「${str(a.from_account)}」`);
  if (!to) return blockedStep('transfer', title, `找不到轉入帳戶「${str(a.to_account)}」`);
  if (from.id === to.id) return blockedStep('transfer', title, '轉出與轉入帳戶不能相同');
  if (!baseOnly(from, d) || !baseOnly(to, d)) return blockedStep('transfer', title, '涉及外幣帳戶（需要匯率），請用記帳面板轉帳');
  const amount = num(a.amount);
  if (!(amount > 0)) return blockedStep('transfer', title, '金額必須大於 0');
  const date = dateOrNull(a.date) ?? d.today;
  if (date > d.today) return blockedStep('transfer', title, '日期不能是未來');
  const amountMinor = minorOf(amount, from.currency);
  const warnings: string[] = [];
  const bFrom = W.balances.get(from.id) ?? from.balanceMinor, bTo = W.balances.get(to.id) ?? to.balanceMinor;
  W.balances.set(from.id, bFrom - amountMinor);
  W.balances.set(to.id, bTo + amountMinor);
  const lines = [`從「${from.name}」轉 ${fmt(amountMinor, from.currency)} 到「${to.name}」，${date}`, balanceLine(from, bFrom, bFrom - amountMinor, warnings), balanceLine(to, bTo, bTo + amountMinor, warnings)];
  const repay = to.loan && bTo < 0 ? 'loan' : isDebtAccount(to) ? 'debt' : null;
  if (to.loan) {
    // 還貸款：沿用提前還款試算，讓使用者看到這筆還款能省多少利息
    const st = loanStatus(to.loan, to.balanceMinor, d.today);
    if (st && st.actualBalanceMinor > 0) {
      const sim = simulatePrepayment({ balanceMinor: st.actualBalanceMinor, aprDec: to.loan.aprDec, paymentMinor: st.paymentMinor, lumpMinor: amountMinor, extraMonthlyMinor: 0 });
      if (sim?.shorten) lines.push(`貸款提前還款：月付不變 → 縮短 ${Math.floor(sim.shorten.savedMonths / 12)} 年 ${sim.shorten.savedMonths % 12} 個月，省利息約 ${fmt(sim.shorten.savedInterestMinor, to.currency)}（實際以銀行為準，可能有違約金）`);
    }
  } else if (repay === 'debt') lines.push('這是繳卡費／還款，不算支出');
  return {
    op: { kind: 'transfer', input: { fromAccountId: from.id, toAccountId: to.id, amountMinor, date, note: str(a.note).slice(0, 60) } },
    preview: { tool: 'transfer', title: `轉帳 ${fmt(amountMinor, from.currency)}：「${from.name}」→「${to.name}」`, lines, warnings, txCreated: 1, accountsTouched: 2, accountIds: [from.id, to.id] },
  };
}

// ───────────── 改單筆／刪帳目（v4.1.12） ─────────────

/** 找出符合 match 條件的帳目：latest=true 取「最近記的那一筆」（依建立時間，所以補記舊日期的帳也算剛剛那筆） */
function matchTxs(m: Record<string, unknown>, d: AgentData, work: Transaction[]): { hits: Transaction[]; label: string; err?: string } {
  const catMap = new Map<string, Category>(d.categories.map((c) => [c.id, c]));
  const kws = (Array.isArray(m.keywords) ? m.keywords : []).map((k) => str(k).toLowerCase()).filter(Boolean).slice(0, 4);
  const cat = str(m.category) ? findCategory(d.categories, str(m.category)) : undefined;
  const acc = str(m.account) ? findAccount(d.accounts, str(m.account)) : undefined;
  const ds = dateOrNull(m.date_start), de = dateOrNull(m.date_end);
  const amount = num(m.amount);
  const latest = m.latest === true;
  const type = m.type === 'income' || m.type === 'expense' ? m.type : undefined;
  if (str(m.category) && !cat) return { hits: [], label: '', err: `找不到分類「${str(m.category)}」` };
  if (str(m.account) && !acc) return { hits: [], label: '', err: `找不到帳戶「${str(m.account)}」` };
  if (!kws.length && !cat && !acc && !ds && !de && !(amount > 0) && !latest) return { hits: [], label: '', err: '沒有任何篩選條件，請說明是哪一筆（例如「昨天的午餐」「剛剛那筆」）' };
  let hits = work.filter((t) =>
    !t.deletedAt && !t.transferId && !t.stockTradeId && !t.dividendId && !t.categoryId.startsWith('sys-') && (t.type === 'expense' || t.type === 'income') &&
    (!type || t.type === type) && (!ds || t.date >= ds) && (!de || t.date <= de) && (!acc || t.accountId === acc.id) &&
    (!cat || t.categoryId === cat.id || catMap.get(t.categoryId)?.parentId === cat.id) &&
    (!(amount > 0) || Math.abs(t.amountMinor - minorOf(amount, t.currency)) < 1) &&
    (!kws.length || kws.some((k) => `${t.note} ${t.merchant ?? ''} ${catMap.get(t.categoryId)?.name ?? ''}`.toLowerCase().includes(k))));
  if (latest && hits.length) hits = [hits.reduce((a, b) => (b.createdAt > a.createdAt || (b.createdAt === a.createdAt && b.ts > a.ts) ? b : a))];
  const label = [latest ? '最近記的一筆' : '', kws.join('、'), cat ? `「${cat.name}」` : '', acc ? `帳戶「${acc.name}」` : '', ds || de ? `${ds ?? ''}～${de ?? ''}` : '', amount > 0 ? `金額 ${amount}` : ''].filter(Boolean).join('、');
  return { hits, label };
}

export function editTxTool(a: Record<string, unknown>, d: AgentData, work: Transaction[], W: Work): ResolvedStep {
  const blocked = (why: string): ResolvedStep => ({ op: null, preview: { tool: 'edit_transaction', title: '修改帳目', lines: [], warnings: [], blocked: why } });
  const m = (a.match && typeof a.match === 'object' ? a.match : {}) as Record<string, unknown>;
  const s = (a.set && typeof a.set === 'object' ? a.set : {}) as Record<string, unknown>;
  const { hits, label, err } = matchTxs(m, d, work);
  if (err) return blocked(err);
  if (!hits.length) return blocked(`找不到符合條件的帳目（${label}）。候選範圍是最近一年`);
  const catMap = new Map(d.categories.map((c) => [c.id, c]));
  const t = hits[0];
  const set: Extract<Op, { kind: 'tx_edit' }>['set'] = {};
  const lines: string[] = [];
  const cur = d.baseCurrency;
  const newAmount = num(s.amount);
  if (s.amount !== undefined && s.amount !== null) {
    if (!(newAmount > 0)) return blocked('金額必須大於 0');
    set.amountMinor = minorOf(newAmount, t.currency);
  }
  if (str(s.category)) {
    const kinds = new Set(hits.map((x) => (x.type === 'income' ? 'income' : 'expense')));
    if (kinds.size > 1) {
      return blocked(`符合條件的帳目同時包含收入與支出（共 ${hits.length} 筆），無法一次套用同一個分類「${str(s.category)}」，請指定 type（收入或支出）或縮小篩選條件`);
    }
    const kind = kinds.has('income') ? 'income' : 'expense';
    const c = findCategory(d.categories, str(s.category), kind);
    if (!c) return blocked(`找不到${kind === 'income' ? '收入' : '支出'}分類「${str(s.category)}」`);
    set.categoryId = c.id;
  }
  if (str(s.account)) {
    const ac = findAccount(d.accounts, str(s.account));
    if (!ac) return blocked(`找不到帳戶「${str(s.account)}」`);
    set.accountId = ac.id;
  }
  if (typeof s.note === 'string') set.note = s.note.trim().slice(0, 60);
  if (s.date !== undefined && s.date !== null) {
    const nd = dateOrNull(s.date);
    if (!nd) return blocked('日期格式不正確');
    set.date = nd;
  }
  if (str(s.project)) {
    const p = (d.projects ?? []).find((x) => x.name === str(s.project) && x.status === 'active');
    if (!p) return blocked(`找不到專案「${str(s.project)}」`);
    set.projectId = p.id;
  }
  if (Array.isArray(s.tags)) set.tagNames = [...new Set(s.tags.map((t) => str(t).slice(0, 20)).filter(Boolean))].slice(0, 6);
  if (typeof s.exclude_budget === 'boolean') set.excludeFromBudget = s.exclude_budget;
  if (typeof s.exclude_stats === 'boolean') set.excludeFromStats = s.exclude_stats;
  if (!Object.keys(set).length) return blocked('沒有要修改的內容');
  const needsOne = set.amountMinor !== undefined || set.accountId !== undefined || set.date !== undefined;
  if (hits.length > 1 && needsOne) return blocked(`符合條件的帳目有 ${hits.length} 筆，改金額、帳戶或日期必須明確指到一筆（例如說出日期或金額，或說「剛剛那筆」）`);
  if (hits.length > MAX_AFFECTED) return blocked(`符合的帳目有 ${hits.length} 筆，超過上限 ${MAX_AFFECTED} 筆`);
  if (needsOne) {
    if (t.split || t.installmentId) return blocked('這筆是分帳或分期帳目，金額、帳戶、日期請到帳目詳情修改');
    const acc = d.accounts.find((x) => x.id === (set.accountId ?? t.accountId));
    if ((set.amountMinor !== undefined || set.accountId !== undefined) && acc && acc.currency !== t.currency) return blocked('外幣帳目的金額、帳戶請用記帳面板修改（需要匯率）');
  }
  // 預覽（逐筆只示範第一筆；多筆時只有分類或備註會改）
  const pieces: string[] = [];
  if (set.amountMinor !== undefined) pieces.push(`金額 ${fmt(t.amountMinor, t.currency)} → ${fmt(set.amountMinor, t.currency)}`);
  if (set.categoryId) pieces.push(`分類「${catMap.get(t.categoryId)?.name ?? '其他'}」→「${catMap.get(set.categoryId)?.name}」`);
  if (set.accountId) pieces.push(`帳戶「${d.accounts.find((x) => x.id === t.accountId)?.name ?? ''}」→「${d.accounts.find((x) => x.id === set.accountId)?.name}」`);
  if (set.note !== undefined) pieces.push(`備註「${t.note}」→「${set.note}」`);
  if (set.date) pieces.push(`日期 ${t.date} → ${set.date}`);
  if (set.projectId) pieces.push(`專案 →「${(d.projects ?? []).find((x) => x.id === set.projectId)?.name}」`);
  if (set.tagNames !== undefined) pieces.push(set.tagNames.length ? `標籤 → ${set.tagNames.join('、')}` : '標籤 → 清空');
  if (set.excludeFromBudget !== undefined) pieces.push(set.excludeFromBudget ? '不計入預算' : '計入預算');
  if (set.excludeFromStats !== undefined) pieces.push(set.excludeFromStats ? '不計入收支統計' : '計入收支統計');
  lines.push(`符合條件：${label}`, `共 ${hits.length} 筆`, ...pieces);
  const delta = (set.amountMinor !== undefined ? set.amountMinor - t.amountMinor : 0) * (t.type === 'income' ? 1 : -1);
  lines.push(set.amountMinor !== undefined || set.accountId ? `帳戶餘額：${delta >= 0 ? '增加' : '減少'} ${fmt(Math.abs(delta), t.currency || cur)}（${set.accountId ? '兩個帳戶都會跟著調整' : '依新金額重算'}）` : '帳戶餘額：不受影響');
  const ids = new Set(hits.map((x) => x.id));
  for (const w of work) {
    if (!ids.has(w.id)) continue;
    if (set.amountMinor !== undefined || set.accountId !== undefined) {
      const sign = w.type === 'income' ? 1 : -1;
      const nextAccount = set.accountId ?? w.accountId;
      W.balances.set(w.accountId, (W.balances.get(w.accountId) ?? 0) - sign * w.accountAmountMinor);
      W.balances.set(nextAccount, (W.balances.get(nextAccount) ?? 0) + sign * (set.amountMinor ?? w.accountAmountMinor));
    }
    if (set.amountMinor !== undefined) { w.amountMinor = set.amountMinor; w.accountAmountMinor = set.amountMinor; w.baseAmountMinor = w.currency === cur ? set.amountMinor : w.baseAmountMinor; }
    if (set.categoryId) w.categoryId = set.categoryId;
    if (set.accountId) w.accountId = set.accountId;
    if (set.note !== undefined) w.note = set.note;
    if (set.date) w.date = set.date;
    if (set.projectId) w.projectId = set.projectId;
    if (set.excludeFromBudget !== undefined) w.excludeFromBudget = set.excludeFromBudget;
    if (set.excludeFromStats !== undefined) w.excludeFromStats = set.excludeFromStats;
  }
  const ops: Op[] = hits.map((x) => ({ kind: 'tx_edit', id: x.id, set }));
  return {
    op: null, ops,
    preview: { tool: 'edit_transaction', title: hits.length === 1 ? `修改帳目：${t.note || t.merchant || catMap.get(t.categoryId)?.name || ''} ${fmt(t.amountMinor, t.currency)}` : `修改 ${hits.length} 筆帳目`, lines,
      samples: hits.slice(0, 5).map((x) => sampleOf(x, catMap)), warnings: hits.length > 1 ? [`會一次改 ${hits.length} 筆`] : [], affectedTx: hits.length },
  };
}

export function deleteTxTool(a: Record<string, unknown>, d: AgentData, work: Transaction[], W: Work): ResolvedStep {
  const blocked = (why: string): ResolvedStep => ({ op: null, preview: { tool: 'delete_transaction', title: '刪除帳目', lines: [], warnings: [], blocked: why } });
  const m = (a.match && typeof a.match === 'object' ? a.match : {}) as Record<string, unknown>;
  const { hits, label, err } = matchTxs(m, d, work);
  if (err) return blocked(err);
  if (!hits.length) return blocked(`找不到符合條件的帳目（${label}）。候選範圍是最近一年`);
  if (hits.length > MAX_DELETE) return blocked(`符合的帳目有 ${hits.length} 筆，一次最多刪 ${MAX_DELETE} 筆，請縮小範圍（例如指定日期）`);
  const catMap = new Map(d.categories.map((c) => [c.id, c]));
  const cur = d.baseCurrency;
  const total = hits.reduce((s, t) => s + statAmount(t), 0);
  const lines = [`符合條件：${label}`, `共 ${hits.length} 筆，合計 ${fmt(total, cur)}`,
    ...hits.slice(0, 8).map((t) => `${t.date}　${t.note || t.merchant || catMap.get(t.categoryId)?.name || ''}　${t.type === 'income' ? '＋' : '－'}${fmt(t.amountMinor, t.currency)}`),
    ...(hits.length > 8 ? [`…還有 ${hits.length - 8} 筆`] : []),
    '帳戶餘額：會把這些帳目的影響退回去', '這是軟刪除：執行後可以按「還原」全部救回來'];
  const ids = new Set(hits.map((x) => x.id));
  for (const w of work) if (ids.has(w.id)) {
    W.balances.set(w.accountId, (W.balances.get(w.accountId) ?? 0) + (w.type === 'income' ? -1 : 1) * w.accountAmountMinor);
    w.deletedAt = Date.now();
  }
  return {
    op: { kind: 'tx_delete', ids: hits.map((x) => x.id) },
    preview: { tool: 'delete_transaction', title: hits.length === 1 ? `刪除帳目：${hits[0].note || hits[0].merchant || catMap.get(hits[0].categoryId)?.name || ''} ${fmt(hits[0].amountMinor, hits[0].currency)}` : `刪除 ${hits.length} 筆帳目`,
      lines, samples: hits.slice(0, 5).map((x) => sampleOf(x, catMap)), warnings: hits.length > 1 ? [`會一次刪 ${hits.length} 筆，請確認清單`] : [], affectedTx: hits.length },
  };
}

export function deleteTransferTool(a: Record<string, unknown>, d: AgentData, W: Work): ResolvedStep {
  const tool: ToolName = 'delete_transfer';
  const title = '刪除轉帳';
  const m = (a.match && typeof a.match === 'object' ? a.match : {}) as Record<string, unknown>;
  const from = str(m.from_account) ? findAccount(d.accounts, str(m.from_account)) : undefined;
  const to = str(m.to_account) ? findAccount(d.accounts, str(m.to_account)) : undefined;
  if (str(m.from_account) && !from) return blockedStep(tool, title, `找不到轉出帳戶「${str(m.from_account)}」`);
  if (str(m.to_account) && !to) return blockedStep(tool, title, `找不到轉入帳戶「${str(m.to_account)}」`);
  const ds = dateOrNull(m.date_start), de = dateOrNull(m.date_end);
  const amount = num(m.amount);
  const kws = (Array.isArray(m.keywords) ? m.keywords : []).map((k) => str(k).toLowerCase()).filter(Boolean).slice(0, 4);
  if (!from && !to && !ds && !de && !(amount > 0) && !kws.length) return blockedStep(tool, title, '沒有任何條件，請說明是哪筆轉帳（例如「昨天轉到玉山的 5000」）');
  const accCurrency = (id: string) => d.accounts.find((x) => x.id === id)?.currency ?? d.baseCurrency;
  const hits = (d.transfers ?? []).filter((t) => !t.deletedAt &&
    (!from || t.fromAccountId === from.id) && (!to || t.toAccountId === to.id) &&
    (!ds || t.date >= ds) && (!de || t.date <= de) &&
    (!(amount > 0) || Math.abs(t.fromAmountMinor - minorOf(amount, accCurrency(t.fromAccountId))) < 1) &&
    (!kws.length || kws.some((k) => t.note.toLowerCase().includes(k))));
  if (!hits.length) return blockedStep(tool, title, '找不到符合條件的轉帳（候選範圍是最近一年）');
  if (hits.length > MAX_DELETE) return blockedStep(tool, title, `符合的轉帳有 ${hits.length} 筆，一次最多刪 ${MAX_DELETE} 筆，請縮小範圍`);
  const accName = (id: string) => d.accounts.find((x) => x.id === id)?.name ?? '';
  const warnings: string[] = [];
  const lines = hits.slice(0, 8).map((t) => `${t.date}　「${accName(t.fromAccountId)}」→「${accName(t.toAccountId)}」　${fmt(t.fromAmountMinor, accCurrency(t.fromAccountId))}${t.note ? `（${t.note}）` : ''}`);
  if (hits.length > 8) lines.push(`…還有 ${hits.length - 8} 筆`);
  const touched = new Set<string>();
  for (const t of hits) {
    const bFrom = W.balances.get(t.fromAccountId) ?? d.accounts.find((x) => x.id === t.fromAccountId)?.balanceMinor ?? 0;
    const bTo = W.balances.get(t.toAccountId) ?? d.accounts.find((x) => x.id === t.toAccountId)?.balanceMinor ?? 0;
    W.balances.set(t.fromAccountId, bFrom + t.fromAmountMinor);
    W.balances.set(t.toAccountId, bTo - t.toAmountMinor);
    touched.add(t.fromAccountId); touched.add(t.toAccountId);
    if (t.feeMinor > 0 && t.feeAccountId) {
      const bFee = W.balances.get(t.feeAccountId) ?? d.accounts.find((x) => x.id === t.feeAccountId)?.balanceMinor ?? 0;
      W.balances.set(t.feeAccountId, bFee + t.feeMinor);
      touched.add(t.feeAccountId);
    }
  }
  for (const id of touched) {
    const acc = d.accounts.find((x) => x.id === id);
    if (acc) lines.push(balanceLine(acc, acc.balanceMinor, W.balances.get(id) ?? acc.balanceMinor, warnings));
  }
  lines.push('兩邊帳戶餘額會退回去；這是軟刪除，執行後可以按「還原」全部救回來');
  return {
    op: { kind: 'transfer_delete', ids: hits.map((t) => t.id) },
    preview: { tool, title: hits.length === 1 ? `刪除轉帳：${accName(hits[0].fromAccountId)}→${accName(hits[0].toAccountId)} ${fmt(hits[0].fromAmountMinor, accCurrency(hits[0].fromAccountId))}` : `刪除 ${hits.length} 筆轉帳`, lines, warnings: hits.length > 1 ? [`會一次刪 ${hits.length} 筆，請確認清單`, ...warnings] : warnings, affectedTx: hits.length, accountsTouched: touched.size, accountIds: [...touched] },
  };
}
