/**
 * 階段 2 資料存取：預算、專案、週期／訂閱、分期、分帳、存錢目標、已存篩選。
 * 「開啟 App 時補算」：processRecurring / processInstallments 會把到期但尚未入帳的期數補齊
 * （iOS PWA 無法在背景執行，這是唯一可靠的做法）。
 */
import { db, uid } from '../schema';
import type {
  Budget, Debt, Goal, Installment, Person, Project, RecurringRule, SavedFilter, Transaction, TxFilter, Wish,
} from '../types';
import { addTransaction, deleteTransactions, resolveAmounts, restoreTransactions, type TxInput } from './ledger';
import {
  budgetPeriod, budgetStatus, periodsUntil, projectSpend, rolloverChain, suggestBudget, type BudgetStatus, type BudgetSuggestion, type Projection,
} from '@/domain/budget';
import { nextAfter, occurrences } from '@/domain/recurrence';
import { buildSchedule, periodTotal } from '@/domain/installment';
import { expenseContribution, isRefundOffset, statAmount } from '@/domain/ledger';
import { convertMinor, scaleMinor } from '@/domain/money';
import { accountingMonth, addDays, eachDay, todayKey, type Range } from '@/domain/period';
import { resolveRate } from '@/services/fx';
import { getSetting } from './settings';
import { useSettings } from '@/stores/settings';

const now = () => Date.now();

// ───────────── 預算 ─────────────

export type BudgetInput = Omit<Budget, 'id' | 'createdAt' | 'updatedAt'>;

export async function saveBudget(input: BudgetInput, id?: string): Promise<string> {
  if (id) { await db.budgets.update(id, { ...input, updatedAt: now() }); return id; }
  const row: Budget = { ...input, id: uid(), createdAt: now(), updatedAt: now() };
  await db.budgets.add(row);
  return row.id;
}

export async function deleteBudget(id: string) {
  await db.budgets.delete(id);
}

/** 預算是否涵蓋這筆帳目 */
function budgetMatcher(b: Budget, catChildren: Map<string, Set<string>>) {
  const cats = b.categoryId ? catChildren.get(b.categoryId) ?? new Set([b.categoryId]) : null;
  return (t: Transaction) =>
    !t.deletedAt && (t.type === 'expense' || t.type === 'transfer_fee' || isRefundOffset(t)) && !t.excludeFromStats && !t.excludeFromBudget &&
    (!cats || cats.has(t.categoryId)) && (!b.projectId || t.projectId === b.projectId);
}

export async function listBudgetExpenses(budget: Budget, period: Range): Promise<Transaction[]> {
  const [rows, children] = await Promise.all([
    db.transactions.where('date').between(period.start, period.end, true, true).reverse().toArray(),
    categoryChildren(),
  ]);
  return rows.filter(budgetMatcher(budget, children));
}

async function categoryChildren(): Promise<Map<string, Set<string>>> {
  const cats = await db.categories.toArray();
  const map = new Map<string, Set<string>>();
  for (const c of cats) {
    const root = c.parentId || c.id;
    if (!map.has(root)) map.set(root, new Set([root]));
    map.get(root)!.add(c.id);
    if (!map.has(c.id)) map.set(c.id, new Set([c.id]));
  }
  return map;
}

/** 這個預算前 3 期每一天的支出（由近到遠）；預估期末花費用 */
async function pastDaily(b: Budget, current: Range, match: (t: Transaction) => boolean, opts: { monthStartDay: number; weekStart: 0 | 1 }): Promise<number[][]> {
  const ranges: Range[] = [];
  let cursor = current.start;
  for (let k = 0; k < 3; k++) {
    const r = budgetPeriod(b, addDays(cursor, -1), opts);
    ranges.push(r);
    cursor = r.start;
  }
  const txs = (await db.transactions.where('date').between(ranges[ranges.length - 1].start, ranges[0].end, true, true).toArray()).filter(match);
  return ranges.map((r) => {
    const days = eachDay(r);
    const idx = new Map(days.map((d, n) => [d, n]));
    const daily = new Array<number>(days.length).fill(0);
    for (const t of txs) { const n = idx.get(t.date); if (n !== undefined) daily[n] += expenseContribution(t); }
    return daily;
  });
}

export interface BudgetView {
  budget: Budget;
  period: Range;
  status: BudgetStatus;
  carryIn: number;
  history: { period: Range; limit: number; spent: number }[];
  /** 預估期末花費：有過去幾期的紀錄就依「同一天之後」的節奏，否則用目前速度 */
  projection: Projection;
}

export async function computeBudgets(today = todayKey()): Promise<BudgetView[]> {
  const [budgets, monthStartDay, weekStart, children, recurringRules] = await Promise.all([
    db.budgets.toArray(), getSetting('monthStartDay'), getSetting('weekStart'), categoryChildren(),
    db.recurring_rules.where('active').equals(1).toArray().catch(() => []),
  ]);
  const opts = { monthStartDay, weekStart };
  const out: BudgetView[] = [];
  for (const b of budgets.filter((x) => x.active)) {
    const periods = b.rollover ? periodsUntil(b, today, opts) : [budgetPeriod(b, today, opts)];
    const first = periods[0].start;
    const last = periods[periods.length - 1].end;
    const match = budgetMatcher(b, children);
    const txs = (await db.transactions.where('date').between(first, last, true, true).toArray()).filter(match);
    const spent = periods.map((p) => txs.filter((t) => t.date >= p.start && t.date <= p.end).reduce((a, t) => a + expenseContribution(t), 0));
    const chain = rolloverChain(b.amountMinor, spent, b.rollover);
    const i = periods.length - 1;
    const spentToday = txs.filter((t) => t.date === today).reduce((a, t) => a + expenseContribution(t), 0);
    const status = budgetStatus(chain[i].limit, spent[i], periods[i], today, b.alertPercents[0] ?? 80, spentToday);
    const total = eachDay(periods[i]).length;
    const elapsed = today < periods[i].start ? 0 : today > periods[i].end ? total : eachDay({ start: periods[i].start, end: today }).length;
    const baseProj = projectSpend(spent[i], elapsed, total, await pastDaily(b, periods[i], match, opts));
    // 將本期尚未扣款但已知的定期支出計入預測
    const periodEnd = periods[i].end;
    let upcomingRecurring = 0;
    for (const r of recurringRules) {
      const tpl = r.template;
      if (tpl.type && tpl.type !== 'expense') continue;
      if (r.nextDue > today && r.nextDue <= periodEnd && tpl.amountMinor && tpl.amountMinor > 0) {
        if (!b.categoryId || tpl.categoryId === b.categoryId || children.get(b.categoryId)?.has(tpl.categoryId ?? '')) {
          upcomingRecurring += tpl.amountMinor;
        }
      }
    }
    const projection = upcomingRecurring > 0
      ? { ...baseProj, projected: baseProj.projected + upcomingRecurring }
      : baseProj;
    out.push({
      budget: b,
      period: periods[i],
      carryIn: chain[i].carryIn,
      status,
      history: periods.map((p, k) => ({ period: p, limit: chain[k].limit, spent: spent[k] })),
      projection,
    });
  }
  // 總預算排最前，其次依使用率
  return out.sort((a, b) => (a.budget.categoryId ? 1 : 0) - (b.budget.categoryId ? 1 : 0) || b.status.pct - a.status.pct);
}

// ───────────── 專案 ─────────────

export async function saveProject(input: Omit<Project, 'id' | 'createdAt' | 'updatedAt'>, id?: string): Promise<string> {
  if (id) { await db.projects.update(id, { ...input, updatedAt: now() }); return id; }
  const row: Project = { ...input, id: uid(), createdAt: now(), updatedAt: now() };
  await db.projects.add(row);
  return row.id;
}

/** 刪除專案：帳目與設定保留，只移除專案關聯 */
export async function deleteProject(id: string) {
  await db.transaction('rw', [db.projects, db.transactions, db.transfers, db.budgets, db.recurring_rules, db.templates], async () => {
    const t = now();
    await db.transactions.where('projectId').equals(id).modify((row) => { delete row.projectId; row.updatedAt = t; });
    await db.transfers.filter((row) => row.projectId === id).modify((row) => { delete row.projectId; row.updatedAt = t; });
    await db.budgets.filter((row) => row.projectId === id).modify((row) => { row.projectId = ''; row.updatedAt = t; });
    await db.recurring_rules.filter((row) => row.template.projectId === id).modify((row) => { delete row.template.projectId; row.updatedAt = t; });
    await db.templates.filter((row) => row.payload.projectId === id).modify((row) => { delete row.payload.projectId; row.updatedAt = t; });
    await db.projects.delete(id);
  });
}

export async function projectStats(project: Project) {
  const txs = (await db.transactions.where('projectId').equals(project.id).toArray()).filter((t) => !t.deletedAt && t.type !== 'adjust' && !t.excludeFromStats);
  const base = await getSetting('baseCurrency');
  const rates = new Map((await db.exchange_rates.toArray()).map((r) => [`${r.base}>${r.quote}`, r]));
  const rateBaseToProject = project.currency === base ? null : resolveRate(rates, base, project.currency);
  // 以專案幣別計：同幣別直接用原幣金額，否則由主幣別換算
  const inProject = (t: Transaction) => {
    if (t.currency === project.currency) return t.split ? scaleMinor(t.amountMinor, t.split.myShareMinor, t.amountMinor) : t.amountMinor;
    if (project.currency === base) return statAmount(t);
    return rateBaseToProject ? convertMinor(statAmount(t), base, project.currency, rateBaseToProject) : 0;
  };
  let expense = 0, income = 0, expenseBase = 0;
  const byCat = new Map<string, number>();
  const byDay = new Map<string, number>();
  for (const t of txs) {
    const v = inProject(t);
    if (t.type === 'income') income += v;
    else {
      expense += v;
      expenseBase += statAmount(t);
      byCat.set(t.categoryId, (byCat.get(t.categoryId) ?? 0) + v);
      byDay.set(t.date, (byDay.get(t.date) ?? 0) + v);
    }
  }
  return { txs, expense, income, expenseBase, byCat, byDay, base };
}

// ───────────── 週期／訂閱 ─────────────

export type RecurringInput = Pick<RecurringRule, 'kind' | 'name' | 'template' | 'rule' | 'startDate' | 'mode' | 'remindDaysBefore' | 'subscription' | 'active'> & { at?: string };

export async function saveRecurring(input: RecurringInput, id?: string): Promise<string> {
  const today = todayKey();
  if (id) {
    const old = await db.recurring_rules.get(id);
    if (!old) throw new Error('規則不存在');
    const ruleChanged = JSON.stringify(old.rule) !== JSON.stringify(input.rule) || old.startDate !== input.startDate;
    let nextDue = old.nextDue;
    if (ruleChanged) {
      if (input.startDate > today || (old.doneCount === 0 && input.startDate >= today)) {
        nextDue = input.startDate;
      } else {
        nextDue = nextAfter(input.rule, input.startDate, old.nextDue < today ? today : old.nextDue) ?? old.nextDue;
      }
    }
    await db.recurring_rules.update(id, { ...input, nextDue, updatedAt: now() });
    return id;
  }
  const row: RecurringRule = { ...input, id: uid(), nextDue: input.startDate, doneCount: 0, pendingDates: [], createdAt: now(), updatedAt: now() };
  await db.recurring_rules.add(row);
  return row.id;
}

function templateToInput(r: RecurringRule, date: string): TxInput {
  const t = r.template;
  return {
    id: `rec-${r.id}-${date}`,
    type: (t.type as TxInput['type']) ?? 'expense',
    accountId: t.accountId!, categoryId: t.categoryId!, amountMinor: t.amountMinor!, currency: t.currency!,
    date, ts: new Date(`${date}T${r.rule.count === 1 && r.at ? r.at : '09:00'}:00`).getTime(), note: t.note || r.name, tagIds: t.tagIds ?? [], projectId: t.projectId,
    recurringRuleId: r.id,
  };
}

/** 補齊到期的週期帳目；回傳新入帳數與待確認數 */
export async function processRecurring(today = todayKey()): Promise<{ created: number; pending: number }> {
  const rules = await db.recurring_rules.where('nextDue').belowOrEqual(today).toArray();
  let created = 0, pending = 0;
  const nowHm = new Date().toTimeString().slice(0, 5);
  for (const r of rules) {
    if (!r.active) continue;
    if (!r.template.accountId || !(await db.accounts.get(r.template.accountId))) continue;
    // 單次排程排了時間：當天還沒到那個時間先不處理（不論自動記帳或等你確認）
    if (r.rule.count === 1 && r.at && today === todayKey() && r.nextDue >= today && nowHm < r.at) continue;
    const due = occurrences(r.rule, r.startDate, r.nextDue, today, 400);
    const pend = [...r.pendingDates];
    const completed: string[] = [];
    for (const d of due) {
      if (r.mode === 'auto') {
        try {
          await addTransaction(templateToInput(r, d)); created++;
          if (r.rule.count === 1) void announceAutoBooked(r); // 單次排程自動記帳：記完要讓使用者知道
        } catch (e) { console.warn('[recurring]', e); break; }
      } else if (!pend.includes(d)) { pend.push(d); pending++; }
      completed.push(d);
    }
    if (due.length && !completed.length) continue;
    const lastDone = completed[completed.length - 1] ?? r.nextDue;
    const next = nextAfter(r.rule, r.startDate, completed.length ? lastDone : addDaysSafe(r.nextDue, -1));
    await db.transaction('rw', db.recurring_rules, async () => {
      const fresh = await db.recurring_rules.get(r.id);
      if (!fresh || !fresh.active || fresh.nextDue !== r.nextDue) return;
      const mergedPend = [...fresh.pendingDates];
      for (const d of pend) {
        if (!mergedPend.includes(d)) mergedPend.push(d);
      }
      await db.recurring_rules.update(r.id, {
        nextDue: next ?? '9999-12-31',
        doneCount: fresh.doneCount + completed.length,
        pendingDates: mergedPend,
        active: next ? 1 : 0,
        updatedAt: now(),
      });
    });
  }
  return { created, pending };
}

/** 單次排程到時間、App 自動記下之後的通知（提醒中心＋系統通知）；失敗不影響記帳 */
async function announceAutoBooked(r: RecurringRule): Promise<void> {
  try {
    const [{ notify }, { formatMoney }] = await Promise.all([import('@/services/notifications'), import('@/domain/money')]);
    const amt = formatMoney(r.template.amountMinor ?? 0, r.template.currency ?? 'TWD');
    await notify(`✅ 已幫你記下：${r.name}`, `${amt}（排程記帳）`, '/ledger', 'subscription', `once-booked:${r.id}`);
  } catch { /* 通知失敗不重要 */ }
}

function addDaysSafe(d: string, n: number) {
  const x = new Date(`${d}T00:00:00`);
  x.setDate(x.getDate() + n);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
}

export async function confirmPending(ruleId: string, date: string, amountMinor?: number) {
  const r = await db.recurring_rules.get(ruleId);
  if (!r || !r.pendingDates.includes(date)) return;
  const input = templateToInput(r, date);
  if (amountMinor !== undefined) input.amountMinor = amountMinor;
  const amounts = await resolveAmounts(input);
  await db.transaction('rw', [db.recurring_rules, db.transactions, db.accounts, db.attachments, db.transfers, db.durables, db.debts, db.stock_trades], async () => {
    const current = await db.recurring_rules.get(ruleId);
    if (!current?.pendingDates.includes(date)) return;
    const existing = await db.transactions.get(input.id!);
    if (existing?.deletedAt) {
      await db.transactions.update(existing.id, { ...input, ...amounts, updatedAt: now() });
      await restoreTransactions([existing.id]);
    } else await addTransaction(input, amounts);
    await db.recurring_rules.update(ruleId, { pendingDates: current.pendingDates.filter((d) => d !== date), updatedAt: now() });
    if (current.kind === 'subscription' && amountMinor !== undefined && amountMinor !== current.template.amountMinor) {
      await db.recurring_rules.update(ruleId, {
        template: { ...current.template, amountMinor },
        subscription: { ...(current.subscription ?? { service: current.name, priceHistory: [] }), priceHistory: [...(current.subscription?.priceHistory ?? []), { date, amountMinor }] },
        updatedAt: now(),
      });
    }
  });
}

export async function skipPending(ruleId: string, date: string) {
  const r = await db.recurring_rules.get(ruleId);
  if (r) await db.recurring_rules.update(ruleId, { pendingDates: r.pendingDates.filter((d) => d !== date) });
}

// ───────────── 分期 ─────────────

export type InstallmentInput = Pick<Installment, 'name' | 'accountId' | 'categoryId' | 'principalMinor' | 'currency' | 'periods' | 'aprDec' | 'feeMinor' | 'feeMode' | 'firstDate'> & { id?: string };

export async function addInstallment(input: InstallmentInput): Promise<string> {
  if (input.id) {
    const existing = await db.installments.get(input.id);
    if (existing) return existing.id;
  }
  const schedule = buildSchedule(input);
  const row: Installment = { ...input, id: input.id ?? uid(), schedule, status: 'active', createdAt: now(), updatedAt: now() };
  await db.installments.add(row);
  await processInstallments(todayKey(), row.id);
  return row.id;
}

/** 到期期數自動拆成帳目 */
export async function processInstallments(today = todayKey(), installmentId?: string): Promise<number> {
  const list = (await db.installments.where('status').equals('active').toArray()).filter((r) => !installmentId || r.id === installmentId);
  let created = 0;
  for (const inst of list) {
    const schedule = [...inst.schedule];
    let changed = false;
    for (const item of schedule) {
      if (item.transactionId || item.date > today) continue;
      if (!(await db.accounts.get(inst.accountId))) break;
      const tx = await addTransaction({
        id: `inst-${inst.id}-${item.no}`,
        type: 'expense', accountId: inst.accountId, categoryId: inst.categoryId, amountMinor: periodTotal(item),
        currency: inst.currency, date: item.date, ts: new Date(`${item.date}T08:00:00`).getTime(),
        note: `${inst.name}（分期 ${item.no}/${inst.periods}）`, installmentId: inst.id, installmentNo: item.no,
      });
      item.transactionId = tx.id;
      changed = true;
      created++;
    }
    if (changed) {
      await db.installments.update(inst.id, { schedule, status: schedule.every((s) => s.transactionId) ? 'done' : 'active', updatedAt: now() });
    }
  }
  return created;
}

/** 刪除分期：已入帳的帳目保留（清除分期關聯），未到期的期數取消 */
export async function deleteInstallment(id: string) {
  await db.transaction('rw', [db.installments, db.transactions], async () => {
    const t = now();
    await db.transactions.where('installmentId').equals(id).modify((row) => {
      delete row.installmentId;
      delete row.installmentNo;
      row.updatedAt = t;
    });
    await db.installments.delete(id);
  });
}

/** 刪除週期規則：已入帳的帳目保留（清除週期關聯） */
export async function deleteRecurringRule(id: string) {
  await db.transaction('rw', [db.recurring_rules, db.transactions], async () => {
    const t = now();
    await db.transactions.where('recurringRuleId').equals(id).modify((row) => {
      delete row.recurringRuleId;
      row.updatedAt = t;
    });
    await db.recurring_rules.delete(id);
  });
}

// ───────────── 分帳／代墊 ─────────────

export async function findOrCreatePerson(name: string): Promise<Person> {
  const n = name.trim();
  const exist = await db.people.where('name').equals(n).first();
  if (exist) return exist;
  const p: Person = { id: uid(), name: n, createdAt: now(), updatedAt: now() };
  await db.people.add(p);
  return p;
}

export async function addDebts(rows: (Omit<Debt, 'id' | 'createdAt' | 'updatedAt' | 'settled'> & { id?: string })[]): Promise<string[]> {
  const full: Debt[] = rows.map((r) => ({ ...r, id: r.id ?? uid(), settled: 0, createdAt: now(), updatedAt: now() }));
  await db.debts.bulkAdd(full);
  return full.map((d) => d.id);
}

export interface LoanInput {
  id?: string;
  direction: Debt['direction'];
  personName: string;
  amountMinor: number;
  currency: string;
  date: string;
  ts: number;
  note: string;
  /** 有值：借出（錢從此帳戶付出）／借入（錢存入此帳戶）；沒有值：只記錄欠款，不動帳戶 */
  accountId?: string;
  /** 只記錄「我欠對方」且不動帳戶時：還款時要記入的支出分類 */
  categoryId?: string;
}

/**
 * 應收／應付帳款（記帳面板）：
 * - 應收（they_owe_me）＋帳戶 = 借出：帳戶扣款，記為「借出／還款」，不計入收支與預算
 * - 應付（i_owe_them）＋帳戶 = 借入：帳戶入帳，記為「借入／收款」，不計入收支與預算
 * - 不選帳戶：只建立欠款紀錄，結清時再記帳
 */
export async function addLoan(input: LoanInput): Promise<{ debtId: string; txId?: string }> {
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) throw new Error('金額需為正整數最小單位');
  return db.transaction('rw', [db.people, db.debts, db.transactions, db.accounts, db.attachments, db.settings, db.exchange_rates], async () => {
    const existing = input.id ? await db.debts.get(input.id) : undefined;
    if (existing) return { debtId: existing.id, txId: existing.loanTxId };
    const person = await findOrCreatePerson(input.personName);
    let txId: string | undefined;
    if (input.accountId) {
      const out = input.direction === 'they_owe_me';
      const tx = await addTransaction({
        id: input.id, type: out ? 'expense' : 'income', accountId: input.accountId, categoryId: out ? 'sys-debt-out' : 'sys-debt-in',
        amountMinor: input.amountMinor, currency: input.currency, date: input.date, ts: input.ts,
        note: `${out ? '借給' : '向'} ${person.name}${out ? '' : ' 借入'}${input.note ? `：${input.note}` : ''}`,
        excludeFromStats: true, excludeFromBudget: true,
      });
      txId = tx.id;
    }
    const [debtId] = await addDebts([{
      id: input.id, personId: person.id, direction: input.direction, amountMinor: input.amountMinor, currency: input.currency,
      date: input.date, note: input.note, loanTxId: txId,
      categoryId: input.direction === 'i_owe_them' && !txId ? input.categoryId : undefined,
    }]);
    return { debtId, txId };
  });
}

/** 復原 addLoan：刪除欠款與帳目 */
export async function removeLoan(debtId: string) {
  await db.transaction('rw', [db.debts, db.transactions, db.transfers, db.accounts, db.durables, db.stock_trades], async () => {
    const d = await db.debts.get(debtId);
    if (!d) return;
    if (d.settleTransferId) await deleteTransactions([d.settleTransferId]);
    if (d.loanTxId) await deleteTransactions([d.loanTxId]);
    await db.debts.delete(debtId);
  });
}

/**
 * 結清：可選擇記錄到帳戶。
 * - 借出／借入（loanTxId 有值）：現金當初已流動 → 收回／還款都不計入收支與預算
 * - 對方還我：收入（不計入收支統計，因為原本的支出已只算我的份額）
 * - 我還對方：支出（計入統計，分類用債務上的分類）
 */
export async function settleDebt(
  id: string,
  accountId?: string,
  opts?: { date?: string; ts?: number; note?: string; amountMinor?: number; currency?: string; requireUnsettled?: boolean },
): Promise<string> {
  return db.transaction('rw', [db.debts, db.people, db.transactions, db.accounts, db.attachments, db.settings, db.exchange_rates], async () => {
    const d = await db.debts.get(id);
    if (!d || d.settled) {
      if (opts?.requireUnsettled) throw new Error('這筆欠款已結清，請重新整理收件匣');
      return id;
    }
    if (opts?.currency && opts.currency.toUpperCase() !== d.currency.toUpperCase()) {
      throw new Error(`還款金額幣別（${opts.currency}）與欠款幣別（${d.currency}）不符`);
    }
    const settleMinor = opts?.amountMinor !== undefined && opts.amountMinor > 0 && opts.amountMinor < d.amountMinor
      ? opts.amountMinor
      : d.amountMinor;
    const isPartial = settleMinor < d.amountMinor;
    let txId: string | undefined;
    if (accountId) {
      const person = await db.people.get(d.personId);
      const theyPay = d.direction === 'they_owe_me';
      const loan = !!d.loanTxId;
      const tx = await addTransaction({
        type: theyPay ? 'income' : 'expense',
        accountId,
        categoryId: loan ? (theyPay ? 'sys-debt-in' : 'sys-debt-out') : theyPay ? 'inc-refund' : d.categoryId || 'exp-other_exp',
        amountMinor: settleMinor, currency: d.currency, date: opts?.date ?? todayKey(), ts: opts?.ts ?? Date.now(),
        note: opts?.note?.trim() || `${theyPay ? '收回' : '還給'} ${person?.name ?? ''}${d.note ? `：${d.note}` : ''}`,
        excludeFromStats: theyPay || loan,
        excludeFromBudget: loan || undefined,
      });
      txId = tx.id;
    }
    const t = now();
    if (isPartial) {
      const paidId = uid();
      await db.debts.add({
        ...d,
        id: paidId,
        amountMinor: settleMinor,
        settled: 1,
        settledAt: t,
        settleTransferId: txId,
        createdAt: t,
        updatedAt: t,
      });
      await db.debts.update(id, { amountMinor: d.amountMinor - settleMinor, updatedAt: t });
      if (d.transactionId) {
        const parent = await db.transactions.get(d.transactionId);
        if (parent?.split && !parent.split.debtIds.includes(paidId)) {
          await db.transactions.update(parent.id, {
            split: { ...parent.split, debtIds: [...parent.split.debtIds, paidId] },
            updatedAt: t,
          });
        }
      }
      return paidId;
    }
    await db.debts.update(id, { settled: 1, settledAt: t, settleTransferId: txId, updatedAt: t });
    return id;
  });
}

/** 找可用來結清的既有收入，排除已作他用的帳目。 */
export async function listSplitReceipts(amountMinor: number, currency: string, fromDate: string): Promise<Transaction[]> {
  const [income, debts] = await Promise.all([
    db.transactions.where('date').aboveOrEqual(fromDate).reverse().toArray(),
    db.debts.toArray(),
  ]);
  const linked = new Set(debts.map((debt) => debt.settleTransferId));
  return income.filter((tx) => isSplitReceipt(tx, amountMinor, currency) && !linked.has(tx.id));
}

function isSplitReceipt(tx: Transaction, amountMinor: number, currency: string): boolean {
  return tx.type === 'income' && !tx.deletedAt && !tx.splitReceipt && !tx.refundOfTxId && !tx.transferId
    && !tx.stockTradeId && !tx.dividendId && !tx.excludeFromStats && tx.amountMinor === amountMinor && tx.currency === currency;
}

/** 將既有收款與同一筆分帳的欠款連結，保持帳戶餘額與原交易 ID。 */
export async function linkSplitReceipt(parentId: string, debtIds: string[], receiptId: string): Promise<void> {
  if (!debtIds.length || new Set(debtIds).size !== debtIds.length) throw new Error('請選擇要結清的分帳款項');
  await db.transaction('rw', [db.debts, db.transactions], async () => {
    const [parent, receipt, rows, linked] = await Promise.all([
      db.transactions.get(parentId), db.transactions.get(receiptId), db.debts.bulkGet(debtIds),
      db.debts.filter((debt) => debt.settleTransferId === receiptId).first(),
    ]);
    if (!parent?.split || parent.deletedAt || rows.some((row) => !row || row.deletedAt || row.settled
      || row.direction !== 'they_owe_me' || row.transactionId !== parent.id || row.currency !== parent.currency
      || !parent.split!.debtIds.includes(row.id))) throw new Error('分帳狀態已變更，請重新選擇');
    const amount = rows.reduce((sum, row) => sum + row!.amountMinor, 0);
    if (!receipt || linked || receipt.date < parent.date || !isSplitReceipt(receipt, amount, parent.currency)) {
      throw new Error('這筆收款已無法連結，請核對金額、幣別及日期後重試');
    }
    const time = now();
    await db.transactions.update(receipt.id, {
      splitReceipt: { excludeFromStats: receipt.excludeFromStats, excludeFromBudget: receipt.excludeFromBudget },
      excludeFromStats: true, excludeFromBudget: true, updatedAt: time,
    });
    await db.debts.where('id').anyOf(debtIds).modify({ settled: 1, settledAt: time, settleTransferId: receipt.id, updatedAt: time });
  });
}

/** 解除既有入帳連結時保留原收款。由結清動作新增的帳目仍一併撤銷。 */
export async function unsettleDebt(id: string) {
  await db.transaction('rw', [db.debts, db.transactions, db.transfers, db.accounts, db.durables, db.stock_trades], async () => {
    const d = await db.debts.get(id);
    if (!d) return;
    const receipt = d.settleTransferId ? await db.transactions.get(d.settleTransferId) : undefined;
    if (receipt?.splitReceipt) {
      const time = now();
      await db.debts.filter((row) => row.settleTransferId === receipt.id).modify({
        settled: 0, settledAt: undefined, settleTransferId: undefined, updatedAt: time,
      });
      await db.transactions.update(receipt.id, {
        excludeFromStats: receipt.splitReceipt.excludeFromStats, excludeFromBudget: receipt.splitReceipt.excludeFromBudget,
        splitReceipt: undefined, updatedAt: time,
      });
      return;
    }
    if (d.settleTransferId) await deleteTransactions([d.settleTransferId]);
    await db.debts.update(id, { settled: 0, settledAt: undefined, settleTransferId: undefined, updatedAt: now() });
  });
}

// ───────────── 存錢目標 ─────────────

export async function saveGoal(input: Omit<Goal, 'id' | 'createdAt' | 'updatedAt'>, id?: string): Promise<string> {
  if (id) { await db.goals.update(id, { ...input, updatedAt: now() }); return id; }
  const row: Goal = { ...input, id: uid(), createdAt: now(), updatedAt: now() };
  await db.goals.add(row);
  return row.id;
}

/** 目前已存金額：連結帳戶餘額合計（換算為目標幣別）＋手動存入 */
export async function goalSaved(goal: Goal): Promise<number> {
  let total = goal.manualSavedMinor;
  if (goal.linkedAccountIds.length) {
    const accs = (await db.accounts.bulkGet(goal.linkedAccountIds)).filter(Boolean);
    const rates = new Map((await db.exchange_rates.toArray()).map((r) => [`${r.base}>${r.quote}`, r]));
    for (const a of accs) {
      if (a!.currency === goal.currency) total += a!.balanceMinor;
      else {
        const r = resolveRate(rates, a!.currency, goal.currency);
        if (r) total += convertMinor(a!.balanceMinor, a!.currency, goal.currency, r);
      }
    }
  }
  return total;
}

// ───────────── 已存篩選 ─────────────

export async function saveFilter(name: string, filter: TxFilter): Promise<string> {
  const count = await db.saved_filters.count();
  const row: SavedFilter = { id: uid(), name, filter, sort: count, createdAt: now(), updatedAt: now() };
  await db.saved_filters.add(row);
  return row.id;
}

/** 套用進階篩選（純記憶體過濾，資料已先依日期區間縮小） */
export function matchFilter(t: Transaction, f: TxFilter, catChildren?: Map<string, Set<string>>): boolean {
  if (f.types?.length && !f.types.includes(t.type)) return false;
  if (f.accountIds?.length && !f.accountIds.includes(t.accountId)) return false;
  if (f.categoryIds?.length) {
    const ok = f.categoryIds.some((c) => (catChildren?.get(c) ?? new Set([c])).has(t.categoryId));
    if (!ok) return false;
  }
  if (f.projectIds?.length && !f.projectIds.includes(t.projectId ?? '')) return false;
  if (f.tagIds?.length) {
    const has = (id: string) => t.tagIds.includes(id);
    if (f.tagMode === 'all' ? !f.tagIds.every(has) : !f.tagIds.some(has)) return false;
  }
  if (f.minMinor !== undefined && t.amountMinor < f.minMinor) return false;
  if (f.maxMinor !== undefined && t.amountMinor > f.maxMinor) return false;
  if (f.keyword && !t.note.toLowerCase().includes(f.keyword.toLowerCase())) return false;
  return true;
}

export { categoryChildren };

// ───────────── 心願清單（冷靜期） ─────────────

export type WishInput = Pick<Wish, 'name' | 'priceMinor' | 'currency' | 'coolDays' | 'note' | 'url' | 'categoryId'>;

export async function addWish(input: WishInput): Promise<string> {
  const today = todayKey();
  const row: Wish = { ...input, id: uid(), status: 'waiting', addedOn: today, decideAt: addDaysSafe(today, Math.max(1, input.coolDays)), createdAt: now(), updatedAt: now() };
  await db.wishes.add(row);
  return row.id;
}

/** 決定：買了（可連結帳目）或放棄（計入「冷靜期幫你省下」） */
export async function decideWish(id: string, decision: 'bought' | 'abandoned', transactionId?: string) {
  await db.wishes.update(id, { status: decision, decidedAt: now(), transactionId, updatedAt: now() });
}

/** 再冷靜一段時間 */
export async function extendWish(id: string, days: number) {
  const w = await db.wishes.get(id);
  if (!w) return;
  const base = w.decideAt > todayKey() ? w.decideAt : todayKey();
  await db.wishes.update(id, { decideAt: addDaysSafe(base, days), updatedAt: now() });
}


// ───────────── 預算建議 ─────────────

export interface SuggestedBudgets {
  /** 納入計算的完整月份數（過去最多 3 個記帳月，有花費的才算） */
  monthsUsed: number;
  total: BudgetSuggestion | null;
  /** 各大分類（含子分類合計），花費由多到少 */
  byCategory: { categoryId: string; suggestion: BudgetSuggestion }[];
}

/** 依過去 3 個「完整記帳月」的實際支出，建議每月總預算與各分類預算 */
export async function suggestBudgets(today = todayKey()): Promise<SuggestedBudgets> {
  const [monthStartDay, cats] = await Promise.all([getSetting('monthStartDay'), db.categories.toArray()]);
  const root = new Map(cats.map((c) => [c.id, c.parentId || c.id]));
  const ranges: Range[] = [];
  let cursor = accountingMonth(today, monthStartDay).start;
  for (let k = 0; k < 3; k++) {
    const r = accountingMonth(addDays(cursor, -1), monthStartDay);
    ranges.push(r);
    cursor = r.start;
  }
  const txs = await db.transactions.where('date').between(ranges[ranges.length - 1].start, ranges[0].end, true, true)
    .filter((t) => !t.deletedAt && (t.type === 'expense' || t.type === 'transfer_fee') && !t.excludeFromStats && !t.excludeFromBudget && !t.categoryId.startsWith('sys-'))
    .toArray();
  const totals = ranges.map(() => 0);
  const perCat = new Map<string, number[]>();
  for (const t of txs) {
    const k = ranges.findIndex((r) => t.date >= r.start && t.date <= r.end);
    if (k < 0) continue;
    const v = statAmount(t);
    totals[k] += v;
    const c = root.get(t.categoryId) ?? t.categoryId;
    const arr = perCat.get(c) ?? ranges.map(() => 0);
    arr[k] += v;
    perCat.set(c, arr);
  }
  const base = useSettings.getState().baseCurrency || 'TWD';
  const byCategory = [...perCat.entries()]
    .map(([categoryId, arr]) => ({ categoryId, suggestion: suggestBudget(arr, base) }))
    .filter((x): x is { categoryId: string; suggestion: BudgetSuggestion } => !!x.suggestion)
    .sort((a, b) => b.suggestion.avgMinor - a.suggestion.avgMinor);
  return { monthsUsed: totals.filter((v) => v > 0).length, total: suggestBudget(totals, base), byCategory };
}

/** 一鍵建立：每月總預算＋花費最多的幾個分類（已經有的分類不重複建立）；回傳新建的預算 id */
export async function createSuggestedBudgets(sug: SuggestedBudgets, currency: string, topN = 5): Promise<string[]> {
  const existing = await db.budgets.toArray();
  const have = new Set(existing.filter((b) => b.periodType === 'month' && !b.projectId).map((b) => b.categoryId));
  const cats = new Map((await db.categories.toArray()).map((c) => [c.id, c]));
  const start = todayKey().slice(0, 8) + '01';
  const ids: string[] = [];
  const add = async (name: string, categoryId: string, amountMinor: number) => {
    ids.push(await saveBudget({ name, periodType: 'month', startDate: start, amountMinor, currency, categoryId, projectId: '', rollover: false, alertPercents: [80], active: 1 }));
  };
  if (sug.total && !have.has('')) await add('每月總預算', '', sug.total.suggestedMinor);
  for (const { categoryId, suggestion } of sug.byCategory.slice(0, topN)) {
    if (have.has(categoryId)) continue;
    await add(`${cats.get(categoryId)?.name ?? '分類'}預算`, categoryId, suggestion.suggestedMinor);
  }
  return ids;
}

/** 清除某位往來對象的所有已結清借貸紀錄 */
export async function clearSettledDebts(personId: string): Promise<void> {
  const t = Date.now();
  await db.transaction('rw', [db.debts], async () => {
    const settled = await db.debts.where('personId').equals(personId).filter((d) => !!d.settled && !d.deletedAt).toArray();
    const hardIds = settled.filter((d) => !d.transactionId).map((d) => d.id);
    const softIds = settled.filter((d) => !!d.transactionId).map((d) => d.id);
    if (hardIds.length) await db.debts.bulkDelete(hardIds);
    for (const id of softIds) await db.debts.update(id, { deletedAt: t, updatedAt: t });
  });
}
