import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/db/schema';
import { buildDefaultCategories } from '@/db/seed/categories';
import { addAccount } from '@/db/repo/accounts';
import { addTransaction } from '@/db/repo/ledger';
import { DEFAULT_SETTINGS } from '@/db/repo/settings';
import { isFutureScheduledIncome, isNonCompletedRefund, parseSourceTemplate } from '@/domain/sourceTemplates';
import {
  draftsFromItem,
  enrichAmbiguousInboxWithAi,
  invalidateInboxReadOnly,
  judgeNotice,
  loadInbox,
  matchInboxRefunds,
  offsetInboxEntryAsRefund,
  processInboxOnStartup,
  type InboxEntry,
  type InboxRaw,
} from '@/services/inbox';
import { parseContext } from '@/services/quickentry';
import { useSettings } from '@/stores/settings';

const mock = vi.hoisted(() => ({
  items: [] as InboxRaw[],
  ackBatches: [] as number[][],
  aiEnabled: false,
  aiCalls: 0,
  aiDraftsByText: [] as Array<{
    match?: string;
    drafts: Array<{
      kind: 'expense' | 'income' | 'transfer';
      amount: number;
      currency?: string;
      date: string;
      dateGiven: boolean;
      note: string;
      raw: string;
      categoryId?: string;
      accountId?: string;
    }>;
  }>,
}));

vi.mock('@/services/api', async (orig) => ({
  ...await orig<typeof import('@/services/api')>(),
  api: vi.fn(async (path: string, opts?: { body?: { ids?: number[] } }) => {
    if (path === '/inbox/items') return structuredClone(mock.items);
    if (path === '/inbox/items/booking') return { message: '已登記' };
    if (path === '/inbox/items/ack') {
      const ids = opts?.body?.ids ?? [];
      mock.ackBatches.push(ids);
      mock.items = mock.items.filter((i) => !ids.includes(i.id));
      return { ids };
    }
    return [];
  }),
}));

vi.mock('@/services/ai', () => ({
  aiEnabledLocally: () => mock.aiEnabled,
  aiParseText: vi.fn(async (text: string) => {
    mock.aiCalls++;
    for (const rule of mock.aiDraftsByText) {
      if (!rule.match || text.includes(rule.match)) {
        return { drafts: structuredClone(rule.drafts) };
      }
    }
    return { drafts: [] };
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

function makeRefundEntry(
  id: number,
  text: string,
  amount: number,
  date: string,
  accountId: string,
  merchant = '',
  currency = 'TWD',
): InboxEntry {
  const item = makeRaw(id, {
    text,
    amount: String(amount),
    merchant,
    card: '玉山',
    occurred: date,
    created_at: `${date}T12:00:00Z`,
  });
  return {
    item,
    drafts: [{
      kind: 'income',
      amount,
      currency,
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

describe('全站規則邏輯修復 — 階段一：錢記錯方向', () => {
  let accId = '';

  beforeEach(async () => {
    await db.delete();
    await db.open();
    invalidateInboxReadOnly();
    mock.items = [];
    mock.ackBatches = [];
    mock.aiEnabled = false;
    mock.aiCalls = 0;
    mock.aiDraftsByText = [];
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
    accId = acc.id;
    useSettings.setState({
      inbox: {
        ...DEFAULT_SETTINGS.inbox,
        autoBook: false,
        defaultAccountId: accId,
      },
    });
  });

  it('1. 退款「處理中」語序漏洞：退款在前時間在後應判 pending，不產生收入草稿', async () => {
    const text = '您的退款將於 3 個工作天後入帳 NT$1,200';
    const parsed = parseSourceTemplate(text, { hintSource: 'ctbc' });
    expect(parsed.refundStatus).toBe('pending');
    expect(parsed.kind).toBeUndefined();
    expect(isNonCompletedRefund(text)).toBe(true);

    const ctx = await parseContext('2026-12-03');
    const drafts = await draftsFromItem(makeRaw(1, { text, card: '中國信託' }), ctx, accId);
    expect(drafts).toEqual([]);
  });

  it('2. 薪資／股利／利息「將於…入帳」通知應判收入且掛 review，絕不自動入帳', async () => {
    const samples = [
      '您的薪資將於 12/6 入帳，金額 50,000 元',
      '您的股利將於 12/6 入帳，金額 5,000 元',
      '活存利息將於 12/21 入帳，金額 320 元',
    ];
    for (const text of samples) {
      const parsed = parseSourceTemplate(text, { hintSource: 'ctbc' });
      expect(parsed.kind).toBe('income');
      expect(isFutureScheduledIncome(text)).toBe(true);
    }

    mock.items = samples.map((text, idx) => makeRaw(10 + idx, { text, card: '中國信託' }));
    useSettings.setState({
      inbox: {
        ...DEFAULT_SETTINGS.inbox,
        autoBook: true,
        defaultAccountId: accId,
      },
    });

    const entries = await loadInbox();
    expect(entries).toHaveLength(3);
    for (const e of entries) {
      expect(e.drafts[0]?.kind).toBe('income');
      expect(e.review).toContain('尚未實際入帳');
    }

    const res = await processInboxOnStartup();
    expect(res).toMatchObject({ booked: 0, pending: 3 });
    expect(await db.transactions.count()).toBe(0);
  });

  it('3. AI 救援不無條件覆蓋實付金額／未驗證金額不自動入帳，且單次最多 5 筆', async () => {
    mock.aiEnabled = true;
    useSettings.setState({ inbox: { ...useSettings.getState().inbox, aiAutoParse: true } });
    const promoText = '消費 1,200 元，紅利折抵 200 點，實付 1,000 元';
    mock.aiDraftsByText = [
      {
        match: '實付 1,000',
        drafts: [{
          kind: 'expense',
          amount: 1200,
          currency: 'TWD',
          date: '2026-12-03',
          dateGiven: true,
          note: '百貨',
          raw: promoText,
        }],
      },
      {
        match: '點數折抵 50',
        drafts: [{
          kind: 'expense',
          amount: 999,
          currency: 'TWD',
          date: '2026-12-03',
          dateGiven: true,
          note: '全家',
          raw: '',
        }],
      },
    ];

    // 3a: 明確實付 1,000 元不應被 AI 誤改回總額 1,200
    const netItem = makeRaw(20, { text: promoText, merchant: '百貨', card: '國泰世華' });
    const ctx = await parseContext('2026-12-03');
    const netEntry: InboxEntry = {
      item: netItem,
      drafts: await draftsFromItem(netItem, ctx, accId),
      ambiguous: true,
    };
    expect(netEntry.drafts[0].amount).toBe(1000);
    await enrichAmbiguousInboxWithAi([netEntry]);
    expect(netEntry.drafts[0].amount).toBe(1000);

    // 3b: AI 回傳未出現在原文中的金額（999）→ 維持 ambiguous 且掛 review，不自動入帳
    mock.items = [makeRaw(21, { text: '消費 200 元，點數折抵 50 點', merchant: '全家', card: '國泰世華' })];
    useSettings.setState({
      inbox: { ...useSettings.getState().inbox, autoBook: true, defaultAccountId: accId },
    });
    const startupRes = await processInboxOnStartup();
    expect(startupRes).toMatchObject({ booked: 0, pending: 1 });
    expect(await db.transactions.count()).toBe(0);

    // 3c: 單次最多處理 5 筆（與註解一致）
    mock.aiCalls = 0;
    const batchEntries: InboxEntry[] = [];
    for (let i = 0; i < 8; i++) {
      const it = makeRaw(30 + i, { text: `消費 200 元，點數折抵 50 點 #${i}`, merchant: '全家' });
      batchEntries.push({
        item: it,
        drafts: await draftsFromItem(it, ctx, accId),
        ambiguous: true,
      });
    }
    await enrichAmbiguousInboxWithAi(batchEntries);
    expect(mock.aiCalls).toBe(5);
  });

  it('4. 白名單不繞過促銷檢查：LINE Pay 在白名單時推播「單筆消費滿 NT$1,000 享 100 點」仍須留審', () => {
    const verdict = judgeNotice(
      {
        source: 'notify',
        card: 'LINE Pay',
        merchant: 'LINE Pay',
        text: '單筆消費滿 NT$1,000 享 100 點',
      },
      true,
      ['LINE Pay'],
      [],
    );
    expect(verdict.trust).toBe('review');
  });

  it('5. offsetInboxEntryAsRefund 防護：不可超額沖銷、不可跨幣別、不可沖銷非支出紀錄', async () => {
    const origExpense = await addTransaction({
      type: 'expense',
      accountId: accId,
      categoryId: 'exp-food',
      amountMinor: 100000,
      currency: 'TWD',
      date: '2026-12-01',
      ts: Date.parse('2026-12-01T10:00:00Z'),
      merchant: '蝦皮',
      note: '蝦皮購物',
    });

    const refund1 = makeRefundEntry(40, '蝦皮退款 NT$1,000', 1000, '2026-12-02', accId, '蝦皮');
    await offsetInboxEntryAsRefund(refund1, origExpense.id);

    const refund2 = makeRefundEntry(41, '蝦皮退款 NT$1,000', 1000, '2026-12-03', accId, '蝦皮');
    await expect(offsetInboxEntryAsRefund(refund2, origExpense.id)).rejects.toThrow(/剩餘可沖銷額度/);

    const usdExpenseId = 'tx-usd-test-1';
    await db.transactions.put({
      id: usdExpenseId,
      type: 'expense',
      accountId: accId,
      categoryId: 'exp-food',
      amountMinor: 5000,
      currency: 'USD',
      accountAmountMinor: 160000,
      baseAmountMinor: 160000,
      date: '2026-12-01',
      ts: Date.parse('2026-12-01T10:00:00Z'),
      merchant: 'Amazon',
      note: 'Amazon',
      tagIds: [],
      attachmentIds: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const twdRefund = makeRefundEntry(42, 'Amazon 退款 NT$50', 50, '2026-12-03', accId, 'Amazon', 'TWD');
    await expect(offsetInboxEntryAsRefund(twdRefund, usdExpenseId)).rejects.toThrow(/幣別/);

    const incomeTx = await addTransaction({
      type: 'income',
      accountId: accId,
      categoryId: 'inc-salary',
      amountMinor: 100000,
      currency: 'TWD',
      date: '2026-12-01',
      ts: Date.parse('2026-12-01T10:00:00Z'),
      merchant: '公司',
      note: '薪資',
    });
    const badRefund = makeRefundEntry(43, '退款 NT$1,000', 1000, '2026-12-03', accId, '公司');
    await expect(offsetInboxEntryAsRefund(badRefund, incomeTx.id)).rejects.toThrow(/支出/);
  });

  it('6. 退款配對精度、超額提示與 180 天視窗回退', async () => {
    const otherAcc = await addAccount({
      name: '玉山卡',
      type: 'credit',
      currency: 'TWD',
      initialBalanceMinor: 0,
      icon: '💳',
      color: '#000',
      includeInNetWorth: true,
      isLiability: true,
    });

    // 6a: 同金額 NT$1,200 但不同店（全聯 vs 蝦皮）且不同帳戶 → 不推薦
    await addTransaction({
      type: 'expense',
      accountId: otherAcc.id,
      categoryId: 'exp-food',
      amountMinor: 120000,
      currency: 'TWD',
      date: '2026-12-01',
      ts: Date.parse('2026-12-01T10:00:00Z'),
      merchant: '全聯',
      note: '全聯採買',
    });
    const shopeeRefund = makeRefundEntry(50, '蝦皮退款 NT$1,200', 1200, '2026-12-03', accId, '蝦皮');
    await matchInboxRefunds([shopeeRefund]);
    expect(shopeeRefund.matchedRefunds).toBeUndefined();

    // 6b: 同店超額退款（原消費 NT$1,000，退款 NT$1,100）→ 仍列出並標註「超額 $100，請確認」
    await addTransaction({
      type: 'expense',
      accountId: accId,
      categoryId: 'exp-other_exp',
      amountMinor: 100000,
      currency: 'TWD',
      date: '2026-11-28',
      ts: Date.parse('2026-11-28T10:00:00Z'),
      merchant: 'momo購物網',
      note: 'momo購物網',
    });
    const overRefund = makeRefundEntry(51, 'momo購物網 退款 NT$1,100', 1100, '2026-12-03', accId, 'momo購物網');
    await matchInboxRefunds([overRefund]);
    expect(overRefund.matchedRefunds).toHaveLength(1);
    expect(overRefund.matchedRefunds![0].overAmountMinor).toBe(10000);
    expect(overRefund.review).toContain('超額 $100，請確認');

    // 6c: 60 天內無候選時，放寬至 180 天找到 90 天前的原消費
    const oldOrig = await addTransaction({
      type: 'expense',
      accountId: accId,
      categoryId: 'exp-other_exp',
      amountMinor: 250000,
      currency: 'TWD',
      date: '2026-09-01',
      ts: Date.parse('2026-09-01T10:00:00Z'),
      merchant: '博客來',
      note: '博客來購書',
    });
    const lateRefund = makeRefundEntry(52, '博客來 退款 NT$2,500', 2500, '2026-12-03', accId, '博客來');
    await matchInboxRefunds([lateRefund]);
    expect(lateRefund.matchedRefunds).toHaveLength(1);
    expect(lateRefund.matchedRefunds![0].txId).toBe(oldOrig.id);
    expect(lateRefund.matchedRefunds![0].matchKind).toBe('exact');
  });
});
