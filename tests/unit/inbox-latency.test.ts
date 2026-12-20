// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import React, { act } from 'react';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/db/schema';
import { DEFAULT_SETTINGS } from '@/db/repo/settings';
import { useSettings } from '@/stores/settings';
import { INBOX_PENDING_SNAPSHOT, useInboxCount } from '@/services/inboxCount';

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  aiCalls: [] as Array<{ path: string; body: unknown }>,
  listInboxHistory: vi.fn(async () => []),
}));

vi.mock('@/stores/auth', async (orig) => ({
  ...(await orig<typeof import('@/stores/auth')>()),
  AUTH_ENABLED: true,
}));
vi.mock('@/services/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/api')>();
  return { ...actual, api: mocks.api };
});
vi.mock('@/services/inboxHistory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/inboxHistory')>();
  return { ...actual, listInboxHistory: mocks.listInboxHistory };
});
vi.mock('@/services/forecast', () => ({
  loadForecast: vi.fn(async () => ({ rules: [], predicted: [] })),
  bookForecast: vi.fn(),
  confirmRulePending: vi.fn(),
  registerForecast: vi.fn(),
  skipForecast: vi.fn(),
  skipRulePending: vi.fn(),
}));

describe('收件匣開啟延遲與 SWR 秒開回歸測試', () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.aiCalls = [];
    await db.open();
    await Promise.all([
      db.accounts.clear(),
      db.categories.clear(),
      db.transactions.clear(),
      db.auto_decisions.clear(),
      db.rules.clear(),
      db.meta.clear(),
    ]);
    await db.accounts.put({
      id: 'acc-1', name: '現金', icon: 'wallet', color: '#0ea5e9', type: 'cash', currency: 'TWD',
      initialBalanceMinor: 0, balanceMinor: 0, includeInNetWorth: true, isLiability: false,
      sort: 0, archived: 0, createdAt: 1, updatedAt: 1,
    });
    await db.categories.bulkPut([
      { id: 'exp-food', parentId: '', name: '餐飲', kind: 'expense', icon: 'utensils', color: '#f97316', sort: 0, archived: 0, createdAt: 1, updatedAt: 1 },
      { id: 'exp-other_exp', parentId: '', name: '其他', kind: 'expense', icon: 'more', color: '#94a3b8', sort: 1, archived: 0, createdAt: 1, updatedAt: 1 },
    ]);
    useInboxCount.setState({ n: 0, extra: 0 });
    useSettings.setState({
      ...DEFAULT_SETTINGS,
      baseCurrency: 'TWD',
      lastAccountId: 'acc-1',
      ai: { ...DEFAULT_SETTINGS.ai, enabled: true },
      inbox: { ...DEFAULT_SETTINGS.inbox, autoBook: false, aiAutoParse: true, defaultAccountId: 'acc-1' },
    });
    vi.stubGlobal('navigator', { onLine: true });
    const { resetAiCircuitForTest } = await import('@/services/ai');
    resetAiCircuitForTest();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => { root?.unmount(); });
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('loadInbox 不等待慢速 AI 分類／標題精簡，並在背景批次補完後發出更新事件', async () => {
    const items = [
      { id: 1, source: 'notify', text: '【中國信託】消費通知：於 神秘商行甲號分公司 消費 NT$ 120', amount: '', merchant: '神秘商行甲號分公司', card: '中信卡', occurred: '2026-12-20', created_at: '2026-12-20T09:00:00Z' },
      { id: 2, source: 'notify', text: '【中國信託】消費通知：於 神秘商行乙號分公司 消費 NT$ 230', amount: '', merchant: '神秘商行乙號分公司', card: '中信卡', occurred: '2026-12-20', created_at: '2026-12-20T09:05:00Z' },
      { id: 3, source: 'notify', text: '【中國信託】消費通知：於 神秘商行丙號分公司 消費 NT$ 340', amount: '', merchant: '神秘商行丙號分公司', card: '中信卡', occurred: '2026-12-20', created_at: '2026-12-20T09:10:00Z' },
    ];
    mocks.api.mockImplementation(async (path: string, opts?: { body?: unknown }) => {
      if (path === '/inbox/items') return items;
      if (path === '/ai/categorize') {
        mocks.aiCalls.push({ path, body: opts?.body });
        await new Promise((r) => setTimeout(r, 350));
        return { items: [{ index: 0, category: '餐飲' }] };
      }
      if (path === '/ai/simplify-titles') {
        mocks.aiCalls.push({ path, body: opts?.body });
        await new Promise((r) => setTimeout(r, 350));
        return { items: [{ index: 0, title: '神秘甲' }] };
      }
      return {};
    });

    const events: unknown[] = [];
    const onUpdated = (e: Event) => { events.push((e as CustomEvent).detail); };
    window.addEventListener('aster:inbox-ai-updated', onUpdated);
    try {
      const { loadInbox } = await import('@/services/inbox');
      const t0 = performance.now();
      const res = await loadInbox();
      const elapsed = performance.now() - t0;

      expect(res).toHaveLength(3);
      expect(res[0].decisionId).toBeTruthy();
      expect(elapsed).toBeLessThan(250);

      await vi.waitFor(() => {
        expect(mocks.aiCalls.filter((c) => c.path === '/ai/categorize')).toHaveLength(1);
        expect(events.length).toBeGreaterThanOrEqual(1);
      }, { timeout: 1500 });
    } finally {
      window.removeEventListener('aster:inbox-ai-updated', onUpdated);
    }
  });

  it('loadInbox 對既有未變更決策不重複寫入 auto_decisions，且新增多筆時僅清理一次', async () => {
    const items = [
      { id: 10, source: 'notify', text: '消費 NT$ 100', amount: '', merchant: '甲店', card: '中信卡', occurred: '2026-12-20', created_at: '2026-12-20T09:00:00Z' },
      { id: 11, source: 'notify', text: '消費 NT$ 200', amount: '', merchant: '乙店', card: '中信卡', occurred: '2026-12-20', created_at: '2026-12-20T09:01:00Z' },
      { id: 12, source: 'notify', text: '消費 NT$ 300', amount: '', merchant: '丙店', card: '中信卡', occurred: '2026-12-20', created_at: '2026-12-20T09:02:00Z' },
    ];
    useSettings.setState({
      ...useSettings.getState(),
      inbox: { ...useSettings.getState().inbox, aiAutoParse: false },
    });
    mocks.api.mockImplementation(async (path: string) => (path === '/inbox/items' ? items : {}));
    const putSpy = vi.spyOn(db.auto_decisions, 'put');
    const countSpy = vi.spyOn(db.auto_decisions, 'count');

    const { loadInbox } = await import('@/services/inbox');
    const first = await loadInbox();
    expect(first).toHaveLength(3);
    // 等待背景 pruneDecisions 結束
    await new Promise((r) => setTimeout(r, 40));
    expect(putSpy).toHaveBeenCalledTimes(3);
    expect(countSpy.mock.calls.length).toBeLessThanOrEqual(1);

    putSpy.mockClear();
    countSpy.mockClear();
    const second = await loadInbox();
    expect(second).toHaveLength(3);
    expect(second[0].decisionId).toBe(first[0].decisionId);
    expect(putSpy).not.toHaveBeenCalled();
    expect(countSpy).not.toHaveBeenCalled();
  });

  it('HomeInbox 有快照時不等網路立即顯示待處理橫幅，且不因 count 寫入重複觸發 loadInbox', async () => {
    await db.meta.put({
      key: INBOX_PENDING_SNAPSHOT,
      value: { ids: [1, 2], expiredCount: 0, checkedAt: Date.now(), attentionCount: 1 },
    });
    let inboxFetchCount = 0;
    mocks.api.mockImplementation(async (path: string) => {
      if (path === '/inbox/items') {
        inboxFetchCount += 1;
        await new Promise((r) => setTimeout(r, 350));
        return [
          { id: 1, source: 'notify', text: '消費 NT$ 100', amount: '', merchant: '商店甲', card: '中信卡', occurred: '2026-12-20', created_at: '2026-12-20T09:00:00Z' },
          { id: 2, source: 'notify', text: '消費 NT$ 200', amount: '', merchant: '商店乙', card: '中信卡', occurred: '2026-12-20', created_at: '2026-12-20T09:01:00Z' },
        ];
      }
      return {};
    });
    useSettings.setState({
      ...useSettings.getState(),
      inbox: { ...useSettings.getState().inbox, aiAutoParse: false },
    });

    const { default: HomeInbox } = await import('@/features/home/HomeInbox');
    await act(async () => {
      root!.render(React.createElement(MemoryRouter, null, React.createElement(HomeInbox)));
    });
    await vi.waitFor(() => {
      expect(host.textContent).toContain('收件匣有 2 筆待處理');
      expect(host.textContent).toContain('1 筆需注意');
    }, { timeout: 150 });
    // 此時網路尚未回應（350ms）
    expect(inboxFetchCount).toBe(1);

    await act(async () => { await new Promise((r) => setTimeout(r, 420)); });
    expect(inboxFetchCount).toBe(1);
  });

  it('InboxPage 有快取時秒開顯示清單、待處理分頁不查歷史紀錄，且 ackInbox 同步清除快取', async () => {
    const items = [
      { id: 51, source: 'notify', text: '消費 NT$ 180', amount: '', merchant: '快取商店', card: '中信卡', occurred: '2026-12-20', created_at: '2026-12-20T09:00:00Z' },
    ];
    useSettings.setState({
      ...useSettings.getState(),
      inbox: { ...useSettings.getState().inbox, aiAutoParse: false },
    });
    mocks.api.mockImplementation(async (path: string) => {
      if (path === '/inbox/items') return items;
      if (path === '/inbox/items/ack') return { ids: [51] };
      return {};
    });

    const { loadInbox, ackInbox, readCachedInboxEntries } = await import('@/services/inbox');
    await loadInbox();
    await new Promise((r) => setTimeout(r, 30));
    expect((await readCachedInboxEntries())?.map((e) => e.item.id)).toEqual([51]);

    // 模擬慢速重新載入，驗證 InboxPage 立即顯示快取項目且不呼叫 listInboxHistory
    mocks.api.mockImplementation(async (path: string) => {
      if (path === '/inbox/items') {
        await new Promise((r) => setTimeout(r, 350));
        return items;
      }
      if (path === '/inbox/items/ack') return { ids: [51] };
      return {};
    });
    const { default: InboxPage } = await import('@/features/inbox/InboxPage');
    await act(async () => {
      root!.render(React.createElement(MemoryRouter, null, React.createElement(InboxPage)));
    });
    await vi.waitFor(() => {
      expect(host.textContent).toContain('快取商店');
    }, { timeout: 150 });
    expect(mocks.listInboxHistory).not.toHaveBeenCalled();

    await ackInbox([51]);
    expect(await readCachedInboxEntries()).toEqual([]);
    expect((await db.meta.get(INBOX_PENDING_SNAPSHOT))?.value).toMatchObject({ ids: [] });
  });
});
