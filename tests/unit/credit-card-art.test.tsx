// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import React, { act, useEffect, useState } from 'react';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Account } from '@/db/types';
import { cardPatternIndex, CreditCardArt } from '@/features/accounts/CreditCardArt';
import AccountsPage from '@/features/accounts/AccountsPage';

const creditCardStatementMock = vi.fn(async () => ({
  statementMinor: 317400,
  unbilledMinor: 120000,
  cycle: { start: '2026-11-21', end: '2026-12-20', dueDate: '2026-12-05' },
}));
const installmentReservedMock = vi.fn(async () => 0);

const creditAccount: Account = {
  id: 'acc-cube',
  name: '國泰 CUBE',
  icon: 'creditCard',
  color: '#1b6b4f',
  type: 'credit',
  currency: 'TWD',
  initialBalanceMinor: 0,
  balanceMinor: -437400,
  includeInNetWorth: true,
  isLiability: true,
  credit: { limitMinor: 10000000, statementDay: 20, dueDay: 5 },
  sort: 0,
  archived: 0,
  last4: '9876',
  createdAt: 1700000000000,
  updatedAt: 1700000000000,
};

const cashAccount: Account = {
  id: 'acc-cash',
  name: '錢包現金',
  icon: 'wallet',
  color: '#8a5f14',
  type: 'cash',
  currency: 'TWD',
  initialBalanceMinor: 500000,
  balanceMinor: 500000,
  includeInNetWorth: true,
  isLiability: false,
  sort: 1,
  archived: 0,
  createdAt: 1700000000000,
  updatedAt: 1700000000000,
};

let mockAccounts: Account[] = [creditAccount, cashAccount];

vi.mock('@/db/repo/accounts', async (orig) => {
  const actual = await orig<typeof import('@/db/repo/accounts')>();
  return {
    ...actual,
    creditCardStatement: () => creditCardStatementMock(),
    installmentReserved: () => installmentReservedMock(),
  };
});

vi.mock('dexie-react-hooks', () => ({
  useLiveQuery: <T,>(querier: () => Promise<T> | T, deps: unknown[] = []) => {
    const [val, setVal] = useState<T | undefined>(undefined);
    useEffect(() => {
      let alive = true;
      void Promise.resolve(querier()).then((res) => {
        if (alive) setVal(res);
      });
      return () => { alive = false; };
    }, deps);
    return val;
  },
}));

vi.mock('@/app/hooks', () => ({
  useAccounts: () => ({ all: mockAccounts, list: mockAccounts, loading: false, map: new Map(mockAccounts.map((a) => [a.id, a])) }),
  useAccountGroups: () => ({ list: [], map: new Map() }),
  useCategories: () => ({ list: [], map: new Map() }),
}));

vi.mock('@/services/portfolio', () => ({
  usePortfolio: () => ({ holdings: [], marketValueBase: 0, unrealizedBase: 0, todayBase: 0 }),
}));

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
  mockAccounts = [creditAccount, cashAccount];
  creditCardStatementMock.mockClear();
  installmentReservedMock.mockClear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  host.remove();
});

describe('CreditCardArt CardLens 風格信用卡卡片圖', () => {
  it('cardPatternIndex 對同一帳戶 id 固定且可分配到 3 種幾何樣式', () => {
    const first = cardPatternIndex('acc-cube');
    expect(first).toBe(cardPatternIndex('acc-cube'));
    const seen = new Set(
      ['acc-1', 'acc-2', 'acc-3', 'acc-4', 'acc-5', 'acc-6', 'acc-cube', 'acc-unicard'].map(cardPatternIndex),
    );
    expect(seen.size).toBe(3);
  });

  it('渲染實體卡面要素、遮罩卡號不含任何數字，點擊觸發 onClick', async () => {
    const onClick = vi.fn();
    await act(async () => {
      root.render(React.createElement(CreditCardArt, { account: creditAccount, onClick }));
      await new Promise((r) => setTimeout(r, 20));
    });

    const card = host.querySelector<HTMLButtonElement>('button.cc-art');
    expect(card).not.toBeNull();
    expect(card?.getAttribute('aria-label')).toContain('國泰 CUBE');
    expect(card?.querySelector('.cc-art-name')?.textContent).toBe('國泰 CUBE');
    expect(card?.querySelector('.cc-art-chip')).not.toBeNull();
    expect(card?.querySelector('.cc-art-nfc')).not.toBeNull();
    expect(card?.querySelector('.cc-art-pattern')).not.toBeNull();

    const numText = card?.querySelector('.cc-art-number')?.textContent ?? '';
    expect(numText).toBe('•••• •••• •••• ••••');
    expect(numText).not.toMatch(/\d/);

    const subText = card?.querySelector('.cc-art-sub')?.textContent ?? '';
    expect(subText).toContain('應繳');
    expect(subText).toContain('12/05');
    expect(subText).toContain('可用');

    act(() => {
      card?.click();
    });
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('帳戶頁：信用卡顯示 cc-art、現金維持列；排序模式切換回緊湊列', async () => {
    await act(async () => {
      root.render(
        React.createElement(
          MemoryRouter,
          { initialEntries: ['/accounts'] },
          React.createElement(AccountsPage),
        ),
      );
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(host.querySelectorAll('.cc-art').length).toBe(1);
    expect(host.querySelectorAll('.wallet-group .list .row').length).toBe(1);

    const sortBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent === '排序');
    expect(sortBtn).not.toBeUndefined();
    await act(async () => {
      sortBtn?.click();
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(host.querySelectorAll('.cc-art').length).toBe(0);
    expect(host.querySelectorAll('.wallet-group .row').length).toBe(2);
  });
});
