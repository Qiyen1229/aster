import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/db/schema';
import { buildDefaultCategories } from '@/db/seed/categories';
import { addAccount } from '@/db/repo/accounts';
import { addTransaction } from '@/db/repo/ledger';
import { computeBudgets, saveBudget } from '@/db/repo/plan';
import { totals } from '@/domain/ledger';
import { analyze } from '@/domain/reports';
import { summarize } from '@/domain/summary';
import {
  matchInboxRefunds,
  offsetInboxEntryAsRefund,
  type InboxEntry,
  type InboxRaw,
} from '@/services/inbox';

const mock = vi.hoisted(() => ({
  ackBatches: [] as number[][],
}));

vi.mock('@/services/api', async (orig) => ({
  ...await orig<typeof import('@/services/api')>(),
  api: vi.fn(async (path: string, opts?: { body?: { ids?: number[] } }) => {
    if (path === '/inbox/items/ack') {
      const ids = opts?.body?.ids ?? [];
      mock.ackBatches.push(ids);
      return { ids };
    }
    return [];
  }),
}));

function makeRefundEntry(id: number, text: string, amount: number, date: string, accountId: string, merchant = ''): InboxEntry {
  const item: InboxRaw = {
    id,
    source: 'notify',
    text,
    amount: String(amount),
    merchant,
    card: '玉山',
    occurred: date,
    created_at: `${date}T12:00:00Z`,
  };
  return {
    item,
    drafts: [{
      kind: 'income',
      amount,
      currency: 'TWD',
      date,
      dateGiven: true,
      accountId,
      accountSource: 'rule',
      categoryId: 'inc-refund',
      categorySource: 'rule',
      note: merchant || '退款',
      raw: text,
      tagIds: [],
    }],
  };
}

describe('退款自動連回原交易與沖銷統計／預算', () => {
  beforeEach(async () => {
    await db.delete();
    await db.open();
    mock.ackBatches = [];
    await db.categories.bulkPut(buildDefaultCategories());
  });

  it('同時送出兩筆各 70 元退款抵銷 100 元原交易，只允許一筆且重試保留原筆數', async () => {
    const { id } = await addAccount({
      name: '銀行', type: 'bank', currency: 'TWD', initialBalanceMinor: 50000,
      icon: '', color: '', includeInNetWorth: true, isLiability: false,
    });
    const original = await addTransaction({
      type: 'expense', accountId: id, categoryId: 'exp-food', amountMinor: 10000,
      currency: 'TWD', date: '2026-11-24', ts: Date.parse('2026-11-24'), note: '原付款',
    });
    const entries = [101, 102].map((noticeId) => makeRefundEntry(noticeId, '退款 NT$70', 70, '2026-11-25', id));
    const results = await Promise.allSettled(entries.map((entry) => offsetInboxEntryAsRefund(entry, original.id)));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(await db.transactions.count()).toBe(2);
    expect((await db.accounts.get(id))?.balanceMinor).toBe(47000);
    const winner = entries[results.findIndex((result) => result.status === 'fulfilled')];
    await offsetInboxEntryAsRefund(winner, original.id);
    expect(await db.transactions.count()).toBe(2);
    expect((await db.accounts.get(id))?.balanceMinor).toBe(47000);
    expect(new Set(mock.ackBatches.flat())).toEqual(new Set([winner.item.id]));
  });

  it('收到退款通知時比對原消費、顯示確認提示，確認後沖銷原分類／帳戶／預算與收支統計', async () => {
    const acc = await addAccount({
      name: '玉山卡', type: 'credit', currency: 'TWD', initialBalanceMinor: 0,
      icon: '💳', color: '#000', includeInNetWorth: true, isLiability: true,
    });
    const cats = await db.categories.toArray();
    const catMap = new Map(cats.map((c) => [c.id, c]));
    const foodCat = cats.find((c) => c.id === 'exp-food-grocery') ?? cats.find((c) => c.kind === 'expense' && !c.system)!;

    await saveBudget({
      name: '飲食日用預算',
      categoryId: foodCat.parentId || foodCat.id,
      currency: 'TWD',
      projectId: '',
      amountMinor: 100000,
      periodType: 'month',
      startDate: '2026-11-01',
      rollover: false,
      alertPercents: [80],
      active: 1,
    });

    const orig = await addTransaction({
      type: 'expense',
      accountId: acc.id,
      categoryId: foodCat.id,
      amountMinor: 32000,
      currency: 'TWD',
      date: '2026-11-24',
      ts: new Date('2026-11-24T12:00:00').getTime(),
      merchant: '全聯',
      note: '全聯採買',
    });

    const entry = makeRefundEntry(101, '玉山銀行通知：全聯 刷退退款 NT$320', 320, '2026-11-29', acc.id, '全聯');
    await matchInboxRefunds([entry]);

    expect(entry.matchedRefunds).toHaveLength(1);
    expect(entry.matchedRefunds![0].txId).toBe(orig.id);
    expect(entry.matchedRefunds![0].matchKind).toBe('exact');
    expect(entry.review).toContain('這筆 $320 退款是否抵銷 11/24 的 全聯 消費？');

    const { txId } = await offsetInboxEntryAsRefund(entry, orig.id);
    expect(mock.ackBatches).toEqual([[101]]);

    const refundTx = await db.transactions.get(txId);
    expect(refundTx?.type).toBe('income');
    expect(refundTx?.refundOfTxId).toBe(orig.id);
    expect(refundTx?.accountId).toBe(acc.id);
    expect(refundTx?.categoryId).toBe(foodCat.id);

    // 帳戶餘額恢復為 0
    expect((await db.accounts.get(acc.id))?.balanceMinor).toBe(0);

    // 收支統計：支出扣回為 0，不會把退款灌進收入
    const allTxs = await db.transactions.toArray();
    const sum = totals(allTxs);
    expect(sum.expense).toBe(0);
    expect(sum.income).toBe(0);

    // 報表分類統計扣回為 0
    const rep = analyze(allTxs, catMap, { start: '2026-11-01', end: '2026-11-30' }, 'expense', '2026-11-29');
    expect(rep.expense).toBe(0);
    expect(rep.income).toBe(0);
    expect(rep.byMain.get(foodCat.parentId || foodCat.id) ?? 0).toBe(0);

    // 預算已花金額扣回為 0
    const budgets = await computeBudgets('2026-11-29');
    expect(budgets[0].status.spent).toBe(0);

    // 已全額沖銷的原消費不可再被同一筆或重複退款配對
    const dupEntry = makeRefundEntry(102, '全聯 退款 NT$320', 320, '2026-11-29', acc.id, '全聯');
    await matchInboxRefunds([dupEntry]);
    expect(dupEntry.matchedRefunds).toBeUndefined();
  });

  it('支援部分退款配對（同店家）且處理中退款不會被配對', async () => {
    const acc = await addAccount({
      name: '中信', type: 'credit', currency: 'TWD', initialBalanceMinor: 0,
      icon: '💳', color: '#000', includeInNetWorth: true, isLiability: true,
    });
    const orig = await addTransaction({
      type: 'expense',
      accountId: acc.id,
      categoryId: 'exp-other_exp',
      amountMinor: 50000,
      currency: 'TWD',
      date: '2026-11-20',
      ts: new Date('2026-11-20T10:00:00').getTime(),
      merchant: 'momo購物網',
      note: 'momo購物網',
    });

    const partial = makeRefundEntry(201, 'momo購物網 退款 NT$150', 150, '2026-11-28', acc.id, 'momo購物網');
    await matchInboxRefunds([partial]);
    expect(partial.matchedRefunds).toHaveLength(1);
    expect(partial.matchedRefunds![0].txId).toBe(orig.id);
    expect(partial.matchedRefunds![0].matchKind).toBe('partial');

    const pending = makeRefundEntry(202, 'momo購物網 退款申請處理中 NT$150', 150, '2026-11-28', acc.id, 'momo購物網');
    await matchInboxRefunds([pending]);
    expect(pending.matchedRefunds).toBeUndefined();
  });

  it('同帳戶但商家不符且金額大於原消費的入帳不會誤判為退款抵銷', async () => {
    const acc = await addAccount({
      name: '中信銀行', type: 'bank', currency: 'TWD', initialBalanceMinor: 0,
      icon: '🏦', color: '#000', includeInNetWorth: true, isLiability: false,
    });
    await addTransaction({
      type: 'expense',
      accountId: acc.id,
      categoryId: 'exp-food',
      amountMinor: 12000,
      currency: 'TWD',
      date: '2026-12-08',
      ts: new Date('2026-12-08T12:00:00').getTime(),
      merchant: '便當店',
      note: '午餐',
    });
    const unrelatedIncome = makeRefundEntry(203, '跨行轉入退款樣本測試 21261', 21261, '2026-12-10', acc.id, '存款入帳');
    await matchInboxRefunds([unrelatedIncome]);
    expect(unrelatedIncome.matchedRefunds).toBeUndefined();
  });

  it('FC-6：summarize() 將退款沖銷視為負支出，不計入收入／最大消費／消費日', async () => {
    const cats = new Map((await db.categories.toArray()).map((c) => [c.id, c]));
    const mk = (id: string, type: 'expense' | 'income', date: string, amountMinor: number, categoryId: string, refundOfTxId?: string) => ({
      id, type, accountId: 'acc', categoryId, amountMinor, currency: 'TWD', accountAmountMinor: amountMinor,
      baseAmountMinor: amountMinor, date, ts: Date.parse(`${date}T12:00:00Z`), note: id, tagIds: [], attachmentIds: [],
      refundOfTxId, createdAt: 0, updatedAt: 0,
    });
    const cur = [
      mk('buy', 'expense', '2026-10-19', 500_00, 'exp-food'),
      mk('refund', 'income', '2026-10-20', 600_00, 'exp-food', 'buy'), // 金額刻意比原單筆大，確認不會誤當 biggest
      mk('coffee', 'expense', '2026-10-21', 300_00, 'exp-food'),
    ];
    const prev = [
      mk('p-buy', 'expense', '2026-10-12', 600_00, 'exp-food'),
      mk('p-refund', 'income', '2026-10-13', 200_00, 'exp-food', 'p-buy'),
    ];
    const s = summarize(cur, prev, cats, { start: '2026-10-19', end: '2026-10-25' }, { start: '2026-10-12', end: '2026-10-18' }, '2026-10-28', (v) => `$${v / 100}`, '週');
    expect(s.expense).toBe(200_00);
    expect(s.income).toBe(0);
    expect(s.prevExpense).toBe(400_00);
    expect(s.prevIncome).toBe(0);
    expect(Math.round(s.changePct!)).toBe(-50);
    expect(s.biggest?.id).toBe('buy');
    expect(s.noSpendDays).toBe(5); // 僅 10/19、10/21 為消費日，10/20 純退款不算消費日
    expect(s.categories.find((c) => c.id === 'exp-food')).toMatchObject({ amount: 200_00, prev: 400_00, delta: -200_00 });
  });
});
