// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import React, { act } from 'react';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SOURCE_LABEL, type InboxEntry } from '@/services/inbox';
void SOURCE_LABEL;

const mockLoadInbox = vi.fn<() => Promise<InboxEntry[]>>(async () => []);
const mockLoadForecast = vi.fn(async () => ({ rules: [], predicted: [] }));

vi.mock('@/stores/auth', async (orig) => ({
  ...(await orig<typeof import('@/stores/auth')>()),
  AUTH_ENABLED: true,
}));
vi.mock('@/services/inbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/inbox')>();
  return {
    ...actual,
    loadInbox: () => mockLoadInbox(),
    getChannelHealthAlerts: () => Promise.resolve([]),
  };
});
vi.mock('@/services/forecast', () => ({
  loadForecast: () => mockLoadForecast(),
  bookForecast: vi.fn(),
  confirmRulePending: vi.fn(),
  registerForecast: vi.fn(),
  skipForecast: vi.fn(),
  skipRulePending: vi.fn(),
}));

function makeEntry(id: number, overrides?: Partial<InboxEntry>): InboxEntry {
  return {
    item: {
      id,
      source: 'notify',
      text: `消費 ${id}`,
      amount: '',
      merchant: `商店${id}`,
      card: '中信卡',
      occurred: '2026-12-01',
      created_at: '2026-12-01T10:00:00Z',
    },
    drafts: [
      {
        kind: 'expense',
        amount: 100,
        currency: 'TWD',
        date: '2026-12-01',
        dateGiven: true,
        note: `商店${id}`,
        raw: `消費 ${id}`,
        accountId: 'acc-1',
        categoryId: 'exp-food-drink',
        tagIds: [],
        categorySource: 'rule',
        accountSource: 'rule',
      },
    ],
    confidence: 'high',
    decisionReasons: ['source:ctbc'],
    ...overrides,
  };
}

describe('Home & Inbox Redesign', () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
    });
    host.remove();
  });

  it('HomeInbox renders null when empty', async () => {
    mockLoadInbox.mockResolvedValue([]);
    const { default: HomeInbox } = await import('@/features/home/HomeInbox');

    await act(async () => {
      root!.render(React.createElement(MemoryRouter, null, React.createElement(HomeInbox)));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(host.innerHTML).toBe('');
  });

  it('HomeInbox renders compact banner when items exist', async () => {
    const { default: HomeInbox } = await import('@/features/home/HomeInbox');
    mockLoadInbox.mockResolvedValue([makeEntry(1), makeEntry(2, { review: '需確認金額' })]);
    await act(async () => {
      root!.render(React.createElement(MemoryRouter, null, React.createElement(HomeInbox)));
    });
    await vi.waitFor(() => {
      expect(mockLoadInbox).toHaveBeenCalled();
      expect(host.textContent).toContain('收件匣有 2 筆待處理');
    });
    expect(host.textContent).toContain('1 筆需注意');
  });

  it('InboxPage separates pending vs history, sorts attention first, hides diagnostics until expanded, and uses consistent bulk count', async () => {
    const clean1 = makeEntry(1);
    const clean2 = makeEntry(2);
    const attention = makeEntry(3, { review: '疑似促銷通知', driftWarning: 'Template "ctbc" has 3 consecutive parse failures' });
    mockLoadInbox.mockResolvedValue([clean1, clean2, attention]);

    const { default: InboxPage } = await import('@/features/inbox/InboxPage');
    await act(async () => {
      root!.render(React.createElement(MemoryRouter, null, React.createElement(InboxPage)));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    // B7: consistent count (2 ready entries -> 全部入帳（2 筆）)
    expect(host.textContent).toContain('全部入帳（2 筆）');
    // B9: 需注意 group appears before 可直接入帳 group
    const text = host.textContent ?? '';
    expect(text.indexOf('需注意（1）')).toBeLessThan(text.indexOf('可直接入帳（2）'));
    // B4: raw diagnostics hidden before expanding
    expect(text).not.toContain('Template "ctbc"');
    expect(text).not.toContain('信心 高');
    // B6: history tab exists separately
    expect(text).toContain('已自動入帳');
  });
});
