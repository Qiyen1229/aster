import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/db/schema';
import { buildDefaultCategories } from '@/db/seed/categories';
import { addAccount } from '@/db/repo/accounts';
import { addTransaction, deleteTransactions } from '@/db/repo/ledger';
import { processRecurring, saveRecurring } from '@/db/repo/plan';
import { DEFAULT_SETTINGS } from '@/db/repo/settings';
import { findAmounts } from '@/domain/nlp-amount';
import { parseEntries } from '@/domain/nlp';
import { evaluateContextRules } from '@/domain/contextRules';
import { todayKey } from '@/domain/period';
import { isVoided } from '@/services/einvoice';
import {
  bookInboxEntries,
  clearInboxBookingReceipt,
  draftsFromItem,
  invalidateInboxReadOnly,
  mergeDuplicate,
  offsetInboxEntryAsRefund,
  settleInboxEntryWithDebt,
  type InboxEntry,
  type InboxRaw,
} from '@/services/inbox';
import { computeRuleConfidence, recordFeedback, recordRuleExposure } from '@/services/decisionLog';
import { bookDrafts, parseContext } from '@/services/quickentry';
import { learnImplicitMapping, saveRule, suggestCategory } from '@/services/autocat';
import { applyRemoteChanges } from '@/services/sync';
import { useSettings } from '@/stores/settings';

const mock = vi.hoisted(() => ({
  ackReturnIds: null as number[] | null,
  ackBatches: [] as number[][],
}));

vi.mock('@/services/api', async (orig) => ({
  ...await orig<typeof import('@/services/api')>(),
  api: vi.fn(async (path: string, opts?: { body?: { ids?: number[] } }) => {
    if (path === '/inbox/items/booking') return { message: '已登記' };
    if (path === '/inbox/items/ack') {
      const ids = opts?.body?.ids ?? [];
      mock.ackBatches.push(ids);
      return { ids: mock.ackReturnIds ?? ids };
    }
    return [];
  }),
}));

vi.mock('@/stores/auth', () => ({
  AUTH_ENABLED: true,
  useAuth: { getState: () => ({ status: 'authenticated' }) },
}));

function makeRaw(id: number, overrides: Partial<InboxRaw>): InboxRaw {
  return {
    id,
    source: 'notify',
    text: '',
    amount: '',
    merchant: '',
    card: '',
    occurred: '2026-12-03',
    created_at: '2026-12-03T12:00:00Z',
    ...overrides,
  };
}

describe('P0 / P1 / P2 全站缺陷迴歸測試', () => {
  let accId = '';
  let esunId = '';

  beforeEach(async () => {
    await db.delete();
    await db.open();
    invalidateInboxReadOnly();
    mock.ackReturnIds = null;
    mock.ackBatches = [];
    await db.categories.bulkPut(buildDefaultCategories());
    const acc = await addAccount({
      name: '中信卡',
      type: 'credit',
      currency: 'TWD',
      initialBalanceMinor: 0,
      icon: '💳',
      color: '#000',
      includeInNetWorth: true,
      isLiability: true,
    });
    const esun = await addAccount({
      name: '玉山',
      type: 'bank',
      currency: 'TWD',
      initialBalanceMinor: 0,
      icon: '🏦',
      color: '#0a8',
      includeInNetWorth: true,
      isLiability: false,
    });
    accId = acc.id;
    esunId = esun.id;
    useSettings.setState({
      inbox: {
        ...DEFAULT_SETTINGS.inbox,
        autoBook: false,
        defaultAccountId: accId,
      },
    });
  });

  it('P0-1: 金額含 618／711 子字串不被破壞，促銷檔期詞仍正確保護', () => {
    expect(findAmounts('晚餐1618元')[0]?.value).toBe(1618);
    expect(findAmounts('加油2618元')[0]?.value).toBe(2618);
    expect(findAmounts('晚餐618元')[0]?.value).toBe(618);
    expect(findAmounts('消費1711元')[0]?.value).toBe(1711);
    expect(findAmounts('618購物節刷卡100元').map((a) => a.value)).toEqual([100]);
    expect(findAmounts('7-11消費85元').map((a) => a.value)).toEqual([85]);
  });

  it('P0-2: 不帶「元」的分期格式可正確解析本金與期數', async () => {
    const ctx = await parseContext('2026-12-03');
    const d1 = parseEntries('手機12000分12期', ctx);
    expect(d1).toHaveLength(1);
    expect(d1[0].amount).toBe(12000);
    expect(d1[0].installmentPeriods).toBe(12);

    const d2 = parseEntries('iPhone 36000 分12期', ctx);
    expect(d2).toHaveLength(1);
    expect(d2[0].amount).toBe(36000);
    expect(d2[0].installmentPeriods).toBe(12);
  });

  it('P0-3: 附金額欄位的退款處理中／退款已取消不可記成收入', async () => {
    const ctx = await parseContext('2026-12-03');
    const pendingDrafts = await draftsFromItem(
      makeRaw(10, { source: 'applepay', amount: '500', text: '退款處理中', merchant: 'Apple' }),
      ctx,
      accId,
    );
    expect(pendingDrafts).toEqual([]);

    const cancelledDrafts = await draftsFromItem(
      makeRaw(11, { source: 'applepay', amount: '500', text: '退款已取消', merchant: 'Apple' }),
      ctx,
      accId,
    );
    expect(cancelledDrafts).toEqual([]);
  });

  it('P0-4: 「轉出5000到玉山」正確解析為轉帳至玉山', async () => {
    const ctx = await parseContext('2026-12-03');
    const drafts = parseEntries('轉出5000到玉山', ctx);
    expect(drafts).toHaveLength(1);
    expect(drafts[0].kind).toBe('transfer');
    expect(drafts[0].amount).toBe(5000);
    expect(drafts[0].toAccountId).toBe(esunId);
  });

  it('P0-5 & P1-delivery-5: 復原清除收據後可重記，且 ack 回傳空陣列時不標記已清除', async () => {
    const item = makeRaw(20, { text: '全家 消費 85 元', merchant: '全家' });
    const entry: InboxEntry = {
      item,
      drafts: [{
        kind: 'expense',
        amount: 85,
        currency: 'TWD',
        date: '2026-12-03',
        dateGiven: true,
        accountId: accId,
        accountSource: 'default',
        categoryId: 'exp-food',
        categorySource: 'text',
        note: '全家',
        raw: item.text,
        tagIds: [],
      }],
    };

    // 伺服器回傳空清單（另一台裝置或暫時未 ack）→ clearedItemIds 應為空
    mock.ackReturnIds = [];
    const r1 = await bookInboxEntries([entry]);
    expect(r1.txIds).toHaveLength(1);
    expect(r1.clearedItemIds).toEqual([]);
    expect(await db.meta.get('acked:inbox-20')).toBeUndefined();

    // 使用者按復原：軟刪交易並清除本機收據後，可再次正常重記
    await deleteTransactions(r1.txIds);
    await clearInboxBookingReceipt([20]);
    mock.ackReturnIds = [20];
    const r2 = await bookInboxEntries([entry]);
    expect(r2.txIds).toHaveLength(1);
    expect(r2.clearedItemIds).toEqual([20]);
  });

  it('P0-6: 「一般交易＋分期」部分寫入後重試仍會補建分期計畫', async () => {
    // 模擬首筆交易 inbox-30-0 已寫入，但分期尚未建立
    await addTransaction({
      id: 'inbox-30-0',
      type: 'expense',
      accountId: accId,
      categoryId: 'exp-food',
      amountMinor: 10000,
      currency: 'TWD',
      date: '2026-12-03',
      ts: Date.now(),
      note: '頭期附件',
    });

    const res = await bookDrafts([
      {
        kind: 'expense',
        amount: 100,
        currency: 'TWD',
        date: '2026-12-03',
        dateGiven: true,
        accountId: accId,
        accountSource: 'default',
        categoryId: 'exp-food',
        categorySource: 'default',
        note: '頭期附件',
        raw: '',
        tagIds: [],
      },
      {
        kind: 'expense',
        amount: 12000,
        currency: 'TWD',
        date: '2026-12-03',
        dateGiven: true,
        accountId: accId,
        accountSource: 'default',
        categoryId: 'exp-other_exp',
        categorySource: 'default',
        note: '手機分期',
        raw: '',
        tagIds: [],
        installmentPeriods: 12,
      },
    ], { sourceId: 'inbox-30' });

    expect(res.txIds.length).toBeGreaterThanOrEqual(1);
    const inst = await db.installments.get('inbox-30-1');
    expect(inst).toBeDefined();
    expect(inst?.periods).toBe(12);
  });

  it('P0-7: 未來單次排程改期到今天會正確將 nextDue 設為今天並入帳', async () => {
    const today = todayKey();
    const future = '2099-12-31';
    const id = await saveRecurring({
      kind: 'normal',
      name: '單次測試',
      template: { type: 'expense', accountId: accId, categoryId: 'exp-food', amountMinor: 50000, currency: 'TWD', note: '單次測試' },
      rule: { freq: 'month', interval: 1, count: 1 },
      startDate: future,
      mode: 'auto',
      remindDaysBefore: 0,
      active: 1,
    });

    await saveRecurring({
      kind: 'normal',
      name: '單次測試',
      template: { type: 'expense', accountId: accId, categoryId: 'exp-food', amountMinor: 50000, currency: 'TWD', note: '單次測試' },
      rule: { freq: 'month', interval: 1, count: 1 },
      startDate: today,
      mode: 'auto',
      remindDaysBefore: 0,
      active: 1,
    }, id);

    const updated = await db.recurring_rules.get(id);
    expect(updated?.nextDue).toBe(today);

    const processed = await processRecurring(today);
    expect(processed.created).toBe(1);
  });

  it('P0-8: 折讓發票視為無效發票不匯入', () => {
    expect(isVoided({ number: 'AB12345678', date: '2026-12-03', amount: 100, sellerId: '', sellerName: '全聯', status: '折讓', items: [] })).toBe(true);
    expect(isVoided({ number: 'AB12345678', date: '2026-12-03', amount: 100, sellerId: '', sellerName: '全聯', status: '開立', items: [] })).toBe(false);
  });

  it('P1-1: merchantAlias 正規化對齊，含前綴或門市後綴的別名可命中正規化商家', () => {
    const evalRes = evaluateContextRules(
      {
        rawText: '星巴克 消費 150',
        merchantAlias: '星巴克',
        kind: 'expense',
      },
      [{
        id: 'r-alias',
        status: 'active',
        merchantAlias: 'ECPAY*星巴克(信義門市)',
        rawKeyword: '星巴克',
        categoryId: 'exp-food',
        kind: 'expense',
      }],
    );
    expect(evalRes.primary?.rule.id).toBe('r-alias');
  });

  it('P1-2: 遠端同步套用 rules 變更後立即清快取，不再沿用舊規則', async () => {
    const rule = await saveRule({
      keyword: '星巴克',
      match: 'contains',
      kind: 'expense',
      categoryId: 'exp-food',
      enabled: true,
      priority: 50,
      status: 'active',
    });
    expect((await suggestCategory('星巴克', 'expense'))?.categoryId).toBe('exp-food');

    await applyRemoteChanges([{
      table: 'rules',
      key: JSON.stringify(rule.id),
      updated_at: Date.now() + 1000,
      deleted: false,
      payload: { ...rule, enabled: false, status: 'paused', updatedAt: Date.now() + 1000 },
    }]);

    const after = await suggestCategory('星巴克', 'expense');
    expect(after?.source).not.toBe('rule');
    expect(after?.categoryId).not.toBe('exp-food');
  });

  it('P1-3, P1-4, P1-5: 統計不推 updatedAt、分類回饋不罰帳戶規則、自動入帳計入正面訊號', async () => {
    const baseUpdatedAt = 1700000000000;
    const accRule = await saveRule({
      id: 'rule-acc-only',
      keyword: '',
      match: 'contains',
      card: '中信',
      kind: 'expense',
      categoryId: '',
      accountId: accId,
      enabled: true,
      priority: 50,
      status: 'active',
    });
    await db.rules.update(accRule.id, { updatedAt: baseUpdatedAt });

    await recordRuleExposure(accRule.id, { shown: true, autoBooked: true, ts: baseUpdatedAt + 99999 });
    const afterExp = await db.rules.get(accRule.id);
    expect(afterExp?.updatedAt).toBe(baseUpdatedAt);

    // 帳戶規則不應被 edit_field category 罰分
    await recordFeedback({
      ruleId: accRule.id,
      signalType: 'edit_field',
      field: 'category',
      beforeValue: 'exp-other_exp',
      afterValue: 'exp-food',
    });
    const afterFb = await db.rules.get(accRule.id);
    expect(afterFb?.stats?.editedCategory ?? 0).toBe(0);

    // 大量 autoBooked 無修正應得 high confidence
    const conf = computeRuleConfidence({
      stats: {
        shown: 50,
        autoBooked: 50,
        cleanAccepted: 0,
        editedCategory: 0,
        editedAccount: 0,
        editedAmount: 0,
        rejected: 0,
      },
    });
    expect(conf.level).toBe('high');
    expect(conf.score).toBeGreaterThan(0.9);
  });

  it('P1-6: learnImplicitMapping 原子寫入不遺失欄位', async () => {
    const ok = await learnImplicitMapping({
      rawKeyword: '路易莎',
      note: '路易莎咖啡',
      categoryId: 'exp-food',
      kind: 'expense',
      accountId: accId,
    });
    expect(ok).toBe(true);
    const rules = await db.rules.toArray();
    expect(rules.some((r) => r.keyword === '路易莎' && r.categoryId === 'exp-food')).toBe(true);
  });

  it('P2-coverage: mergeDuplicate、settleInboxEntryWithDebt、offsetInboxEntryAsRefund 基本流程正常', async () => {
    // mergeDuplicate
    const dupTx = await addTransaction({
      type: 'expense',
      accountId: accId,
      categoryId: 'exp-food',
      amountMinor: 12000,
      currency: 'TWD',
      date: '2026-12-03',
      ts: Date.now(),
      merchant: '全聯',
      note: '全聯',
    });
    const dupEntry: InboxEntry = {
      item: makeRaw(60, { text: '全聯 120', merchant: '全聯' }),
      drafts: [],
      dup: { level: 'strong', from: 'ledger', txId: dupTx.id, label: '全聯 $120' },
    };
    expect(await mergeDuplicate(dupEntry)).toBe(true);

    // settleInboxEntryWithDebt
    const personId = 'p-1';
    await db.people.put({ id: personId, name: '小明', createdAt: Date.now(), updatedAt: Date.now() });
    const debtId = 'd-1';
    await db.debts.put({
      id: debtId,
      personId,
      direction: 'they_owe_me',
      amountMinor: 30000,
      currency: 'TWD',
      date: '2026-12-01',
      note: '代墊',
      settled: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    await settleInboxEntryWithDebt(
      {
        item: makeRaw(61, { text: '轉入 300', merchant: '小明' }),
        drafts: [{
          kind: 'income',
          amount: 300,
          currency: 'TWD',
          date: '2026-12-03',
          dateGiven: true,
          accountId: esunId,
          accountSource: 'rule',
          categoryId: 'inc-other_inc',
          categorySource: 'default',
          note: '小明',
          raw: '轉入 300',
          tagIds: [],
        }],
      },
      debtId,
      { accountId: esunId },
    );
    expect((await db.debts.get(debtId))?.settled).toBe(1);

    // offsetInboxEntryAsRefund
    const res = await offsetInboxEntryAsRefund(
      {
        item: makeRaw(62, { text: '全聯退款 120', merchant: '全聯' }),
        drafts: [{
          kind: 'income',
          amount: 120,
          currency: 'TWD',
          date: '2026-12-03',
          dateGiven: true,
          accountId: accId,
          accountSource: 'rule',
          categoryId: 'inc-refund',
          categorySource: 'rule',
          note: '全聯退款',
          raw: '全聯退款 120',
          tagIds: [],
        }],
      },
      dupTx.id,
    );
    expect((await db.transactions.get(res.txId))?.refundOfTxId).toBe(dupTx.id);
  });
});
