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
import Decimal from 'decimal.js';
import type { InboxEntry } from '@/services/inbox';

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  confirmInboxEntry: vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined),
  loadInbox: vi.fn<() => Promise<InboxEntry[]>>(async () => []),
}));

vi.mock('@/stores/auth', async (orig) => ({
  ...(await orig<typeof import('@/stores/auth')>()),
  AUTH_ENABLED: true,
}));
vi.mock('@/services/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/api')>();
  return { ...actual, api: mocks.api };
});
vi.mock('@/services/inbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/inbox')>();
  return {
    ...actual,
    loadInbox: () => mocks.loadInbox(),
    confirmInboxEntry: (...args: unknown[]) => mocks.confirmInboxEntry(...(args as [])),
    getChannelHealthAlerts: vi.fn(async () => []),
    readCachedInboxEntries: vi.fn(async () => null),
  };
});
vi.mock('@/services/forecast', () => ({
  loadForecast: vi.fn(async () => ({ rules: [], predicted: [] })),
  bookForecast: vi.fn(),
  confirmRulePending: vi.fn(),
  registerForecast: vi.fn(),
  skipForecast: vi.fn(),
  skipRulePending: vi.fn(),
}));

describe('免費 AI 輔助擴充與收件匣單一第一意見', () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(async () => {
    vi.clearAllMocks();
    await db.open();
    await Promise.all([db.accounts.clear(), db.categories.clear(), db.meta.clear(), db.auto_decisions.clear()]);
    await db.accounts.put({
      id: 'acc-1', name: '玉山卡', icon: 'card', color: '#0ea5e9', type: 'credit', currency: 'TWD',
      initialBalanceMinor: 0, balanceMinor: 0, includeInNetWorth: true, isLiability: true,
      sort: 0, archived: 0, createdAt: 1, updatedAt: 1,
    });
    await db.categories.bulkPut([
      { id: 'exp-food', parentId: '', name: '餐飲', kind: 'expense', icon: 'utensils', color: '#f97316', sort: 0, archived: 0, createdAt: 1, updatedAt: 1 },
      { id: 'exp-other_exp', parentId: '', name: '其他', kind: 'expense', icon: 'more', color: '#94a3b8', sort: 1, archived: 0, createdAt: 1, updatedAt: 1 },
    ]);
    useSettings.setState({
      ...DEFAULT_SETTINGS,
      baseCurrency: 'TWD',
      lastAccountId: 'acc-1',
      ai: { ...DEFAULT_SETTINGS.ai, enabled: true, allowData: true },
      inbox: { ...DEFAULT_SETTINGS.inbox, aiAutoParse: true, defaultAccountId: 'acc-1' },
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
    vi.unstubAllGlobals();
  });

  it('enrichRowsWithAi 僅更新未分類列與長標題，不更動金額、日期與重複標記', async () => {
    mocks.api.mockImplementation(async (path: string) => {
      if (path === '/ai/categorize') return { items: [{ index: 0, category: '餐飲' }] };
      if (path === '/ai/simplify-titles') return { items: [{ index: 0, title: '遠東百貨' }] };
      return {};
    });
    const { enrichRowsWithAi } = await import('@/services/importer');
    const r = await enrichRowsWithAi([
      {
        line: 2, date: '2026-12-20', time: '', kind: 'expense', amount: new Decimal('350'), signed: new Decimal('-350'), currency: 'TWD',
        account: '玉山卡', toAccount: '', main: '', sub: '', note: '遠東百貨板橋中山分公司',
        merchant: '遠東百貨板橋中山分公司', tags: [], project: '', fee: new Decimal('0'),
        autoCategoryId: 'exp-other_exp', dup: '2026-12-20 遠東',
      },
    ]);
    expect(r.changed).toBe(2);
    expect(r.rows[0].autoCategoryId).toBe('exp-food');
    expect(r.rows[0].note).toBe('遠東百貨');
    expect(r.rows[0].amount.toString()).toBe('350');
    expect(r.rows[0].date).toBe('2026-12-20');
    expect(r.rows[0].dup).toBe('2026-12-20 遠東');
  });

  it('新增的 6 個免費 AI 前端 helper 呼叫前皆經過 sanitizeForAi 脫敏', async () => {
    const captured: Array<{ path: string; body: unknown }> = [];
    mocks.api.mockImplementation(async (path: string, opts?: { body?: unknown }) => {
      captured.push({ path, body: opts?.body });
      if (path === '/ai/map-columns') return { mapping: { date: 0 } };
      if (path === '/ai/normalize-merchants') return { items: [{ raw: '超商', alias: '7-ELEVEN' }] };
      if (path === '/ai/invoice-classify') return { summary: '飲料', category: '餐飲', splits: [] };
      if (path === '/ai/suggest-rules') return { items: [] };
      if (path === '/ai/inbox-opinion') return { items: [{ index: 0, verdict: 'skip_promo', reason: '像回饋預告', confidence: 'high' }] };
      if (path === '/ai/reconcile-explain') return { summary: '差 45 元', causes: [] };
      return {};
    });

    const ai = await import('@/services/ai');
    await ai.aiMapColumns(['日期', '卡號 1234-5678-9012-3456'], [['2026-12-20', 'A123456789']]);
    await ai.aiNormalizeMerchants(['商店 123456789012 門市']);
    await ai.aiClassifyInvoice({ store: '商店 https://secret.example/a', total: 100, currency: 'TWD', items: [{ name: '紅茶', amount: 100 }], categories: ['餐飲'] });
    await ai.aiSuggestRules([{ text: 'A123456789 咖啡', before_category: '其他', after_category: '餐飲', kind: 'expense' }], ['餐飲']);
    await ai.aiInboxOpinions([{ index: 0, text: '卡號 1234-5678-9012-3456 享回饋', merchant: '中信', rule_reason: '疑似促銷' }]);
    await ai.aiExplainReconcile({ currency: 'TWD', difference: 45, unmatched_stmt: ['https://secret.example/b 45'], unmatched_ledger: [], pending_inbox: [], hints: [] });

    expect(captured.map((c) => c.path)).toEqual([
      '/ai/map-columns',
      '/ai/normalize-merchants',
      '/ai/invoice-classify',
      '/ai/suggest-rules',
      '/ai/inbox-opinion',
      '/ai/reconcile-explain',
    ]);
    for (const c of captured) {
      const s = JSON.stringify(c.body);
      expect(s).not.toContain('A123456789');
      expect(s).not.toContain('1234-5678-9012-3456');
      expect(s).not.toContain('123456789012');
      expect(s).not.toContain('https://secret.example');
    }
  });

  it('InboxPage 收到 aster:inbox-ai-updated 時同步更新 initialDraftsRef（不誤送 edit_field）與單一第一意見', async () => {
    const entry: InboxEntry = {
      item: {
        id: 77, source: 'notify', text: '消費 NT$ 120', amount: '', merchant: '神秘食堂', card: '玉山卡',
        occurred: '2026-12-20', created_at: '2026-12-20T09:00:00Z',
      },
      drafts: [{
        kind: 'expense', amount: 120, currency: 'TWD', date: '2026-12-20', dateGiven: true,
        note: '神秘食堂', raw: '消費 NT$ 120', accountId: 'acc-1', categoryId: 'exp-other_exp',
        tagIds: [], categorySource: 'default', accountSource: 'rule',
      }],
      review: '尚未分類',
    };
    mocks.loadInbox.mockResolvedValue([entry]);

    const { default: InboxPage } = await import('@/features/inbox/InboxPage');
    await act(async () => {
      root!.render(React.createElement(MemoryRouter, null, React.createElement(InboxPage)));
    });
    await vi.waitFor(() => {
      expect(host.textContent).toContain('神秘食堂');
    });

    await act(async () => {
      window.dispatchEvent(new CustomEvent('aster:inbox-ai-updated', {
        detail: [{
          itemId: 77,
          draftIdx: 0,
          categoryId: 'exp-food',
          categorySource: 'memory',
          note: '神秘食堂',
          clearAiCategoryPending: true,
          review: '看起來像餐飲消費，請核對',
          unifiedOpinion: { verdict: 'review', reason: '看起來像餐飲消費，請核對', confidence: 'medium' },
        }],
      }));
    });

    expect(host.textContent).toContain('看起來像餐飲消費，請核對');

    const bookBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === '入帳');
    expect(bookBtn).toBeTruthy();
    await act(async () => { bookBtn!.click(); });

    expect(mocks.confirmInboxEntry).toHaveBeenCalledTimes(1);
    const opts = mocks.confirmInboxEntry.mock.calls[0]?.[1] as { editedFields?: unknown[] } | undefined;
    expect(opts?.editedFields ?? []).toHaveLength(0);
  });
});
