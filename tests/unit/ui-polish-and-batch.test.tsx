// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import type { Account, Category } from '@/db/types';
import { AccountField, CategoryField } from '@/ui/form';

const makeAcc = (id: string, name: string, type: Account['type'], icon: string): Account => ({
  id, name, type, currency: 'TWD', icon, color: '#000', initialBalanceMinor: 0, balanceMinor: 0,
  isLiability: type === 'credit' || type === 'loan', includeInNetWorth: true, archived: 0, sort: 0, createdAt: 1, updatedAt: 1,
});

const makeCat = (id: string, name: string, parentId: string, icon: string): Category => ({
  id, name, kind: 'expense', parentId, icon, color: '#000', archived: 0, sort: 0, createdAt: 1, updatedAt: 1,
});

describe('AccountField / CategoryField 分組與展開式 UI', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    document.body.innerHTML = '';
  });

  it('AccountField 依帳戶類型分組顯示（現金／銀行／信用卡／證券戶）', async () => {
    const accounts = [
      makeAcc('c1', '錢包', 'cash', 'wallet'),
      makeAcc('b1', '中國信託', 'bank', 'bank'),
      makeAcc('cr1', '國泰Cube', 'credit', 'card'),
      makeAcc('br1', '元大證券', 'brokerage', 'chart'),
      makeAcc('b2', '富邦', 'bank', 'bank'),
    ];
    await act(async () => {
      root.render(<AccountField value="cr1" onChange={vi.fn()} accounts={accounts} />);
    });
    const trigger = host.querySelector('button.custom-select-btn') as HTMLButtonElement;
    await act(async () => trigger.click());

    const headers = [...document.body.querySelectorAll('.section-title')].map((el) => el.textContent?.trim());
    expect(headers).toEqual(['💵 現金', '🏦 銀行', '💳 信用卡', '📈 證券戶']);
  });

  it('CategoryField 改為展開式：未選時預設收合，點選展開才顯示子分類；有選時僅展開該群組', async () => {
    const categories = [
      makeCat('food', '飲食', '', 'food'),
      makeCat('food-b', '早餐', 'food', 'food'),
      makeCat('food-l', '午餐', 'food', 'food'),
      makeCat('tr', '交通', '', 'car'),
      makeCat('tr-m', '捷運', 'tr', 'car'),
      makeCat('other', '其他', '', 'box'),
    ];
    const onChange = vi.fn();

    await act(async () => {
      root.render(<CategoryField value="" onChange={onChange} categories={categories} kind="expense" allowEmpty emptyLabel="請選擇" />);
    });
    await act(async () => (host.querySelector('button.custom-select-btn') as HTMLButtonElement).click());

    const toggles = [...document.body.querySelectorAll('button.custom-select-group-toggle')] as HTMLButtonElement[];
    expect(toggles.length).toBe(2); // 飲食、交通（其他無子分類，直接顯示為選項）
    expect(toggles.every((b) => b.getAttribute('aria-expanded') === 'false')).toBe(true);

    // 點擊「飲食」展開
    await act(async () => toggles[0].click());
    expect(toggles[0].getAttribute('aria-expanded')).toBe('true');
    expect(toggles[1].getAttribute('aria-expanded')).toBe('false');
    expect(document.body.textContent).toContain('早餐');

    // 若重新渲染帶入 value='tr-m'，重開選單應只展開「交通」
    await act(async () => {
      root.render(<CategoryField value="tr-m" onChange={onChange} categories={categories} kind="expense" />);
    });
    await act(async () => (host.querySelector('button.custom-select-btn') as HTMLButtonElement).click());
    const reopened = [...document.body.querySelectorAll('button.custom-select-group-toggle')] as HTMLButtonElement[];
    expect(reopened[0].getAttribute('aria-expanded')).toBe('false');
    expect(reopened[1].getAttribute('aria-expanded')).toBe('true');
  });

  it('InboxPage 需注意區僅對安全可批次項目顯示「一次確認」並排除 dup / ambiguous', async () => {
    const bookMock = vi.fn(async (list: Array<{ item: { id: number } }>) => {
      void list;
      return { count: 2, skipped: 0, failedItemIds: [], alreadyBooked: 0, ackPending: 0, clearedItemIds: [1, 2], txIds: ['t1', 't2'], transferIds: [] };
    });
    vi.resetModules();
    vi.doMock('@/stores/auth', () => ({ AUTH_ENABLED: true, useAuth: () => ({ user: { id: 1 } }) }));
    vi.doMock('@/services/inbox', async () => {
      const actual = await vi.importActual<typeof import('@/services/inbox')>('@/services/inbox');
      return {
        ...actual,
        readCachedInboxEntries: async () => null,
        loadInbox: async () => [
          {
            item: { id: 1, source: 'notify', text: '7-11 50', amount: '50', merchant: '7-ELEVEN', card: '', occurred: '2026-12-21', created_at: '2026-12-21T08:00:00Z' },
            drafts: [{ kind: 'expense', amount: 50, currency: 'TWD', date: '2026-12-21', note: '7-ELEVEN', categoryId: 'food', accountId: 'acc1' }],
            review: '低信心',
          },
          {
            item: { id: 2, source: 'notify', text: '7-11 65', amount: '65', merchant: '7-ELEVEN', card: '', occurred: '2026-12-21', created_at: '2026-12-21T09:00:00Z' },
            drafts: [{ kind: 'expense', amount: 65, currency: 'TWD', date: '2026-12-21', note: '7-ELEVEN', categoryId: 'food', accountId: 'acc1' }],
            review: '低信心',
          },
          {
            item: { id: 3, source: 'notify', text: '7-11 65', amount: '65', merchant: '7-ELEVEN', card: '', occurred: '2026-12-21', created_at: '2026-12-21T09:01:00Z' },
            drafts: [{ kind: 'expense', amount: 65, currency: 'TWD', date: '2026-12-21', note: '7-ELEVEN', categoryId: 'food', accountId: 'acc1' }],
            dup: { level: 'strong', from: 'ledger', label: '今天 7-ELEVEN $65' },
          },
          {
            item: { id: 4, source: 'notify', text: '全家 99', amount: '99', merchant: '全家', card: '', occurred: '2026-12-21', created_at: '2026-12-21T10:00:00Z' },
            drafts: [{ kind: 'expense', amount: 99, currency: 'TWD', date: '2026-12-21', note: '全家', categoryId: 'food', accountId: 'acc1' }],
            ambiguous: true,
          },
        ],
        bookInboxEntries: bookMock,
        loadInboxForecast: async () => ({ rules: [], predicted: [] }),
        listInboxHistory: async () => [],
      };
    });
    vi.doMock('@/app/hooks', async () => {
      const actual = await vi.importActual<typeof import('@/app/hooks')>('@/app/hooks');
      return {
        ...actual,
        useAccounts: () => ({ list: [makeAcc('acc1', '國泰Cube', 'credit', 'card')], map: new Map([['acc1', makeAcc('acc1', '國泰Cube', 'credit', 'card')]]) }),
        useCategories: () => ({ all: [makeCat('food', '飲食', '', 'food')], map: new Map([['food', makeCat('food', '飲食', '', 'food')]]) }),
        useProjects: () => ({ list: [], map: new Map() }),
        useTags: () => ({ list: [], map: new Map() }),
      };
    });
    const { default: InboxPage } = await import('@/features/inbox/InboxPage');
    await act(async () => {
      root.render(
        <MemoryRouter>
          <InboxPage />
        </MemoryRouter>,
      );
    });
    await vi.waitFor(() => {
      expect(host.querySelector('.inbox-batch-group-row')).not.toBeNull();
    });
    const text = host.querySelector('.inbox-batch-group-text')?.textContent ?? '';
    expect(text).toContain('7-ELEVEN');
    expect(text).toContain('飲食');
    expect(text).toContain('2 筆'); // 嚴格排除第 3 筆 dup 與第 4 筆 ambiguous
    await act(async () => {
      (host.querySelector('.inbox-batch-group-row button') as HTMLButtonElement).click();
    });
    await vi.waitFor(() => {
      expect(bookMock).toHaveBeenCalledTimes(1);
    });
    expect(bookMock.mock.calls[0][0].map((e: { item: { id: number } }) => e.item.id)).toEqual([1, 2]);
  });
});
