// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/db/schema';
import { listHealthAutoFixLog, runBackgroundHealthMaintenance, runHealthCheck } from '@/services/health';
import { listOpLog, recordOp } from '@/services/opLog';
import { aiCategorizeNotesWithStatus, aiSimplifyTitlesWithStatus, isAiCircuitOpen, resetAiCircuitForTest } from '@/services/ai';
import { enqueueAiBackfill, listAiBackfillQueue, runAiBackfill } from '@/services/aiBackfill';
import { useAuth } from '@/stores/auth';
import { useSettings } from '@/stores/settings';

const apiMock = vi.fn();

vi.mock('@/services/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/api')>();
  return {
    ...actual,
    api: (...args: unknown[]) => apiMock(...args),
  };
});

describe('background guardians (health auto-fix, opLog, AI circuit & backfill)', () => {
  beforeEach(async () => {
    await db.delete();
    await db.open();
    apiMock.mockReset();
    resetAiCircuitForTest();
    useAuth.setState({ user: { id: 1, username: 'tester', email: 't@example.com', role: 'user' } } as never);
    useSettings.setState((s) => ({
      ...s,
      ai: { ...s.ai, enabled: true },
    }));
  });

  it('runBackgroundHealthMaintenance 只自動修復低風險項目，保留需確認項目並寫入修復與操作歷史', async () => {
    const now = Date.now();
    await db.accounts.put({
      id: 'acc-1',
      name: '錢包',
      type: 'cash',
      icon: '💵',
      color: '#111111',
      currency: 'TWD',
      initialBalanceMinor: 10000,
      balanceMinor: 99999, // 刻意讓餘額快取不一致
      includeInNetWorth: true,
      isLiability: false,
      archived: 0,
      sort: 0,
      createdAt: now,
      updatedAt: now,
    });
    // 孤兒附件（無對應帳目，且超過 24 小時緩衝期）
    await db.attachments.put({
      id: 'att-orphan',
      transactionId: 'tx-nonexistent',
      blob: new Blob(['a']),
      thumb: new Blob(['b']),
      mime: 'image/png',
      width: 1,
      height: 1,
      createdAt: now - 25 * 3_600_000,
    });
    // 剛建立（24 小時緩衝期內）的孤兒附件：不應被當作孤兒刪除
    await db.attachments.put({
      id: 'att-fresh',
      transactionId: '',
      blob: new Blob(['fresh']),
      thumb: new Blob(['t']),
      mime: 'image/jpeg',
      width: 1,
      height: 1,
      createdAt: now,
    });
    // 需人工確認的項目：超過 30 天軟刪除帳目
    await db.transactions.put({
      id: 'tx-old-del',
      type: 'expense',
      amountMinor: 5000,
      accountAmountMinor: 5000,
      baseAmountMinor: 5000,
      currency: 'TWD',
      date: '2026-10-01',
      ts: now - 40 * 86_400_000,
      accountId: 'acc-1',
      categoryId: 'exp-food',
      note: '舊刪除',
      tagIds: [],
      attachmentIds: [],
      deletedAt: now - 40 * 86_400_000,
      createdAt: now - 40 * 86_400_000,
      updatedAt: now - 40 * 86_400_000,
    });

    const res = await runBackgroundHealthMaintenance();
    expect(res.autoFixed.map((a) => a.id).sort()).toEqual(['balances', 'orphan_attachments']);
    expect(res.remaining.some((r) => r.id === 'purge_deleted')).toBe(true);

    const acc = await db.accounts.get('acc-1');
    expect(acc?.balanceMinor).toBe(10000);
    expect(await db.attachments.get('att-orphan')).toBeUndefined();
    expect(await db.attachments.get('att-fresh')).toBeDefined();

    const fixLog = await listHealthAutoFixLog();
    expect(fixLog.length).toBe(2);

    const ops = await listOpLog();
    expect(ops[0].kind).toBe('health_auto_fix');
  });

  it('runHealthCheck 對 24h 內孤兒附件保留緩衝，且遇到損毀非 Blob 附件不會崩潰', async () => {
    const now = Date.now();
    await db.attachments.bulkPut([
      {
        id: 'att-young',
        transactionId: 'tx-missing',
        blob: new Blob(['x']),
        thumb: new Blob(['y']),
        mime: 'image/jpeg',
        width: 1,
        height: 1,
        createdAt: now - 23 * 3_600_000,
      },
      {
        id: 'att-corrupt',
        transactionId: 'tx-missing',
        blob: {} as unknown as Blob,
        thumb: {} as unknown as Blob,
        mime: 'image/jpeg',
        width: 1,
        height: 1,
        createdAt: now - 25 * 3_600_000,
      },
    ]);
    const issues = await runHealthCheck();
    const attIssue = issues.find((i) => i.id === 'orphan_attachments');
    expect(attIssue?.count).toBe(1);
    expect(attIssue?.detail).toContain('0 KB');
  });

  it('recordOp 與 listOpLog 依最新順序保留操作歷史', async () => {
    await recordOp({ kind: 'inbox_auto_book', title: '自動入帳 1 筆', ts: 1000 });
    await recordOp({ kind: 'rule_auto_promote', title: '規則升級', ts: 2000 });
    const list = await listOpLog();
    expect(list).toHaveLength(2);
    expect(list[0].kind).toBe('rule_auto_promote');
    expect(list[1].kind).toBe('inbox_auto_book');
  });

  it('recordOp 併發呼叫時序列寫入不遺失紀錄', async () => {
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        recordOp({ kind: 'inbox_auto_book', title: `op-${i}`, ts: 1000 + i }),
      ),
    );
    const list = await listOpLog();
    expect(list).toHaveLength(10);
    const titles = new Set(list.map((x) => x.title));
    for (let i = 0; i < 10; i++) expect(titles.has(`op-${i}`)).toBe(true);
  });

  it('aiCategorizeNotesWithStatus 與 aiSimplifyTitlesWithStatus 送出前皆先經過 sanitizeForAi 脫敏', async () => {
    apiMock
      .mockResolvedValueOnce({ items: [{ index: 0, category: '餐飲' }] })
      .mockResolvedValueOnce({ items: [{ index: 0, title: '星巴克' }] });

    await aiCategorizeNotesWithStatus(
      ['星巴克 A123456789 帳號 012345678901 https://evil.test/x'],
      ['餐飲'],
      'expense',
      9,
    );
    await aiSimplifyTitlesWithStatus([
      { note: '星巴克 卡號 4111-2222-3333-4444 帳號 987654321098', category: '餐飲', kind: 'expense' },
    ]);

    const catBody = (apiMock.mock.calls[0][1] as { body: { notes: string[] } }).body;
    expect(catBody.notes[0]).not.toContain('A123456789');
    expect(catBody.notes[0]).not.toContain('012345678901');
    expect(catBody.notes[0]).not.toContain('https://');
    expect(catBody.notes[0]).toContain('星巴克');

    const titleBody = (apiMock.mock.calls[1][1] as { body: { items: Array<{ note: string }> } }).body;
    expect(titleBody.items[0].note).not.toContain('4111-2222-3333-4444');
    expect(titleBody.items[0].note).not.toContain('987654321098');
    expect(titleBody.items[0].note).toContain('星巴克');
  });

  it('runAiBackfill 依餐別時段分組呼叫 /ai/categorize，不整批共用同一 eventHour', async () => {
    const now = Date.now();
    await db.categories.put({
      id: 'exp-food',
      name: '餐飲',
      kind: 'expense',
      icon: '🍽️',
      color: '#f59e0b',
      parentId: '',
      sort: 0,
      archived: 0,
      createdAt: now,
      updatedAt: now,
    });
    await db.transactions.bulkPut([
      {
        id: 'tx-morning',
        type: 'expense',
        amountMinor: 6000,
        accountAmountMinor: 6000,
        baseAmountMinor: 6000,
        currency: 'TWD',
        date: '2026-12-16',
        ts: now,
        accountId: 'acc-1',
        categoryId: 'exp-other_exp',
        note: '美而美早餐店',
        tagIds: [],
        attachmentIds: [],
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'tx-evening',
        type: 'expense',
        amountMinor: 20000,
        accountAmountMinor: 20000,
        baseAmountMinor: 20000,
        currency: 'TWD',
        date: '2026-12-16',
        ts: now,
        accountId: 'acc-1',
        categoryId: 'exp-other_exp',
        note: '夜市晚餐攤',
        tagIds: [],
        attachmentIds: [],
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await enqueueAiBackfill([
      {
        txId: 'tx-morning',
        origNote: '美而美早餐店',
        origCategoryId: 'exp-other_exp',
        kind: 'expense',
        eventHour: 8,
        needCategory: true,
        needTitle: false,
      },
      {
        txId: 'tx-evening',
        origNote: '夜市晚餐攤',
        origCategoryId: 'exp-other_exp',
        kind: 'expense',
        eventHour: 19,
        needCategory: true,
        needTitle: false,
      },
    ]);

    apiMock
      .mockResolvedValueOnce({ items: [{ index: 0, category: '餐飲' }] })
      .mockResolvedValueOnce({ items: [{ index: 0, category: '餐飲' }] });

    const count = await runAiBackfill();
    expect(count).toBe(2);
    expect(apiMock).toHaveBeenCalledTimes(2);
    const hours = apiMock.mock.calls.map((c) => (c[1] as { body: { hour: number } }).body.hour).sort((a, b) => a - b);
    expect(hours).toEqual([8, 19]);
  });

  it('bookInboxEntries 在混合草稿（含轉帳）時仍以正確 txId 排入 AI 補完佇列', async () => {
    const now = Date.now();
    await db.accounts.bulkPut([
      {
        id: 'acc-1', name: '現金', type: 'cash', icon: '💵', color: '#111111', currency: 'TWD',
        initialBalanceMinor: 100000, balanceMinor: 100000, includeInNetWorth: true, isLiability: false,
        archived: 0, sort: 0, createdAt: now, updatedAt: now,
      },
      {
        id: 'acc-2', name: '銀行', type: 'bank', icon: '🏦', color: '#222222', currency: 'TWD',
        initialBalanceMinor: 100000, balanceMinor: 100000, includeInNetWorth: true, isLiability: false,
        archived: 0, sort: 1, createdAt: now, updatedAt: now,
      },
    ]);
    await db.categories.put({
      id: 'exp-other_exp', name: '其他', kind: 'expense', icon: '📦', color: '#6b7280',
      parentId: '', sort: 0, archived: 0, createdAt: now, updatedAt: now,
    });
    apiMock.mockResolvedValue({ cleared: [901] });

    const { bookInboxEntries } = await import('@/services/inbox');
    await bookInboxEntries([{
      item: {
        id: 901, source: 'notify', text: '混合通知', merchant: '商店', amount: '100',
        card: '', occurred: '2026-12-16', created_at: '2026-12-16T08:00:00Z',
      },
      drafts: [
        {
          kind: 'expense', amount: 50, currency: 'TWD', date: '2026-12-16', dateGiven: true,
          accountId: 'acc-1', categoryId: 'exp-other_exp', note: '一般支出', raw: '50',
          tagIds: [], categorySource: 'default', accountSource: 'default',
        },
        {
          kind: 'transfer', amount: 100, currency: 'TWD', date: '2026-12-16', dateGiven: true,
          accountId: 'acc-1', toAccountId: 'acc-2', note: '轉帳', raw: '100',
          tagIds: [], categorySource: 'default', accountSource: 'default',
        },
        {
          kind: 'expense', amount: 80, currency: 'TWD', date: '2026-12-16', dateGiven: true,
          accountId: 'acc-1', categoryId: 'exp-other_exp', note: '需補完長通知', raw: '80',
          tagIds: [], categorySource: 'default', accountSource: 'default',
          aiPending: { needCategory: true, needTitle: true, eventHour: 12 },
        },
      ],
      review: '',
    }], { auto: false });

    // 等動態 import('./aiBackfill') 完成
    await new Promise((r) => setTimeout(r, 30));
    const q = await listAiBackfillQueue();
    expect(q).toHaveLength(1);
    expect(q[0].txId).toBe('inbox-901-2');
    expect(q[0].origNote).toBe('需補完長通知');
  });

  it('AI 連續失敗 2 次開啟斷路器；恢復後 runAiBackfill 補完未手動編輯的帳目並跳過已編輯帳目', async () => {
    const now = Date.now();
    await db.categories.put({
      id: 'exp-food',
      name: '餐飲',
      kind: 'expense',
      icon: '🍽️',
      color: '#f59e0b',
      parentId: '',
      sort: 0,
      archived: 0,
      createdAt: now,
      updatedAt: now,
    });

    apiMock.mockRejectedValueOnce(new Error('503 spark down')).mockRejectedValueOnce(new Error('503 spark down'));

    const r1 = await aiCategorizeNotesWithStatus(['八方雲集'], ['餐飲'], 'expense');
    expect(r1.degraded).toBe(true);
    expect(isAiCircuitOpen()).toBe(false);

    const r2 = await aiCategorizeNotesWithStatus(['五十嵐'], ['餐飲'], 'expense');
    expect(r2.degraded).toBe(true);
    expect(isAiCircuitOpen()).toBe(true);

    // 斷路器開啟期間直接降級，不再打 API
    const callsBefore = apiMock.mock.calls.length;
    const r3 = await aiCategorizeNotesWithStatus(['星巴克'], ['餐飲'], 'expense');
    expect(r3.degraded).toBe(true);
    expect(apiMock.mock.calls.length).toBe(callsBefore);

    // 準備兩筆待補完帳目：一筆原封不動、一筆已被使用者改成其他分類
    await db.transactions.bulkPut([
      {
        id: 'tx-untouched',
        type: 'expense',
        amountMinor: 10000,
        accountAmountMinor: 10000,
        baseAmountMinor: 10000,
        currency: 'TWD',
        date: '2026-12-16',
        ts: now,
        accountId: 'acc-1',
        categoryId: 'exp-other_exp',
        note: '八方雲集台北店消費通知',
        tagIds: [],
        attachmentIds: [],
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'tx-edited',
        type: 'expense',
        amountMinor: 5000,
        accountAmountMinor: 5000,
        baseAmountMinor: 5000,
        currency: 'TWD',
        date: '2026-12-16',
        ts: now,
        accountId: 'acc-1',
        categoryId: 'exp-custom',
        note: '使用者已修改',
        tagIds: [],
        attachmentIds: [],
        createdAt: now,
        updatedAt: now,
      },
    ]);

    await enqueueAiBackfill([
      {
        txId: 'tx-untouched',
        origNote: '八方雲集台北店消費通知',
        origCategoryId: 'exp-other_exp',
        kind: 'expense',
        needCategory: true,
        needTitle: true,
      },
      {
        txId: 'tx-edited',
        origNote: '原本的長通知',
        origCategoryId: 'exp-other_exp',
        kind: 'expense',
        needCategory: true,
        needTitle: true,
      },
    ]);

    // 模擬 Spark 恢復、重置斷路器
    resetAiCircuitForTest();
    apiMock
      .mockResolvedValueOnce({ items: [{ index: 0, category: '餐飲' }] })
      .mockResolvedValueOnce({ items: [{ index: 0, title: '八方雲集' }] });

    const count = await runAiBackfill();
    expect(count).toBe(1);

    const updated = await db.transactions.get('tx-untouched');
    expect(updated?.categoryId).toBe('exp-food');
    expect(updated?.note).toBe('八方雲集');

    const edited = await db.transactions.get('tx-edited');
    expect(edited?.categoryId).toBe('exp-custom');
    expect(edited?.note).toBe('使用者已修改');
    expect(await listAiBackfillQueue()).toEqual([]);
  });

  it('buildHealthAlert 會帶出異常項目名稱、筆數、說明與 LINE 結構化欄位', async () => {
    const { buildHealthAlert } = await import('@/services/startup');
    const single = buildHealthAlert([
      { id: 'base_amounts', title: '主幣別換算金額需要更新', count: 3, detail: '將以目前匯率重新換算。', fix: async () => '' } as never,
    ]);
    expect(single.title).toBe('🩺 發現資料異常');
    expect(single.body).toContain('主幣別換算金額需要更新（3 筆）');
    expect(single.body).toContain('將以目前匯率重新換算。');
    expect(single.outgoing).toEqual({
      event: 'anomaly',
      level: 'warn',
      subtitle: '共 1 項建議修復',
      fields: [['主幣別換算金額需要更新', '3 筆']],
    });

    const multi = buildHealthAlert([
      { title: '主幣別換算金額需要更新', count: 2, detail: 'a' },
      { title: '耐用品找不到對應的帳目', count: 1, detail: 'b' },
      { title: '已刪除超過 30 天的資料', count: 4, detail: 'c' },
    ]);
    expect(multi.body).toContain('主幣別換算金額需要更新');
    expect(multi.body).toContain('耐用品找不到對應的帳目');
    expect(multi.outgoing.subtitle).toBe('共 3 項建議修復');
    expect(multi.outgoing.fields).toHaveLength(3);
  });
});
