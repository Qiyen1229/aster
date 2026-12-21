import type { Project } from '@/db/types';
import {
  balanceLine,
  baseOnly,
  blockedStep,
  cur3,
  dateOrNull,
  findAccount,
  findCategory,
  findProject,
  fmt,
  minorOf,
  num,
  str,
} from './helpers';
import type { AgentData, Op, ResolvedStep, ToolName, Work } from './types';

const ACC_TYPE_LABEL: Record<string, string> = { bank: '銀行', cash: '現金', credit: '信用卡', epay: '電子支付' };

export function addGoal(a: Record<string, unknown>, d: AgentData): ResolvedStep {
  const blocked = (why: string): ResolvedStep => ({ op: null, preview: { tool: 'add_goal', title: '建立存錢目標', lines: [], warnings: [], blocked: why } });
  const name = str(a.name).slice(0, 30);
  const amount = num(a.target_amount);
  if (!name || !(amount > 0)) return blocked('目標名稱或金額不正確');
  const cur = d.baseCurrency;
  const targetMinor = minorOf(amount, cur);
  const deadline = dateOrNull(a.deadline);
  const acc = str(a.account) ? findAccount(d.accounts, str(a.account)) : undefined;
  if (str(a.account) && !acc) return blocked(`找不到帳戶「${str(a.account)}」`);
  const warnings: string[] = [];
  const lines = [`目標金額 ${fmt(targetMinor, cur)}（已存 $0，之後可在「規劃 → 目標」連結帳戶或手動存入）`];
  if (acc) {
    lines[0] = `目標金額 ${fmt(targetMinor, cur)}，連結帳戶「${acc.name}」（目標進度＝帳戶餘額＋手動存入）`;
    if (acc.currency !== cur) warnings.push(`「${acc.name}」是外幣帳戶，目標進度會依匯率換算成 ${cur}`);
  }
  if (deadline && deadline > d.today) {
    const months = Math.max(1, Math.ceil((Date.parse(deadline) - Date.parse(d.today)) / 86_400_000 / 30.44));
    lines.push(`截止日 ${deadline}（約 ${months} 個月後），平均每月要存 ${fmt(Math.ceil(targetMinor / months), cur)}`);
  } else {
    lines.push('沒有設定截止日');
    if (deadline) warnings.push('你說的截止日已經過了，所以不設截止日');
  }
  const dup = (d.goals ?? []).find((g) => g.status === 'active' && g.name.trim() === name);
  if (dup) warnings.push(`已經有一個同名的進行中目標「${dup.name}」，執行後會有兩個`);
  return {
    op: { kind: 'goal', input: { start: d.today, name, icon: '🎯', color: '#0A84FF', targetMinor, currency: cur, deadline: deadline && deadline > d.today ? deadline : undefined, linkedAccountIds: acc ? [acc.id] : [], manualSavedMinor: 0, status: 'active' } },
    preview: { tool: 'add_goal', title: `建立存錢目標「${name}」${fmt(targetMinor, cur)}`, lines: [...lines, '帳戶餘額：不受影響'], warnings, goalsCreated: 1 },
  };
}

export function goalDepositTool(a: Record<string, unknown>, d: AgentData, W: Work): ResolvedStep {
  const title = '存入目標';
  const name = str(a.goal);
  const amount = num(a.amount);
  if (!name || !(amount > 0)) return blockedStep('goal_deposit', title, '目標名稱或金額不正確');
  const draft = W.draftGoals.get(name);
  const goal = (d.goals ?? []).find((g) => g.status === 'active' && g.name === name);
  const cur = draft?.input.currency ?? goal?.currency ?? d.baseCurrency;
  const amountMinor = minorOf(amount, cur);
  if (draft) {
    // 這份計畫裡才剛建立的目標：把金額併進那一步，一起建立
    draft.input.manualSavedMinor += amountMinor;
    return { op: null, preview: { tool: 'goal_deposit', title: `存入「${name}」${fmt(amountMinor, cur)}`, lines: [`併入上一步建立的目標，一建立就有 ${fmt(draft.input.manualSavedMinor, cur)}`, '只記錄進度，不動帳戶餘額'], warnings: [], readonly: true } };
  }
  if (!goal) return blockedStep('goal_deposit', title, `找不到進行中的目標「${name}」`);
  const previous = goal.manualSavedMinor;
  const saved = previous + amountMinor;
  goal.manualSavedMinor = saved;
  return {
    op: { kind: 'goal_deposit', goalId: goal.id, amountMinor },
    preview: { tool: 'goal_deposit', title: `存入「${goal.name}」${fmt(amountMinor, goal.currency)}`, lines: [`手動存入：${fmt(previous, goal.currency)} → ${fmt(saved, goal.currency)}（目標 ${fmt(goal.targetMinor, goal.currency)}，${Math.round((saved / Math.max(1, goal.targetMinor)) * 100)}%）`, '只記錄進度，不動帳戶餘額；要連動帳戶請到「規劃 → 目標」連結帳戶'], warnings: [] },
  };
}

export function editGoalTool(a: Record<string, unknown>, d: AgentData, W: Work): ResolvedStep {
  const tool: ToolName = 'edit_goal';
  const title = '修改存錢目標';
  const name = str(a.goal);
  const s = (a.set && typeof a.set === 'object' ? a.set : {}) as Record<string, unknown>;
  const target = num(s.target_amount);
  // null＝取消截止日（要能傳到執行層）；undefined＝沒提到這項
  const deadline = s.deadline === undefined ? undefined : s.deadline === null ? null : dateOrNull(s.deadline);
  if (s.deadline !== undefined && s.deadline !== null && !deadline) return blockedStep(tool, title, '截止日格式不正確');
  const acc = str(s.account) ? findAccount(d.accounts, str(s.account)) : undefined;
  if (str(s.account) && !acc) return blockedStep(tool, title, `找不到帳戶「${str(s.account)}」`);
  const status = s.status === 'active' || s.status === 'archived' ? s.status : undefined;
  const draft = W.draftGoals.get(name);
  const goal = draft ? undefined : (d.goals ?? []).find((g) => g.name === name);
  const goalCurrency = draft?.input.currency ?? goal?.currency ?? d.baseCurrency;
  const set: Extract<Op, { kind: 'goal_edit' }>['set'] = {};
  if (target > 0) set.targetMinor = minorOf(target, goalCurrency);
  if (deadline !== undefined) set.deadline = deadline;
  if (acc) set.linkedAccountIds = [acc.id];
  if (status) set.status = status;
  if (!Object.keys(set).length) return blockedStep(tool, title, '請說明要改什麼（目標金額、截止日、連結帳戶、封存）');
  if (draft) {
    if (set.targetMinor !== undefined) draft.input.targetMinor = set.targetMinor;
    if (set.deadline !== undefined) draft.input.deadline = set.deadline ?? undefined;
    if (set.linkedAccountIds) draft.input.linkedAccountIds = set.linkedAccountIds;
    if (set.status) draft.input.status = set.status;
    return { op: null, preview: { tool, title: `修改目標「${name}」（併入上一步）`, lines: ['直接修改這份計畫裡剛建立的目標，一起建立'], warnings: [], readonly: true } };
  }
  if (!goal) return blockedStep(tool, title, `找不到目標「${name}」`);
  const lines: string[] = [];
  if (set.targetMinor !== undefined) lines.push(`目標金額 ${fmt(goal.targetMinor, goalCurrency)} → ${fmt(set.targetMinor, goalCurrency)}`);
  if (set.deadline !== undefined) lines.push(`截止日 ${goal.deadline ?? '（未設）'} → ${set.deadline ?? '（取消）'}`);
  if (set.linkedAccountIds) lines.push(`連結帳戶「${acc!.name}」：目標進度＝帳戶餘額＋手動存入`);
  if (set.status) lines.push(set.status === 'archived' ? '封存目標（不再出現在進行中清單）' : '恢復為進行中');
  lines.push('帳戶餘額：不受影響');
  return { op: { kind: 'goal_edit', goalId: goal.id, set }, preview: { tool, title: `修改目標「${name}」`, lines, warnings: [] } };
}

export function addDebtTool(a: Record<string, unknown>, d: AgentData, W: Work): ResolvedStep {
  const title = '記錄應收／應付';
  const direction = a.direction === 'they_owe_me' || a.direction === 'i_owe_them' ? a.direction : undefined;
  const personName = str(a.person).slice(0, 30);
  const amount = num(a.amount);
  const date = dateOrNull(a.date) ?? d.today;
  const note = str(a.note).slice(0, 80);
  if (!direction || !personName || !(amount > 0)) return blockedStep('add_debt', title, '請說明對象、借貸方向與正確金額');
  const acc = str(a.account) ? findAccount(d.accounts, str(a.account)) : undefined;
  if (str(a.account) && !acc) return blockedStep('add_debt', title, `找不到帳戶「${str(a.account)}」`);
  if (acc && !baseOnly(acc, d)) return blockedStep('add_debt', title, `「${acc.name}」是外幣帳戶，請到「記帳 → 應收／應付」記錄`);
  const amountMinor = minorOf(amount, d.baseCurrency);
  const warnings: string[] = [];
  const label = direction === 'they_owe_me' ? `${personName} 欠我` : `我欠 ${personName}`;
  const lines = [
    `類型：${direction === 'they_owe_me' ? '應收（對方欠我）' : '應付（我欠對方）'}`,
    `金額：${fmt(amountMinor, d.baseCurrency)}`,
    `日期：${date}`,
  ];
  if (note) lines.push(`備註：${note}`);
  if (acc) {
    const delta = direction === 'they_owe_me' ? -amountMinor : amountMinor;
    const before = W.balances.get(acc.id) ?? acc.balanceMinor;
    const after = before + delta;
    W.balances.set(acc.id, after);
    lines.push(balanceLine(acc, before, after, warnings));
  } else {
    lines.push('不變動帳戶餘額（只記錄應收／應付，結清時再入帳）');
  }
  return {
    op: { kind: 'debt', input: { direction, personName, amountMinor, currency: d.baseCurrency, date, note, accountId: acc?.id } },
    preview: {
      tool: 'add_debt',
      title: `記錄${direction === 'they_owe_me' ? '應收' : '應付'}：${label} ${fmt(amountMinor, d.baseCurrency)}${note ? `（${note}）` : ''}`,
      lines,
      warnings,
      debtsCreated: 1,
      accountsTouched: acc ? 1 : 0,
      accountIds: acc ? [acc.id] : [],
      txCreated: acc ? 1 : 0,
    },
  };
}

export function settleDebtTool(a: Record<string, unknown>, d: AgentData, W: Work): ResolvedStep {
  const title = '結清欠款';
  const person = str(a.person);
  if (!person) return blockedStep('settle_debt', title, '請說明是跟誰的欠款');
  const wantDir = a.direction === 'they_owe_me' || a.direction === 'i_owe_them' ? a.direction : undefined;
  const amount = num(a.amount);
  let hits = (d.debts ?? []).filter((x) => !x.settled && !W.settled.has(x.id) && x.personName === person && (!wantDir || x.direction === wantDir));
  if (amount > 0) hits = hits.filter((x) => x.amountMinor === minorOf(amount, x.currency));
  if (!hits.length) return blockedStep('settle_debt', title, `找不到跟「${person}」的未結清欠款${amount > 0 ? `（金額 ${amount}）` : ''}`);
  if (hits.length > 5) return blockedStep('settle_debt', title, `跟「${person}」有 ${hits.length} 筆欠款，請說明金額`);
  const acc = str(a.account) ? findAccount(d.accounts, str(a.account)) : undefined;
  if (str(a.account) && !acc) return blockedStep('settle_debt', title, `找不到帳戶「${str(a.account)}」`);
  if (acc && !baseOnly(acc, d)) return blockedStep('settle_debt', title, `「${acc.name}」是外幣帳戶，請到「專案 → 應收應付」結清`);
  if (hits.some((x) => x.currency !== d.baseCurrency) && acc) return blockedStep('settle_debt', title, '外幣欠款請到「專案 → 應收應付」結清');
  const warnings: string[] = [];
  const lines: string[] = [];
  let total = 0;
  for (const x of hits) {
    const theyPay = x.direction === 'they_owe_me';
    lines.push(`${theyPay ? `${x.personName} 還你` : `你還 ${x.personName}`} ${fmt(x.amountMinor, x.currency)}${x.note ? `（${x.note}）` : ''}`);
    total += theyPay ? x.amountMinor : -x.amountMinor;
    W.settled.add(x.id);
    if (acc) W.settleEffects.set(x.id, { accountId: acc.id, delta: theyPay ? x.amountMinor : -x.amountMinor });
  }
  if (acc) {
    const before = W.balances.get(acc.id) ?? acc.balanceMinor, after = before + total;
    W.balances.set(acc.id, after);
    lines.push(balanceLine(acc, before, after, warnings));
  } else lines.push('沒有指定帳戶：只標記為已結清，不動任何帳戶餘額');
  return {
    op: null,
    ops: hits.map((x) => ({ kind: 'settle', debtId: x.id, accountId: acc?.id }) as Op),
    preview: { tool: 'settle_debt', title: `結清 ${person} 的欠款（${hits.length} 筆，合計 ${fmt(Math.abs(total), d.baseCurrency)}）`, lines, warnings, debtsSettled: hits.length, accountsTouched: acc ? 1 : 0, accountIds: acc ? [acc.id] : [], txCreated: acc ? hits.length : 0 },
  };
}

export function manageDebtTool(a: Record<string, unknown>, d: AgentData, W: Work): ResolvedStep {
  const tool: ToolName = 'manage_debt';
  const title = '管理應收／應付';
  const person = str(a.person);
  const action = a.action === 'unsettle' ? 'unsettle' : a.action === 'delete' ? 'delete' : null;
  if (!person || !action) return blockedStep(tool, title, '請說明對象與操作（刪除或取消結清）');
  const wantDir = a.direction === 'they_owe_me' || a.direction === 'i_owe_them' ? a.direction : undefined;
  const amount = num(a.amount);
  let hits = (d.debts ?? []).filter((x) => !W.removedDebts.has(x.id) && x.personName === person && (!wantDir || x.direction === wantDir) && (action === 'delete' || x.settled || W.settled.has(x.id)));
  if (amount > 0) hits = hits.filter((x) => x.amountMinor === minorOf(amount, x.currency));
  if (!hits.length) return blockedStep(tool, title, action === 'unsettle' ? `找不到跟「${person}」的已結清欠款${amount > 0 ? `（金額 ${amount}）` : ''}` : `找不到跟「${person}」的欠款${amount > 0 ? `（金額 ${amount}）` : ''}`);
  if (hits.length > 5) return blockedStep(tool, title, `跟「${person}」有 ${hits.length} 筆符合的欠款，請說明金額`);
  const warnings: string[] = [];
  const lines: string[] = [];
  const touched = new Set<string>();
  const reverseTx = (txId?: string) => {
    if (!txId) return;
    const t = d.txs.find((x) => x.id === txId && !x.deletedAt);
    if (!t) return;
    const effect = t.type === 'income' ? t.accountAmountMinor : -t.accountAmountMinor;
    const before = W.balances.get(t.accountId) ?? d.accounts.find((x) => x.id === t.accountId)?.balanceMinor ?? 0;
    W.balances.set(t.accountId, before - effect);
    touched.add(t.accountId);
    lines.push(`一併刪除關聯帳目：${t.date} ${t.note} ${fmt(t.amountMinor, t.currency)}（餘額退回）`);
  };
  // 這份計畫裡才剛結清的：結清帳目還不在候選帳目裡，直接退回結清時入帳的金額
  const reverseSettle = (debtId: string) => {
    const eff = W.settleEffects.get(debtId);
    if (!eff) return;
    const before = W.balances.get(eff.accountId) ?? d.accounts.find((x) => x.id === eff.accountId)?.balanceMinor ?? 0;
    W.balances.set(eff.accountId, before - eff.delta);
    touched.add(eff.accountId);
    W.settleEffects.delete(debtId);
    lines.push('一併退回這份計畫裡結清時入帳的金額');
  };
  for (const x of hits) {
    lines.push(`${x.direction === 'they_owe_me' ? `${x.personName} 欠我` : `我欠 ${x.personName}`} ${fmt(x.amountMinor, x.currency)}${x.note ? `（${x.note}）` : ''}${x.settled || W.settled.has(x.id) ? '［已結清］' : ''}`);
    if (action === 'delete') {
      reverseTx(x.loanTxId);
      reverseTx(x.settleTransferId);
      reverseSettle(x.id);
      W.removedDebts.add(x.id);
    } else {
      reverseTx(x.settleTransferId);
      reverseSettle(x.id);
      W.settled.delete(x.id);
      x.settled = 0;
    }
  }
  for (const id of touched) {
    const acc = d.accounts.find((x) => x.id === id);
    if (acc) lines.push(balanceLine(acc, acc.balanceMinor, W.balances.get(id) ?? acc.balanceMinor, warnings));
  }
  if (!touched.size) lines.push('帳戶餘額：不受影響');
  if (action === 'delete') warnings.push('欠款紀錄會刪除（關聯帳目是軟刪除）；執行後可按「還原」救回');
  else lines.push('取消結清後，這筆欠款變回未結清，可以重新結清');
  return {
    op: { kind: 'debt_manage', action, debtIds: hits.map((x) => x.id) },
    preview: { tool, title: `${action === 'delete' ? '刪除' : '取消結清'} ${person} 的欠款（${hits.length} 筆）`, lines, warnings, accountsTouched: touched.size, accountIds: [...touched] },
  };
}

export function addCategoryTool(a: Record<string, unknown>, d: AgentData, W: Work): ResolvedStep {
  const tool: ToolName = 'add_category';
  const name = str(a.name).slice(0, 20);
  const kind = a.kind === 'income' ? 'income' : 'expense';
  if (!name) return blockedStep(tool, '新增分類', '請說明分類名稱');
  if (findCategory(d.categories, name, kind)) return blockedStep(tool, '新增分類', `已經有${kind === 'income' ? '收入' : '支出'}分類「${name}」了`);
  const parent = str(a.parent) ? findCategory(d.categories, str(a.parent), kind) : undefined;
  if (str(a.parent) && !parent) return blockedStep(tool, '新增分類', `找不到主分類「${str(a.parent)}」`);
  if (parent?.parentId) return blockedStep(tool, '新增分類', '子分類底下不能再建子分類');
  const id = `draft-cat-${W.draftSeq++}`;
  d.categories.push({ id, kind, parentId: parent?.id ?? '', name, icon: '🏷️', color: '#8E8E93', sort: 999, archived: 0, createdAt: 0, updatedAt: 0 });
  return {
    op: { kind: 'category', draftId: id, input: { name, kind, parentId: parent?.id ?? '' } },
    preview: { tool, title: `新增${kind === 'income' ? '收入' : '支出'}分類「${name}」`, lines: [parent ? `放在「${parent.name}」底下` : '主分類', '之後記帳就可以選這個分類', '帳戶餘額：不受影響'], warnings: [] },
  };
}

export function addAccountTool(a: Record<string, unknown>, d: AgentData, W: Work): ResolvedStep {
  const tool: ToolName = 'add_account';
  const name = str(a.name).slice(0, 30);
  const type = a.type === 'cash' || a.type === 'credit' || a.type === 'epay' ? a.type : a.type === 'bank' ? 'bank' : null;
  if (!name || !type) return blockedStep(tool, '新增帳戶', '請說明帳戶名稱與類型（銀行／現金／信用卡／電子支付）');
  if (findAccount(d.accounts, name)) return blockedStep(tool, '新增帳戶', `已經有帳戶「${name}」了`);
  const currency = cur3(a.currency) ?? d.baseCurrency;
  const initial = a.initial_balance == null ? 0 : num(a.initial_balance);
  if (!Number.isFinite(initial)) return blockedStep(tool, '新增帳戶', '期初金額不正確');
  const initialMinor = minorOf(type === 'credit' ? -Math.abs(initial) : initial, currency);
  const id = `draft-acc-${W.draftSeq++}`;
  d.accounts.push({ id, name, icon: type === 'credit' ? '💳' : type === 'cash' ? '💵' : '🏦', color: '#0A84FF', type, currency, initialBalanceMinor: initialMinor, balanceMinor: initialMinor, includeInNetWorth: true, isLiability: type === 'credit', sort: 999, archived: 0, createdAt: 0, updatedAt: 0 });
  W.balances.set(id, initialMinor);
  const warnings: string[] = [];
  if (type === 'credit') warnings.push('信用卡的結帳日、額度、年費請之後到帳戶頁補上');
  if (currency !== d.baseCurrency) warnings.push(`這是外幣帳戶（${currency}），之後記外幣帳需要匯率`);
  return {
    op: { kind: 'account', draftId: id, input: { name, type, currency, initialBalanceMinor: initialMinor } },
    preview: { tool, title: `新增${ACC_TYPE_LABEL[type]}帳戶「${name}」`, lines: [`幣別 ${currency}，期初${type === 'credit' ? '欠款' : '餘額'} ${fmt(type === 'credit' ? -initialMinor : initialMinor, currency)}`,  '後面的步驟可以直接用這個帳戶記帳／轉帳'], warnings },
  };
}

export function addProjectTool(a: Record<string, unknown>, d: AgentData, W: Work): ResolvedStep {
  const tool: ToolName = 'add_project';
  const name = str(a.name).slice(0, 30);
  if (!name) return blockedStep(tool, '建立專案', '請說明專案名稱');
  const start = dateOrNull(a.start_date) ?? d.today;
  const end = dateOrNull(a.end_date);
  if (end && end < start) return blockedStep(tool, '建立專案', '結束日不能早於開始日');
  const currency = cur3(a.currency) ?? d.baseCurrency;
  const budget = num(a.budget);
  const isTravel = a.is_travel === true;
  const warnings: string[] = [];
  if (findProject(d, name)) warnings.push(`已經有一個同名的進行中專案「${name}」，執行後會有兩個`);
  const id = `draft-proj-${W.draftSeq++}`;
  const input: Omit<Project, 'id' | 'createdAt' | 'updatedAt'> = { name, icon: isTravel ? '✈️' : '📁', color: '#0A84FF', start, end: end ?? undefined, currency, budgetMinor: budget > 0 ? minorOf(budget, currency) : undefined, status: 'active', isTravel: isTravel || undefined, note: str(a.note).slice(0, 60) || undefined };
  d.projects = [...(d.projects ?? []), { ...input, id, createdAt: 0, updatedAt: 0 }];
  const op: Extract<Op, { kind: 'project' }> = { kind: 'project', draftId: id, input };
  W.draftProjects.set(name, op);
  const lines = [`期間 ${start}${end ? `～${end}` : '（未設結束日）'}，幣別 ${currency}`];
  if (budget > 0) lines.push(`專案預算 ${fmt(minorOf(budget, currency), currency)}`);
  if (isTravel) lines.push('旅遊專案：建立後可以說「切換到旅遊模式」，首頁與記帳會改成旅遊版面');
  lines.push('帳戶餘額：不受影響');
  return { op, preview: { tool, title: `建立${isTravel ? '旅遊' : ''}專案「${name}」`, lines, warnings } };
}

export function setTravelModeTool(a: Record<string, unknown>, d: AgentData): ResolvedStep {
  const tool: ToolName = 'set_travel_mode';
  const name = str(a.project);
  const current = d.travelProjectId ? (d.projects ?? []).find((p) => p.id === d.travelProjectId) : undefined;
  if (!name) {
    d.travelProjectId = null;
    return {
      op: { kind: 'travel', projectId: null },
      preview: { tool, title: '切回一般模式', lines: [current ? `離開「${current.name}」旅遊模式，首頁與記帳恢復一般版面` : '目前已經是一般模式', '已歸入專案的帳目不受影響'], warnings: [] },
    };
  }
  const proj = findProject(d, name);
  if (!proj) return blockedStep(tool, '切換旅遊模式', `找不到進行中的專案「${name}」（可以先說「建立專案 ${name}」）`);
  if (!proj.isTravel) return blockedStep(tool, '切換旅遊模式', `「${name}」不是旅遊專案，請先到專案頁把它改成旅遊專案`);
  const warnings: string[] = [];
  if (current && current.id !== proj.id) warnings.push(`目前已在「${current.name}」旅遊模式，會改切到「${name}」`);
  d.travelProjectId = proj.id;
  return {
    op: { kind: 'travel', projectId: proj.id },
    preview: { tool, title: `切換到旅遊模式：「${name}」`, lines: ['首頁改成旅行版面，記帳未指定專案時自動歸入這個專案', `預設幣別 ${proj.currency}`, '隨時可以說「切回一般模式」'], warnings },
  };
}

export function manageDurableTool(a: Record<string, unknown>, d: AgentData, W: Work): ResolvedStep {
  const tool: ToolName = 'manage_durable';
  const title = '管理耐久財';
  const action = a.action;
  const name = str(a.name).slice(0, 30);
  if (!name) return blockedStep(tool, title, '請說明物品名稱');
  if (action === 'add') {
    const cost = num(a.cost);
    if (!(cost > 0)) return blockedStep(tool, title, '請說明購入價');
    const purchaseDate = dateOrNull(a.date) ?? d.today;
    if (purchaseDate > d.today) return blockedStep(tool, title, '購入日不能是未來');
    const lifeRaw = Math.round(num(a.life_years));
    const lifeYears = lifeRaw >= 1 && lifeRaw <= 100 ? lifeRaw : undefined;
    if ((d.durables ?? []).some((x) => x.status === 'active' && x.name === name)) return blockedStep(tool, title, `已經在追蹤「${name}」了`);
    const costMinor = minorOf(cost, d.baseCurrency);
    // 放進工作副本：同一份計畫後面的 use／sell 用名稱就找得到（執行時再把草稿 id 換成真的 id）
    const draftId = `draft-dur-${W.draftSeq++}`;
    (d.durables ??= []).push({ id: draftId, name, icon: '📦', purchaseDate, costMinor, currency: d.baseCurrency, lifeYears, status: 'active', uses: 0, createdAt: 0, updatedAt: 0 });
    return {
      op: { kind: 'durable_add', draftId, input: { name, costMinor, currency: d.baseCurrency, purchaseDate, lifeYears } },
      preview: { tool, title: `開始追蹤「${name}」`, lines: [`購入價 ${fmt(costMinor, d.baseCurrency)}，${purchaseDate}${lifeYears ? `，預計用 ${lifeYears} 年` : ''}`, '追蹤每日持有成本；不會自動記帳（購入的支出請用「記一筆」）', '帳戶餘額：不受影響'], warnings: [] },
    };
  }
  const item = (d.durables ?? []).find((x) => x.status === 'active' && x.name === name);
  if (!item) return blockedStep(tool, title, `找不到追蹤中的「${name}」`);
  if (action === 'use') {
    const uses = (item.uses ?? 0) + 1;
    item.uses = uses;
    return { op: { kind: 'durable_use', durableId: item.id }, preview: { tool, title: `「${name}」用了一次`, lines: [`使用次數 ${uses - 1} → ${uses}，每次使用成本會跟著更新`, '帳戶餘額：不受影響'], warnings: [] } };
  }
  if (action === 'sell') {
    const price = num(a.price);
    if (!(price >= 0) || Number.isNaN(price)) return blockedStep(tool, title, '請說明賣出金額（淘汰填 0）');
    const endDate = dateOrNull(a.date) ?? d.today;
    if (endDate < item.purchaseDate) return blockedStep(tool, title, '處置日不能早於購入日');
    const saleMinor = minorOf(price, item.currency);
    const acc = str(a.account) ? findAccount(d.accounts, str(a.account)) : undefined;
    if (str(a.account) && !acc) return blockedStep(tool, title, `找不到帳戶「${str(a.account)}」`);
    if (acc && acc.currency !== item.currency) return blockedStep(tool, title, '入帳帳戶幣別和物品不同（需要匯率），請到耐久財頁處理');
    const warnings: string[] = [];
    const lines = [saleMinor > 0 ? `賣出 ${fmt(saleMinor, item.currency)}，結束追蹤` : '淘汰／送人，結束追蹤', `處置日 ${endDate}`];
    if (saleMinor > 0 && acc) {
      const before = W.balances.get(acc.id) ?? acc.balanceMinor;
      W.balances.set(acc.id, before + saleMinor);
      lines.push(`同時記一筆二手收入到「${acc.name}」`, balanceLine(acc, before, before + saleMinor, warnings));
    } else if (saleMinor > 0) lines.push('沒有指定帳戶：只記錄殘值，不入帳');
    item.status = saleMinor > 0 ? 'sold' : 'retired';
    return {
      op: { kind: 'durable_sell', durableId: item.id, endDate, saleMinor, income: saleMinor > 0 && acc ? { accountId: acc.id, categoryId: 'inc-other_inc' } : undefined },
      preview: { tool, title: `${saleMinor > 0 ? '賣掉' : '淘汰'}「${name}」`, lines, warnings, txCreated: saleMinor > 0 && acc ? 1 : 0, accountsTouched: saleMinor > 0 && acc ? 1 : 0, accountIds: saleMinor > 0 && acc ? [acc.id] : [] },
    };
  }
  return blockedStep(tool, title, '不支援的操作');
}
