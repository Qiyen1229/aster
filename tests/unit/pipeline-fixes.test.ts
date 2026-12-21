import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/db/schema';
import { addAccount } from '@/db/repo/accounts';
import { addTransaction, addTransfer } from '@/db/repo/ledger';
import { addTrade, deleteTrade } from '@/db/repo/invest';
import { DEFAULT_SETTINGS } from '@/db/repo/settings';
import { buildDefaultCategories } from '@/db/seed/categories';
import { applyPlan, previewPlan, undoOp } from '@/services/agent';
import { draftsFromItem, type InboxRaw } from '@/services/inbox';
import { resolvePlan, type AgentData } from '@/domain/agent/plan';
import { addDays, todayKey } from '@/domain/period';
import { useSettings } from '@/stores/settings';

const today = todayKey();
const step = (tool: string, args: Record<string, unknown>) => ({ tool, args });

let twdBank = '';
let jpyBank = '';
let jpyWallet = '';

beforeEach(async () => {
  await db.delete();
  await db.open();
  await db.categories.bulkAdd(buildDefaultCategories());
  useSettings.setState({ ...DEFAULT_SETTINGS, baseCurrency: 'TWD' } as never);
  twdBank = (await addAccount({ name: '台新', type: 'bank', currency: 'TWD', initialBalanceMinor: 1_000_000, icon: 'bank', color: '#007AFF', includeInNetWorth: true, isLiability: false })).id;
  jpyBank = (await addAccount({ name: '日圓銀行', type: 'bank', currency: 'JPY', initialBalanceMinor: 100_000, icon: 'bank', color: '#34C759', includeInNetWorth: true, isLiability: false })).id;
  jpyWallet = (await addAccount({ name: '日圓現金', type: 'cash', currency: 'JPY', initialBalanceMinor: 50_000, icon: 'wallet', color: '#FF9500', includeInNetWorth: true, isLiability: false })).id;
  useSettings.setState({ lastAccountId: twdBank } as never);
});

describe('IA-5：add_dividend 排除已軟刪除的股票交易', () => {
  it('loadAgentData 與 resolvePlan 皆忽略 deletedAt 交易', async () => {
    await db.stocks.put({ id: 'stk1', symbol: '0050', name: '元大台灣50', market: 'TWSE', currency: 'TWD', assetType: 'etf', lotSize: 1000, createdAt: 1, updatedAt: 1 });
    const kept = await addTrade({ stockId: 'stk1', accountId: twdBank, type: 'buy', sharesDec: '1000', priceDec: '100', date: addDays(today, -30), ts: 1, feeMinor: 0, taxMinor: 0, fxRateDec: '1', isDCA: false, syncToLedger: false, note: '' });
    const removed = await addTrade({ stockId: 'stk1', accountId: twdBank, type: 'buy', sharesDec: '2000', priceDec: '100', date: addDays(today, -20), ts: 2, feeMinor: 0, taxMinor: 0, fxRateDec: '1', isDCA: false, syncToLedger: false, note: '' });
    await deleteTrade(removed.id);

    const steps = await previewPlan([step('add_dividend', { symbol: '0050', per_share: 2, account: '台新', ex_date: addDays(today, -10), pay_date: addDays(today, -5) })]);
    expect(steps[0].preview.blocked).toBeUndefined();
    expect(steps[0].op).toMatchObject({ kind: 'dividend', input: { sharesHeldDec: '1000', grossMinor: 200_000 } });

    // 直接呼叫 resolvePlan（繞過 loadAgentData）也須過濾 deletedAt
    const deletedRow = (await db.stock_trades.get(removed.id))!;
    const directData: AgentData = {
      today,
      baseCurrency: 'TWD',
      monthStartDay: 1,
      categories: await db.categories.toArray(),
      accounts: await db.accounts.toArray(),
      budgets: [],
      recurring: [],
      txs: [],
      stocks: [{ id: 'stk1', symbol: '0050', name: '元大台灣50', market: 'TWSE', currency: 'TWD', assetType: 'etf', lotSize: 1000 }],
      trades: [kept, deletedRow],
    };
    const direct = resolvePlan([step('add_dividend', { symbol: '0050', per_share: 2, account: '台新', ex_date: addDays(today, -10), pay_date: addDays(today, -5) })], directData);
    expect(direct[0].op).toMatchObject({ kind: 'dividend', input: { sharesHeldDec: '1000', grossMinor: 200_000 } });
  });
});

describe('IA-6：收件匣退款與刷卡／消費字眼同時出現時的收支方向判定', () => {
  const makeItem = (id: number, text: string, source: InboxRaw['source'] = 'notify'): InboxRaw => ({
    id, source, text, amount: '', merchant: '', card: '', occurred: today, created_at: new Date().toISOString(),
  });

  async function inboxCtx() {
    return {
      today,
      accounts: await db.accounts.toArray(),
      categories: await db.categories.toArray(),
    };
  }

  it('已完成的退款／退貨／退刷即使包含「刷卡」「消費」「付款」仍判為 income', async () => {
    const ctx = await inboxCtx();
    for (const [i, text] of [
      [1, '信用卡刷卡退貨 NT$500'],
      [2, '刷卡消費退款 NT$300'],
      [3, '【中信】刷卡退刷 NT$1,200'],
      [4, '付款退費成功 NT$450'],
    ] as const) {
      const drafts = await draftsFromItem(makeItem(i, text), ctx, twdBank, { deferAi: true });
      expect(drafts, text).toHaveLength(1);
      expect(drafts[0].kind, text).toBe('income');
    }
  });

  it('消費通知附帶退貨須知／如需退款等免責文字仍判為 expense；未完成或取消退款回傳空陣列', async () => {
    const ctx = await inboxCtx();
    const exp1 = await draftsFromItem(makeItem(10, '【玉山銀行】信用卡消費 NT$500，如需退款請洽客服'), ctx, twdBank, { deferAi: true });
    expect(exp1[0].kind).toBe('expense');
    const exp2 = await draftsFromItem(makeItem(11, '已收到您的付款 NT$140，於 巧之味手工水餃 消費（點數回饋將於次月入帳，詳見退款須知）'), ctx, twdBank, { deferAi: true });
    expect(exp2[0].kind).toBe('expense');

    const pending = await draftsFromItem(makeItem(12, '信用卡刷卡退貨 NT$500 處理中'), ctx, twdBank, { deferAi: true });
    expect(pending).toEqual([]);
    const cancelled = await draftsFromItem(makeItem(13, '信用卡退款取消 NT$500'), ctx, twdBank, { deferAi: true });
    expect(cancelled).toEqual([]);
  });
});

describe('IA-7：edit_transaction 多筆混合收入／支出修改分類時阻擋', () => {
  it('混有收入與支出時擋下分類修改；同類型多筆仍正常允許', async () => {
    await addTransaction({ type: 'expense', accountId: twdBank, categoryId: 'exp-food', amountMinor: 10_000, currency: 'TWD', date: today, ts: 1, note: '專案款項 A' });
    await addTransaction({ type: 'income', accountId: twdBank, categoryId: 'inc-other_inc', amountMinor: 20_000, currency: 'TWD', date: today, ts: 2, note: '專案款項 B' });
    await addTransaction({ type: 'expense', accountId: twdBank, categoryId: 'exp-food', amountMinor: 5_000, currency: 'TWD', date: today, ts: 3, note: '咖啡 C' });
    await addTransaction({ type: 'expense', accountId: twdBank, categoryId: 'exp-food', amountMinor: 6_000, currency: 'TWD', date: today, ts: 4, note: '咖啡 D' });

    const mixed = await previewPlan([step('edit_transaction', { match: { keywords: ['專案款項'] }, set: { category: '飲料' } })]);
    expect(mixed[0].preview.blocked).toContain('同時包含收入與支出');

    const sameKind = await previewPlan([step('edit_transaction', { match: { keywords: ['咖啡'] }, set: { category: '飲料' } })]);
    expect(sameKind[0].preview.blocked).toBeUndefined();
    expect(sameKind[0].preview.affectedTx).toBe(2);
  });
});

describe('IA-13：undoOp 完整還原 excludeFromStats', () => {
  it('原本未排除統計的帳目改為 exclude_stats: true 後，還原會設回 false', async () => {
    const tx = await addTransaction({ type: 'expense', accountId: twdBank, categoryId: 'exp-food', amountMinor: 15_000, currency: 'TWD', date: today, ts: 1, note: '午餐測試', excludeFromStats: false });
    const steps = await previewPlan([step('edit_transaction', { match: { keywords: ['午餐測試'] }, set: { exclude_stats: true } })]);
    const log = await applyPlan(steps, '改不計統計');
    expect((await db.transactions.get(tx.id))!.excludeFromStats).toBe(true);

    const undone = await undoOp(log.id);
    expect(undone.skipped).toBe(0);
    expect((await db.transactions.get(tx.id))!.excludeFromStats).toBe(false);
  });
});

describe('IA-14：plan.ts 使用實體自身幣別而非 baseCurrency', () => {
  it('edit_transaction 餘額變動顯示帳目幣別（JPY）', async () => {
    await db.exchange_rates.put({ base: 'JPY', quote: 'TWD', rateDec: '0.21', source: 'manual', updatedAt: Date.now() });
    await addTransaction({ type: 'expense', accountId: jpyBank, categoryId: 'exp-food', amountMinor: 1000, currency: 'JPY', date: today, ts: 1, note: '拉麵' });
    const steps = await previewPlan([step('edit_transaction', { match: { keywords: ['拉麵'] }, set: { amount: 1500 } })]);
    expect(steps[0].preview.blocked).toBeUndefined();
    expect(steps[0].preview.lines.join('\n')).toContain('¥500');
  });

  it('delete_transfer 依轉出帳戶幣別比對金額並格式化（JPY exp=0）', async () => {
    await addTransfer({ fromAccountId: jpyBank, toAccountId: jpyWallet, fromAmountMinor: 5000, toAmountMinor: 5000, feeMinor: 0, date: today, ts: 1, note: '領日圓' });
    const steps = await previewPlan([step('delete_transfer', { match: { from_account: '日圓銀行', to_account: '日圓現金', amount: 5000 } })]);
    expect(steps[0].preview.blocked).toBeUndefined();
    expect(steps[0].preview.title).toContain('¥5,000');
    expect(steps[0].preview.lines.join('\n')).toContain('¥5,000');
  });

  it('edit_goal 依目標幣別換算 targetMinor 並顯示（JPY exp=0）', async () => {
    await db.goals.add({ id: 'g-jpy', start: today, name: '東京旅費', icon: '🎯', color: '', targetMinor: 100_000, currency: 'JPY', linkedAccountIds: [], manualSavedMinor: 0, status: 'active', createdAt: 1, updatedAt: 1 });
    const steps = await previewPlan([step('edit_goal', { goal: '東京旅費', set: { target_amount: 200_000 } })]);
    expect(steps[0].preview.blocked).toBeUndefined();
    expect(steps[0].op).toMatchObject({ kind: 'goal_edit', goalId: 'g-jpy', set: { targetMinor: 200_000 } });
    expect(steps[0].preview.lines.join('\n')).toContain('¥100,000 → ¥200,000');
  });
});

describe('FC-10 (agent)：add_dividend 二代健保補充保費四捨五入與 1,000 萬上限', () => {
  it('未達 2 萬免扣、>= 2 萬四捨五入、超過 1,000 萬封頂', async () => {
    await db.stocks.put({ id: 'stk2', symbol: '2330', name: '台積電', market: 'TWSE', currency: 'TWD', assetType: 'stock', lotSize: 1000, createdAt: 1, updatedAt: 1 });
    await addTrade({ stockId: 'stk2', accountId: twdBank, type: 'buy', sharesDec: '1000', priceDec: '500', date: addDays(today, -30), ts: 1, feeMinor: 0, taxMinor: 0, fxRateDec: '1', isDCA: false, syncToLedger: false, note: '' });

    // 19,999 元 -> 0
    const below = await previewPlan([step('add_dividend', { symbol: '2330', per_share: 19.999, account: '台新', ex_date: addDays(today, -10), pay_date: addDays(today, -5) })]);
    expect(below[0].op).toMatchObject({ kind: 'dividend', input: { grossMinor: 1_999_900, nhiSupplementMinor: 0 } });

    // 20,030 元 × 2.11% = 422.633 -> 四捨五入 423 元（42,300 minor，而非舊 floor 的 42,200）
    const halfUp = await previewPlan([step('add_dividend', { symbol: '2330', per_share: 20.03, account: '台新', ex_date: addDays(today, -10), pay_date: addDays(today, -5) })]);
    expect(halfUp[0].op).toMatchObject({ kind: 'dividend', input: { grossMinor: 2_003_000, nhiSupplementMinor: 42_300 } });

    // 15,000,000 元 -> 上限 10,000,000 × 2.11% = 211,000 元（21,100,000 minor）
    const capped = await previewPlan([step('add_dividend', { symbol: '2330', per_share: 15000, account: '台新', ex_date: addDays(today, -10), pay_date: addDays(today, -5) })]);
    expect(capped[0].op).toMatchObject({ kind: 'dividend', input: { grossMinor: 1_500_000_000, nhiSupplementMinor: 21_100_000 } });
  });
});
