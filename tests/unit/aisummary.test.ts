/**
 * v2.0：給 AI 看的去識別化收支摘要、日常預算、預算建議套用、快取鍵
 */
import { describe, expect, it } from 'vitest';
import { buildFinanceSummary, dailyAllowance, hashJson, monthlyFixed, monthRanges, periodToAi, type SummaryInput } from '@/domain/aisummary';
import type { Category } from '@/db/types';
import type { PeriodSummary } from '@/domain/summary';

const cats: SummaryInput['cats'] = [
  { id: 'food', name: '飲食', kind: 'expense', parentId: '' },
  { id: 'lunch', name: '午餐', kind: 'expense', parentId: 'food' },
  { id: 'taxi', name: '交通', kind: 'expense', parentId: '' },
  { id: 'salary', name: '薪資', kind: 'income', parentId: '' },
];
const base = (txs: SummaryInput['txs']): SummaryInput => ({
  today: '2026-10-15', currency: 'TWD', decimals: 2, monthStartDay: 1, txs, cats,
  fixed: { subscriptions: 0, installments: 0, loans: 0, otherRecurring: 0 }, budgets: [], goals: [],
});
const tx = (date: string, amount: number, type: 'expense' | 'income' = 'expense', categoryId = 'lunch') => ({ date, type, categoryId, amount: amount * 100 });

describe('monthRanges', () => {
  it('由舊到新，最後一個是本期', () => {
    const r = monthRanges('2026-10-15', 1, 3);
    expect(r.map((x) => x.start)).toEqual(['2026-07-01', '2026-08-01', '2026-09-01', '2026-10-01']);
    expect(r[3].end).toBe('2026-10-31');
  });
  it('記帳月起算日 5 號', () => {
    expect(monthRanges('2026-10-03', 5, 1).map((x) => [x.start, x.end])).toEqual([['2026-08-05', '2026-09-04'], ['2026-09-05', '2026-10-04']]);
  });
});

describe('buildFinanceSummary', () => {
  const s = buildFinanceSummary(base([
    tx('2026-08-10', 3000), tx('2026-08-11', 1000, 'expense', 'taxi'), tx('2026-08-25', 50000, 'income', 'salary'),
    tx('2026-09-10', 5000), tx('2026-09-12', 2000, 'expense', 'taxi'), tx('2026-09-25', 50000, 'income', 'salary'),
    tx('2026-10-05', 800),
  ]));
  it('子分類併入主分類、金額轉整數元', () => {
    const sep = s.months.find((m) => m.label === '2026-09')!;
    expect(sep.expense).toBe(7000);
    expect(sep.byCategory).toEqual({ 飲食: 5000, 交通: 2000 });
    expect(sep.income).toBe(50000);
  });
  it('本期標示 partial 並帶已過天數，不列入平均', () => {
    const cur = s.months[s.months.length - 1];
    expect(cur).toMatchObject({ label: '2026-10', partial: true, daysElapsed: 15, expense: 800 });
    expect(s.completedMonths).toBe(2);
    expect(s.avgExpense).toBe(5500); // (4000 + 7000) / 2
    expect(s.avgIncome).toBe(50000);
  });
  it('沒有資料的舊月份不送', () => {
    expect(s.months.map((m) => m.label)).toEqual(['2026-08', '2026-09', '2026-10']);
  });
  it('下個月的標籤與天數', () => {
    expect(s.nextMonth).toEqual({ label: '2026-11', days: 30 });
  });
  it('去識別化：摘要裡沒有備註、帳戶、日期明細', () => {
    const json = JSON.stringify(s);
    expect(json).not.toMatch(/2026-09-10|2026-08-25|note|account|merchant/i);
  });
  it('包含耐用品、欠款借貸與專案去識別化維度', () => {
    const custom = buildFinanceSummary({
      ...base([]),
      durables: { count: 1, totalDailyBurn: 34, items: [{ name: 'iPhone', cost: 36900, days: 100, perDay: 34 }] },
      debts: { theyOweMe: 1500, iOweThem: 600, count: 2 },
      projects: { count: 1, items: [{ name: '日本旅行', spent: 45000, budget: 50000 }] },
    });
    expect(custom.durables?.count).toBe(1);
    expect(custom.durables?.items[0].name).toBe('iPhone');
    expect(custom.debts?.theyOweMe).toBe(1500);
    expect(custom.debts?.iOweThem).toBe(600);
    expect(custom.projects?.items[0].spent).toBe(45000);
  });
  it('分類超過 10 個時，其餘合併', () => {
    const many: SummaryInput['cats'] = Array.from({ length: 13 }, (_, i) => ({ id: `c${i}`, name: `分類${i}`, kind: 'expense' as const, parentId: '' }));
    const r = buildFinanceSummary({ ...base(many.map((c, i) => tx('2026-09-10', 1000 - i, 'expense', c.id))), cats: many });
    const sep = r.months.find((m) => m.label === '2026-09')!;
    expect(Object.keys(sep.byCategory)).toHaveLength(11);
    expect(sep.byCategory['其餘分類']).toBe(1000 - 10 + 1000 - 11 + 1000 - 12);
  });
  it('固定支出、預算、目標、淨資產都換成整數元', () => {
    const r = buildFinanceSummary({ ...base([]), fixed: { subscriptions: 39900, installments: 100000, loans: 0, otherRecurring: 0 }, budgets: [{ name: '飲食預算', limit: 1000000, spent: 250050 }],
      goals: [{ name: '旅行', target: 5000000, saved: 1250000, deadline: '2027-03-01' }], netWorth: 123456789 });
    expect(r.fixedMonthly).toEqual({ total: 1399, subscriptions: 399, installments: 1000, loans: 0, otherRecurring: 0 });
    expect(r.budgets[0]).toEqual({ name: '飲食預算', limit: 10000, spent: 2501 });
    expect(r.goals[0]).toEqual({ name: '旅行', target: 50000, saved: 12500, deadline: '2027-03-01' });
    expect(r.netWorth).toBe(1234568);
  });
  it('日幣（0 位小數）不再除 100', () => {
    const r = buildFinanceSummary({ ...base([{ date: '2026-09-10', type: 'expense', categoryId: 'food', amount: 5000 }]), decimals: 0, currency: 'JPY' });
    expect(r.months.find((m) => m.label === '2026-09')!.expense).toBe(5000);
  });
});

describe('monthlyFixed', () => {
  it('訂閱／週期依頻率換算月；分期取下一期；只算支出', () => {
    const f = monthlyFixed([
      { active: 1, kind: 'subscription', template: { type: 'expense', amountMinor: 39900 }, rule: { freq: 'month', interval: 1 } },
      { active: 1, kind: 'subscription', template: { type: 'expense', baseAmountMinor: 120000 }, rule: { freq: 'year', interval: 1 } },
      { active: 1, kind: 'normal', template: { type: 'expense', amountMinor: 1500000 }, rule: { freq: 'month', interval: 1 } },
      { active: 1, kind: 'normal', template: { type: 'income', amountMinor: 5000000 }, rule: { freq: 'month', interval: 1 } },
      { active: 0, kind: 'normal', template: { type: 'expense', amountMinor: 999 }, rule: { freq: 'month', interval: 1 } },
    ] as never, [
      { status: 'active', schedule: [{ no: 1, date: '2026-09-01', principalMinor: 1, interestMinor: 1, feeMinor: 1, transactionId: 't' }, { no: 2, date: '2026-11-01', principalMinor: 800, interestMinor: 100, feeMinor: 50 }] },
      { status: 'done', schedule: [{ no: 1, date: '2026-11-01', principalMinor: 9999, interestMinor: 0, feeMinor: 0 }] },
    ], [300000], '2026-10-15');
    expect(f).toEqual({ subscriptions: 39900 + 10000, otherRecurring: 1500000, installments: 950, loans: 300000 });
  });
});

describe('dailyAllowance', () => {
  it('（總預算 − 固定支出）÷ 天數，不為負', () => {
    expect(dailyAllowance(45000, 15000, 30)).toBe(1000);
    expect(dailyAllowance(10000, 15000, 30)).toBe(0);
    expect(dailyAllowance(45000, 0, 0)).toBe(0);
  });
});

describe('periodToAi', () => {
  it('只含分類層級統計，沒有備註與日期', () => {
    const catMap = new Map<string, Category>([['food', { id: 'food', name: '飲食' } as Category]]);
    const sum = { expense: 1234500, income: 0, prevExpense: 1000000, prevIncome: 0, changePct: 23.45, count: 12, noSpendDays: 4, elapsedDays: 30, dailyAvg: 41150,
      categories: [{ id: 'food', amount: 900000, prev: 700000, delta: 200000 }], biggest: { categoryId: 'food', baseAmountMinor: 300000, note: '機密備註', date: '2026-09-09' } } as unknown as PeriodSummary;
    const r = periodToAi(sum, catMap, '2026 年 9 月', 'TWD', 2);
    expect(r).toMatchObject({ expense: 12345, prevExpense: 10000, changePct: 23, categories: [{ name: '飲食', amount: 9000, prev: 7000 }], biggestSingle: { category: '飲食', amount: 3000 } });
    expect(JSON.stringify(r)).not.toMatch(/機密備註|2026-09-09/);
  });
});

describe('hashJson', () => {
  it('相同內容同雜湊、不同內容不同', () => {
    expect(hashJson({ a: 1, b: [1, 2] })).toBe(hashJson({ a: 1, b: [1, 2] }));
    expect(hashJson({ a: 1 })).not.toBe(hashJson({ a: 2 }));
  });
});
