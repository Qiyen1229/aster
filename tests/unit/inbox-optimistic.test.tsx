// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { db } from '@/db/schema';
import type { InboxEntry } from '@/services/inbox';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockLoadInbox = vi.fn<() => Promise<InboxEntry[]>>();
const mockConfirmInboxEntry = vi.fn();
const mockSkipInboxEntry = vi.fn();
const mockLoadForecast = vi.fn(async () => ({ rules: [], predicted: [] }));

function memStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() { return m.size; },
    clear: () => m.clear(),
    getItem: (k: string) => m.get(k) ?? null,
    key: (i: number) => Array.from(m.keys())[i] ?? null,
    removeItem: (k: string) => { m.delete(k); },
    setItem: (k: string, v: string) => { m.set(k, String(v)); },
  };
}

vi.mock('@/services/inbox', async (orig) => ({
  ...(await orig<typeof import('@/services/inbox')>()),
  loadInbox: () => mockLoadInbox(),
  confirmInboxEntry: (...args: unknown[]) => mockConfirmInboxEntry(...args),
  skipInboxEntry: (...args: unknown[]) => mockSkipInboxEntry(...args),
  getChannelHealthAlerts: vi.fn(async () => []),
  getInboxSyncState: vi.fn(async () => ({ lastSyncAt: Date.now(), lastError: null, expiredCount: 0 })),
}));

vi.mock('@/services/forecast', async (orig) => ({
  ...(await orig<typeof import('@/services/forecast')>()),
  loadForecast: () => mockLoadForecast(),
}));

vi.mock('@/stores/auth', async (orig) => ({
  ...(await orig<typeof import('@/stores/auth')>()),
  AUTH_ENABLED: true,
}));

function makeEntry(id: number, merchant: string, amount: number): InboxEntry {
  return {
    item: {
      id,
      source: 'notify',
      text: `${merchant} ${amount}`,
      merchant,
      amount: String(amount),
      card: '中信',
      occurred: '2026-12-16',
      created_at: '2026-12-16T08:00:00Z',
    },
    drafts: [
      {
        kind: 'expense',
        amount,
        currency: 'TWD',
        date: '2026-12-16',
        dateGiven: true,
        accountId: 'acc-1',
        categoryId: 'exp-food',
        note: merchant,
        raw: `${merchant} ${amount}`,
        tagIds: [],
        categorySource: 'rule',
        accountSource: 'rule',
      },
    ],
    review: '需手動確認',
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('InboxPage 樂觀移除與單卡狀態鎖', () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(async () => {
    vi.stubGlobal('localStorage', memStorage());
    vi.stubGlobal('sessionStorage', memStorage());
    await db.delete();
    await db.open();
    const now = Date.now();
    await db.accounts.put({
      id: 'acc-1',
      name: '中信',
      type: 'bank',
      icon: '🏦',
      color: '#10b981',
      currency: 'TWD',
      initialBalanceMinor: 100_000,
      balanceMinor: 100_000,
      includeInNetWorth: true,
      isLiability: false,
      archived: 0,
      sort: 0,
      createdAt: now,
      updatedAt: now,
    });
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
    mockLoadInbox.mockReset();
    mockConfirmInboxEntry.mockReset();
    mockSkipInboxEntry.mockReset();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => { root?.unmount(); });
    host?.remove();
    vi.unstubAllGlobals();
  });

  it('點擊第一張卡的「略過」時立即移除該卡、第二張卡按鈕維持可點且不重拉 loadInbox，失敗時自動回滾', async () => {
    const e1 = makeEntry(101, '八方雲集', 120);
    const e2 = makeEntry(102, '星巴克', 150);
    mockLoadInbox.mockResolvedValue([e1, e2]);

    let rejectSkip!: (err: Error) => void;
    mockSkipInboxEntry.mockImplementation(
      () => new Promise<void>((_, rej) => { rejectSkip = rej; }),
    );

    const InboxPage = (await import('@/features/inbox/InboxPage')).default;
    await act(async () => {
      root!.render(
        <MemoryRouter>
          <InboxPage />
        </MemoryRouter>,
      );
      await flush();
      await flush();
    });

    expect(mockLoadInbox).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('八方雲集');
    expect(host.textContent).toContain('星巴克');

    // 點第一張卡的「⋯」打開選單並點「略過」
    const moreBtns = Array.from(host.querySelectorAll<HTMLButtonElement>('button[aria-label="更多操作"]'));
    await act(async () => { moreBtns[0].click(); });
    const skipBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find((b) => b.textContent?.trim() === '略過');
    expect(skipBtn).toBeDefined();

    await act(async () => { skipBtn!.click(); });

    // API 尚未 resolve，第一張卡已立即從畫面消失，第二張卡的「入帳」按鈕依然可點
    expect(host.textContent).not.toContain('八方雲集');
    expect(host.textContent).toContain('星巴克');
    const secondBookBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('button'))
      .find((b) => b.textContent?.trim() === '入帳' || b.textContent?.trim() === '確認帳戶後入帳');
    expect(secondBookBtn).toBeDefined();
    expect(secondBookBtn!.disabled).toBe(false);

    // 失敗時應自動回滾還原第一張卡，且過程中沒有多餘呼叫 loadInbox
    await act(async () => {
      rejectSkip(new Error('network error'));
      await flush();
    });
    expect(host.textContent).toContain('八方雲集');
    expect(mockLoadInbox).toHaveBeenCalledTimes(1);
  });

  it('點擊第一張卡的「入帳」時立即移除該卡且不阻擋第二張卡繼續操作', async () => {
    const e1 = makeEntry(201, '麥當勞', 180);
    const e2 = makeEntry(202, '全家', 65);
    mockLoadInbox.mockResolvedValue([e1, e2]);

    let resolveConfirm!: (v: unknown) => void;
    mockConfirmInboxEntry.mockImplementation(
      () => new Promise((res) => { resolveConfirm = res; }),
    );

    const InboxPage = (await import('@/features/inbox/InboxPage')).default;
    await act(async () => {
      root!.render(
        <MemoryRouter>
          <InboxPage />
        </MemoryRouter>,
      );
      await flush();
      await flush();
    });

    const bookBtns = Array.from(host.querySelectorAll<HTMLButtonElement>('button'))
      .filter((b) => b.textContent?.trim() === '入帳' || b.textContent?.trim() === '確認帳戶後入帳');
    expect(bookBtns).toHaveLength(2);

    await act(async () => { bookBtns[0].click(); await flush(); });

    // 第一張卡已立即消失，第二張卡按鈕不該被鎖住
    expect(host.textContent).not.toContain('麥當勞');
    expect(host.textContent).toContain('全家');
    const remainingBookBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('button'))
      .find((b) => b.textContent?.trim() === '入帳' || b.textContent?.trim() === '確認帳戶後入帳');
    expect(remainingBookBtn?.disabled).toBe(false);

    await act(async () => {
      resolveConfirm({ count: 1, skipped: 0, alreadyBooked: 0, ackPending: 0, clearedItemIds: [201], txIds: ['tx-201'], transferIds: [] });
      await flush();
    });
    expect(mockLoadInbox).toHaveBeenCalledTimes(1);
  });

  it('confirmSingle 回傳 ackPending > 0 時會觸發 reload 重新同步收件匣', async () => {
    const e1 = makeEntry(301, '路易莎', 95);
    mockLoadInbox.mockResolvedValue([e1]);
    mockConfirmInboxEntry.mockResolvedValue({
      count: 1, skipped: 0, alreadyBooked: 0, ackPending: 1, clearedItemIds: [], txIds: ['tx-301'], transferIds: [],
    });

    const InboxPage = (await import('@/features/inbox/InboxPage')).default;
    await act(async () => {
      root!.render(
        <MemoryRouter>
          <InboxPage />
        </MemoryRouter>,
      );
      await flush();
      await flush();
    });
    expect(mockLoadInbox).toHaveBeenCalledTimes(1);

    const bookBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('button'))
      .find((b) => b.textContent?.trim() === '入帳' || b.textContent?.trim() === '確認帳戶後入帳');
    expect(bookBtn).toBeDefined();

    await act(async () => {
      bookBtn!.click();
      await flush();
      await flush();
    });
    expect(mockLoadInbox).toHaveBeenCalledTimes(2);
  });
});
