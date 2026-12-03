// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildDefaultCategories } from '@/db/seed/categories';
import { bootstrap } from '@/db/bootstrap';
import { db } from '@/db/schema';
import { findDuplicate, INSTANT_SAME_ACCOUNT_MS } from '@/domain/dedupe';
import { LedgerRow } from '@/features/ledger/LedgerRow';
import { openWhatsNew, WhatsNewHost } from '@/features/whatsnew/WhatsNew';
import { UpdatePrompt } from '@/app/overlays';
import type { Account, Category } from '@/db/types';

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => false },
}));

vi.mock('virtual:pwa-register', () => ({
  registerSW: (opts: { onNeedRefresh?: () => void }) => {
    setTimeout(() => opts.onNeedRefresh?.(), 0);
    return async () => {};
  },
}));

describe('UX 與去重 9 項修正迴歸測試', () => {
  let host: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    host = document.createElement('div');
    host.id = 'root';
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    host?.remove();
    host = null;
  });

  it('1. 預設支出分類移除家庭（9 個主分類，不再多出第三排半截）', () => {
    const cats = buildDefaultCategories();
    const expMains = cats.filter((c) => c.kind === 'expense' && !c.parentId && !c.system);
    expect(expMains.some((c) => c.id === 'exp-family')).toBe(false);
    expect(expMains).toHaveLength(9);
  });

  it('2. WhatsNew 預設只顯示最新 3 則，點「查看全部更新」才展開全部', async () => {
    await act(async () => {
      root!.render(<WhatsNewHost />);
    });
    const items = [1, 2, 3, 4, 5].map((i) => ({
      version: `4.1.${60 + i}`,
      date: '2026-12-03',
      title: `功能項目 ${i}`,
      intro: `介紹 ${i}`,
      howto: `用法 ${i}`,
    }));
    await act(async () => {
      openWhatsNew(items);
    });
    expect(document.body.textContent).toContain('1 / 3');
    expect(document.body.textContent).toContain('功能項目 3');
    expect(document.body.textContent).not.toContain('功能項目 1');

    const expandBtn = Array.from(document.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('查看全部更新（共 5 項）'),
    );
    expect(expandBtn).toBeTruthy();
    await act(async () => {
      expandBtn!.click();
    });
    expect(document.body.textContent).toContain('1 / 5');
    expect(document.body.textContent).toContain('功能項目 1');
  });

  it('5. 多通知管道 5 秒內同帳戶交易判為 strong 重複（即使商店文字不同）', () => {
    expect(INSTANT_SAME_ACCOUNT_MS).toBe(5_000);
    const t0 = Date.parse('2026-12-03T10:00:00Z');
    const hit = findDuplicate(
      {
        date: '2026-12-03',
        amountMinor: 12000,
        currency: 'TWD',
        accountId: 'acc-1',
        text: 'LINE Pay 付款通知',
        source: 'notify',
        eventAt: t0 + 3_000,
      },
      [
        {
          id: 'tx-1',
          date: '2026-12-03',
          amountMinor: 12000,
          currency: 'TWD',
          accountId: 'acc-1',
          text: '台灣星巴克信義門市',
          source: 'sms',
          eventAt: t0,
        },
      ],
    );
    expect(hit).toEqual({ id: 'tx-1', level: 'strong' });

    // 超過 5 秒且不同金額（無手續費容差）則不視為重複
    const miss = findDuplicate(
      {
        date: '2026-12-03',
        amountMinor: 15000,
        currency: 'TWD',
        accountId: 'acc-1',
        text: '7-ELEVEN',
        source: 'notify',
        eventAt: t0 + 10_000,
      },
      [
        {
          id: 'tx-1',
          date: '2026-12-03',
          amountMinor: 12000,
          currency: 'TWD',
          accountId: 'acc-1',
          text: '星巴克',
          source: 'sms',
          eventAt: t0,
        },
      ],
    );
    expect(miss).toBeNull();
  });

  it('6. UpdatePrompt 透過 Portal 渲染在 #root 之外，#root inert 時仍可點選', async () => {
    Object.defineProperty(navigator, 'serviceWorker', { value: {}, configurable: true });
    await act(async () => {
      root!.render(<UpdatePrompt />);
    });
    const deadline = Date.now() + 1000;
    while (!document.body.querySelector('.banner') && Date.now() < deadline) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 25));
      });
    }
    const banner = document.body.querySelector('.banner');
    expect(banner).toBeTruthy();
    expect(host!.contains(banner)).toBe(false);
  });

  it('8. LedgerRow 無障礙標籤不重複唸出子分類與備註', async () => {
    const cats = new Map<string, Category>([
      ['exp-food', { id: 'exp-food', kind: 'expense', parentId: '', name: '飲食', icon: '🍱', color: '#ff0', sort: 0, archived: 0, createdAt: 1, updatedAt: 1 }],
      ['exp-food-lunch', { id: 'exp-food-lunch', kind: 'expense', parentId: 'exp-food', name: '午餐', icon: '🍜', color: '#ff0', sort: 1, archived: 0, createdAt: 1, updatedAt: 1 }],
    ]);
    const accounts = new Map<string, Account>([
      ['acc-cash', { id: 'acc-cash', name: '錢包', type: 'cash', currency: 'TWD', initialBalanceMinor: 0, balanceMinor: 0, icon: '👛', color: '#000', includeInNetWorth: true, isLiability: false, sort: 0, archived: 0, createdAt: 1, updatedAt: 1 }],
    ]);
    await act(async () => {
      root!.render(
        <LedgerRow
          item={{
            kind: 'tx',
            id: 'tx-a11y',
            date: '2026-12-03',
            ts: 1,
            tx: {
              id: 'tx-a11y',
              type: 'expense',
              accountId: 'acc-cash',
              categoryId: 'exp-food-lunch',
              amountMinor: 12000,
              currency: 'TWD',
              accountAmountMinor: 12000,
              baseAmountMinor: 12000,
              date: '2026-12-03',
              ts: 1,
              note: '午餐',
              tagIds: [],
              attachmentIds: [],
              createdAt: 1,
              updatedAt: 1,
            },
          }}
          cats={cats}
          accounts={accounts}
          tags={new Map()}
        />,
      );
    });
    const row = host!.querySelector('.tx-row');
    expect(row?.getAttribute('aria-label')).toBe('午餐，飲食，錢包，支出 120 元');
  });

  it('10. 既有資料庫啟動時會自動移除未使用的「家庭」分類並寫入遷移標記', async () => {
    await db.open();
    await db.categories.clear();
    await db.meta.clear();
    const now = Date.now();
    await db.categories.bulkAdd([
      {
        id: 'exp-food',
        kind: 'expense',
        parentId: '',
        name: '飲食',
        icon: 'utensils',
        color: '#f59e0b',
        sort: 0,
        archived: 0,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'exp-family',
        kind: 'expense',
        parentId: '',
        name: '家庭',
        icon: 'users',
        color: '#60a5fa',
        sort: 1,
        archived: 0,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'exp-family-other',
        kind: 'expense',
        parentId: 'exp-family',
        name: '其他',
        icon: 'circle',
        color: '#60a5fa',
        sort: 0,
        archived: 0,
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await db.meta.put({ key: 'seed:inc-salary-pocket', value: 1 });

    await bootstrap();

    expect(await db.categories.get('exp-family')).toBeUndefined();
    expect(await db.categories.get('exp-family-other')).toBeUndefined();
    expect(await db.categories.get('exp-food')).toBeDefined();
    expect(await db.meta.get('migrate:remove-exp-family')).toEqual({
      key: 'migrate:remove-exp-family',
      value: 1,
    });
  });
});
