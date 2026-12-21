import type { Account, Category, Transaction } from '@/db/types';
import { statAmount } from '@/domain/ledger';
import { formatMoney, toMinor } from '@/domain/money';
import type { Range } from '@/domain/period';
import type { AgentData, ResolvedStep, ToolName } from './types';

export const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
export const num = (v: unknown): number => { const n = typeof v === 'number' ? v : Number(String(v ?? '').replace(/,/g, '')); return Number.isFinite(n) ? n : NaN; };
export const dateOrNull = (v: unknown): string | null => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
export const cur3 = (v: unknown): string | null => { const s = str(v).toUpperCase(); return /^[A-Z]{3}$/.test(s) ? s : null; };

export const usableCat = (c: Category) => !c.archived && !c.deletedAt && !c.system;

/** 名稱換成分類：名稱完全相同者優先取主分類；kind 給了就只看該類 */
export function findCategory(cats: Category[], name: string, kind?: 'expense' | 'income'): Category | undefined {
  const hit = cats.filter((c) => usableCat(c) && c.name === name && (!kind || c.kind === kind));
  return hit.find((c) => !c.parentId) ?? hit[0];
}
export const findAccount = (accs: Account[], name: string) => accs.find((a) => !a.archived && !a.deletedAt && a.name === name);
export const findProject = (d: AgentData, name: string) => (d.projects ?? []).find((p) => p.name === name && p.status === 'active');

/** 預算是否涵蓋這個分類（總預算涵蓋全部；分類預算涵蓋自己與子分類） */
export function budgetCovers(budgetCategoryId: string, txCategoryId: string, catMap: Map<string, Category>): boolean {
  return !budgetCategoryId || budgetCategoryId === txCategoryId || catMap.get(txCategoryId)?.parentId === budgetCategoryId;
}

/** 這筆帳目會不會被預算計算（與 db/repo/plan.ts 的 budgetMatcher 一致） */
export const countsForBudget = (t: Transaction) =>
  !t.deletedAt && (t.type === 'expense' || t.type === 'transfer_fee') && !t.excludeFromStats && !t.excludeFromBudget;

export const inRange = (d: string, r: Range) => d >= r.start && d <= r.end;
export const fmt = (minor: number, cur: string) => formatMoney(minor, cur, { decimals: 0 });
export const minorOf = (amount: number, cur: string) => toMinor(amount, cur);

/** 本月（記帳月）在某個分類範圍內已花多少 */
export function spentInMonth(txs: Transaction[], budgetCategoryId: string, catMap: Map<string, Category>, month: Range): number {
  let s = 0;
  for (const t of txs) if (countsForBudget(t) && inRange(t.date, month) && budgetCovers(budgetCategoryId, t.categoryId, catMap)) s += statAmount(t);
  return s;
}

export const blockedStep = (tool: ToolName, title: string, why: string): ResolvedStep => ({ op: null, preview: { tool, title, lines: [], warnings: [], blocked: why } });
export const isDebtAccount = (a: Account) => a.isLiability || a.type === 'credit' || a.type === 'loan';
export const usableAcc = (a: Account) => !a.archived && !a.deletedAt;
/** 這些會動帳戶的工具只做主幣別（外幣要匯率，請用記帳面板） */
export const baseOnly = (a: Account, d: AgentData) => a.currency === d.baseCurrency;

export function balanceLine(acc: Account, before: number, after: number, warnings: string[]): string {
  const debt = isDebtAccount(acc);
  if (!debt && after < 0 && before >= 0) warnings.push(`「${acc.name}」餘額會變成負數（${fmt(after, acc.currency)}）`);
  else if (!debt && after < 0) warnings.push(`「${acc.name}」餘額本來就不夠，執行後是 ${fmt(after, acc.currency)}`);
  return `「${acc.name}」${debt ? '欠款' : '餘額'}：${fmt(debt ? -before : before, acc.currency)} → ${fmt(debt ? -after : after, acc.currency)}`;
}

export const sampleOf = (t: Transaction, catMap: Map<string, Category>) => ({ date: t.date, note: t.note || t.merchant || '（無備註）', amountMinor: statAmount(t), from: catMap.get(t.categoryId)?.name ?? '其他' });
