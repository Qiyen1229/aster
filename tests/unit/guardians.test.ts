// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/db/schema';
import { listHealthAutoFixLog, runBackgroundHealthMaintenance } from '@/services/health';
import { listOpLog, recordOp } from '@/services/opLog';
import { aiCategorizeNotesWithStatus, isAiCircuitOpen, resetAiCircuitForTest } from '@/services/ai';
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
    // 孤兒附件（無對應帳目）
    await db.attachments.put({
      id: 'att-orphan',
      transactionId: 'tx-nonexistent',
      blob: new Blob(['a']),
      thumb: new Blob(['b']),
      mime: 'image/png',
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
    expect(await db.attachments.count()).toBe(0);

    const fixLog = await listHealthAutoFixLog();
    expect(fixLog.length).toBe(2);

    const ops = await listOpLog();
    expect(ops[0].kind).toBe('health_auto_fix');
  });

  it('recordOp 與 listOpLog 依最新順序保留操作歷史', async () => {
    await recordOp({ kind: 'inbox_auto_book', title: '自動入帳 1 筆', ts: 1000 });
    await recordOp({ kind: 'rule_auto_promote', title: '規則升級', ts: 2000 });
    const list = await listOpLog();
    expect(list).toHaveLength(2);
    expect(list[0].kind).toBe('rule_auto_promote');
    expect(list[1].kind).toBe('inbox_auto_book');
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
});
