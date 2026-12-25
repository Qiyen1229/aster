// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockApi = vi.fn(async (path: string, opts?: { body?: { ids?: number[] } }) => {
  if (path === '/inbox/items/ack') return { ids: opts?.body?.ids ?? [] };
  if (path === '/inbox/merge-pair') return { ok: true };
  return {};
});

vi.mock('@/services/api', async (orig) => ({
  ...(await orig<object>()),
  api: (...args: unknown[]) => mockApi(...(args as [string, { body?: { ids?: number[] } }?])),
}));

import { db } from '@/db/schema';
import { DEFAULT_SETTINGS } from '@/db/repo/settings';
import { addTransaction } from '@/db/repo/ledger';
import { useSettings } from '@/stores/settings';
import { invalidateAutocat } from '@/services/autocat';
import { extractTextTimeMs, itemEventMs } from '@/services/inbox/parsers';
import { getPendingInboxPair, mergeDuplicate, mergePendingInboxPair, type InboxEntry, type InboxRaw } from '@/services/inbox';
import { useAddSuggestions } from '@/features/add/useAddSuggestions';
import type { Account, Category } from '@/db/types';

function makeRaw(id: number, overrides: Partial<InboxRaw> = {}): InboxRaw {
  return {
    id,
    source: 'notify',
    text: '',
    amount: '',
    merchant: '',
    card: '',
    occurred: '2026-12-25',
    created_at: '2026-12-25T03:17:00Z',
    ...overrides,
  };
}

describe('肯德基（11:17）本地時間解析、合併分類重算與餐別時段', () => {
  const now = Date.now();
  const ctbc: Account = {
    id: 'acc-ctbc',
    name: '中國信託',
    type: 'bank',
    icon: '🏦',
    color: '#0A84FF',
    currency: 'TWD',
    initialBalanceMinor: 1000000,
    balanceMinor: 1000000,
    includeInNetWorth: true,
    isLiability: false,
    archived: 0,
    sort: 0,
    createdAt: now,
    updatedAt: now,
  };
  const cats: Category[] = [
    { id: 'exp-food', name: '飲食', kind: 'expense', icon: '🍱', color: '#FF9F0A', parentId: '', sort: 0, archived: 0, createdAt: now, updatedAt: now },
    { id: 'exp-food-breakfast', name: '早餐', kind: 'expense', icon: '🥪', color: '#FF9F0A', parentId: 'exp-food', sort: 1, archived: 0, createdAt: now, updatedAt: now },
    { id: 'exp-food-lunch', name: '午餐', kind: 'expense', icon: '🍜', color: '#FF9F0A', parentId: 'exp-food', sort: 2, archived: 0, createdAt: now, updatedAt: now },
    { id: 'exp-food-dinner', name: '晚餐', kind: 'expense', icon: '🍲', color: '#FF9F0A', parentId: 'exp-food', sort: 3, archived: 0, createdAt: now, updatedAt: now },
    { id: 'exp-other_exp', name: '其他', kind: 'expense', icon: '✨', color: '#8E8E93', parentId: '', sort: 99, archived: 0, createdAt: now, updatedAt: now },
  ];

  beforeEach(async () => {
    await db.delete();
    await db.open();
    invalidateAutocat();
    mockApi.mockClear();
    await db.accounts.put(ctbc);
    await db.categories.bulkPut(cats);
    useSettings.setState({ ...DEFAULT_SETTINGS, baseCurrency: 'TWD', inbox: { ...DEFAULT_SETTINGS.inbox, aiAutoParse: false } } as never);
  });

  it('itemEventMs 對無時區 occurred 以本地時間解析、created_at 以 UTC 解析，並可從內文擷取 11:17', () => {
    const localMs = itemEventMs({ event_at: null, occurred: '2026/12/25 11:17', created_at: '2026-12-25T10:00:00Z' });
    expect(localMs).toBeDefined();
    expect(new Date(localMs!).getHours()).toBe(11);
    expect(new Date(localMs!).getMinutes()).toBe(17);

    const fromText = itemEventMs({
      event_at: null,
      occurred: '2026-12-25',
      created_at: '2026-12-25T10:00:00Z',
      text: '2026/12/25 11:17簽帳金融卡消費 $1,022',
    });
    expect(fromText).toBe(extractTextTimeMs('2026/12/25 11:17簽帳金融卡消費 $1,022'));
    expect(new Date(fromText!).getHours()).toBe(11);

    const utcCreated = itemEventMs({ event_at: null, occurred: '', created_at: '2026-12-25T03:17:00' });
    expect(utcCreated).toBe(Date.parse('2026-12-25T03:17:00Z'));

    const explicitZ = itemEventMs({ event_at: '2026-11-18T02:10:11Z', occurred: '2026/11/18 11:17', created_at: '2026-11-18T02:10:11Z' });
    expect(explicitZ).toBe(Date.parse('2026-11-18T02:10:11Z'));
  });

  it('mergePendingInboxPair 與 mergeDuplicate 會清理銀行罐頭備註並依時段判成飲食 → 午餐／晚餐', async () => {
    const e1: InboxEntry = {
      item: makeRaw(1, {
        text: '2026/12/25 11:17簽帳金融卡',
        card: '中國信託',
        occurred: '2026/12/25 11:17',
      }),
      drafts: [{
        kind: 'expense', amount: 1022, currency: 'TWD', date: '2026-12-25', dateGiven: true,
        accountId: ctbc.id, accountSource: 'text', categoryId: 'exp-other_exp', categorySource: 'default',
        note: '2026/12/25 11:17簽帳金融卡', raw: '2026/12/25 11:17簽帳金融卡', tagIds: [],
      }],
    };
    const e2: InboxEntry = {
      item: makeRaw(2, {
        merchant: '肯德基',
        text: '肯德基消費 1022',
        occurred: '2026/12/25 11:17',
      }),
      drafts: [{
        kind: 'expense', amount: 1022, currency: 'TWD', date: '2026-12-25', dateGiven: true,
        accountId: ctbc.id, accountSource: 'default', categoryId: 'exp-food-lunch', categorySource: 'memory',
        note: '肯德基', raw: '肯德基消費 1022', tagIds: [],
      }],
      dup: { level: 'strong', from: 'inbox', inboxId: 1, label: '中國信託 $1,022' },
    };

    const pair = getPendingInboxPair(e2, e1, () => 'TWD');
    expect(pair?.chosen.categoryId).toBe('exp-food-lunch');
    expect(pair?.chosen.note).toBe('肯德基');

    await mergePendingInboxPair(e2, e1);
    const mergedTx = await db.transactions.get('inbox-1-0');
    expect(mergedTx?.categoryId).toBe('exp-food-lunch');
    expect(mergedTx?.note).toBe('肯德基');

    // mergeDuplicate：已入帳為「其他」＋罐頭備註，合併「肯德基」時依 11:17 升級午餐、18:30 升級晚餐
    const lunchTx = await addTransaction({
      id: 'tx-lunch',
      type: 'expense',
      accountId: ctbc.id,
      categoryId: 'exp-other_exp',
      amountMinor: 102200,
      currency: 'TWD',
      date: '2026-12-25',
      ts: new Date(2026, 11, 25, 11, 17).getTime(),
      note: '2026/12/25 11:17簽帳金融卡',
    });
    await mergeDuplicate({
      item: makeRaw(3, { merchant: '肯德基', text: '肯德基 1022', card: '中國信託', occurred: '2026/12/25 11:17' }),
      drafts: [{
        kind: 'expense', amount: 1022, currency: 'TWD', date: '2026-12-25', dateGiven: true,
        accountId: ctbc.id, accountSource: 'default', categoryId: 'exp-other_exp', categorySource: 'default',
        note: '肯德基', raw: '肯德基 1022', tagIds: [],
      }],
      dup: { level: 'strong', from: 'ledger', txId: lunchTx.id, label: '$1,022' },
    });
    const updatedLunch = await db.transactions.get(lunchTx.id);
    expect(updatedLunch?.categoryId).toBe('exp-food-lunch');
    expect(updatedLunch?.note).toBe('肯德基');
  });

  it('mergeDuplicate 在 18:30 且無歷史記憶時會依時段判成飲食 → 晚餐', async () => {
    const dinnerTx = await addTransaction({
      id: 'tx-dinner',
      type: 'expense',
      accountId: ctbc.id,
      categoryId: 'exp-other_exp',
      amountMinor: 50000,
      currency: 'TWD',
      date: '2026-12-25',
      ts: new Date(2026, 11, 25, 18, 30).getTime(),
      note: '2026/12/25 18:30簽帳金融卡',
    });
    await mergeDuplicate({
      item: makeRaw(4, { merchant: '肯德基', text: '肯德基 500', card: '中國信託', occurred: '2026/12/25 18:30' }),
      drafts: [{
        kind: 'expense', amount: 500, currency: 'TWD', date: '2026-12-25', dateGiven: true,
        accountId: ctbc.id, accountSource: 'default', categoryId: 'exp-other_exp', categorySource: 'default',
        note: '肯德基', raw: '肯德基 500', tagIds: [],
      }],
      dup: { level: 'strong', from: 'ledger', txId: dinnerTx.id, label: '$500' },
    });
    const updatedDinner = await db.transactions.get(dinnerTx.id);
    expect(updatedDinner?.categoryId).toBe('exp-food-dinner');
    expect(updatedDinner?.note).toBe('肯德基');
  });

  it('useAddSuggestions 依交易時間 time="11:17" 判斷「肯德基」為午餐', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 25, 20, 0, 0)); // 模擬晚上開啟面板
    const picked: string[] = [];
    const accMap = new Map([[ctbc.id, ctbc]]);
    const catMap = new Map(cats.map((c) => [c.id, c]));
    const catTouched = { current: false };
    const accTouched = { current: false };
    const catPickedByKind = { current: { expense: false, income: false } };

    function Harness() {
      useAddSuggestions({
        editing: false,
        mode: 'expense',
        kind: 'expense',
        note: '肯德基',
        time: '11:17',
        expr: '1022',
        txCurrency: 'TWD',
        categoryId: 'exp-other_exp',
        accountId: ctbc.id,
        amountMinor: 102200,
        tagIds: [],
        projectId: '',
        skipBudget: false,
        quickOpen: false,
        accMap,
        catMap,
        tagMap: new Map(),
        catTouched,
        accTouched,
        catPickedByKind,
        setAccountId: vi.fn(),
        setCatByKind: (updater) => {
          const next = typeof updater === 'function' ? updater({ expense: 'exp-other_exp', income: 'inc-other_inc' }) : updater;
          picked.push(next.expense);
        },
        setMainOpen: vi.fn(),
        setCatPicking: vi.fn(),
        setTagIds: vi.fn(),
        setExpr: vi.fn(),
        setNote: vi.fn(),
        setQuickOpen: vi.fn(),
      });
      return null;
    }

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(React.createElement(Harness));
    });
    await act(async () => {
      vi.advanceTimersByTime(350);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(picked).toContain('exp-food-lunch');
    await act(async () => { root.unmount(); });
    host.remove();
    vi.useRealTimers();
  });
});
