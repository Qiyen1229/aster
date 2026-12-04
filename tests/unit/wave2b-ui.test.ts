// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { db } from '@/db/schema';
import type { InboxEntry } from '@/services/inbox';
import { todayKey } from '@/domain/period';
import { DEFAULT_SETTINGS } from '@/db/repo/settings';
import { addTransaction } from '@/db/repo/ledger';
import { completeInboxDecision } from '@/services/decisionLog';
import { INBOX_PENDING_SNAPSHOT } from '@/services/inboxCount';
import { useSettings } from '@/stores/settings';
import { useUI } from '@/stores/ui';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockLoadInbox = vi.fn<() => Promise<InboxEntry[]>>(async () => []);
const mockConfirmInboxEntry = vi.fn<typeof import('@/services/inbox').confirmInboxEntry>(async () => ({
  count: 1,
  skipped: 0,
  failedItemIds: [],
  alreadyBooked: 0,
  ackPending: 0,
  clearedItemIds: [1],
  txIds: ['inbox-1-0'],
  transferIds: [],
  decisionId: 'dec-1',
}));
const mockSkipInboxEntry = vi.fn<typeof import('@/services/inbox').skipInboxEntry>(async () => undefined);
const mockMergePendingInboxPair = vi.fn<typeof import('@/services/inbox').mergePendingInboxPair>(async () => ({ ackPending: false }));
const mockLoadForecast = vi.fn(async () => ({ rules: [], predicted: [] }));

vi.mock('@/services/inbox', async (orig) => ({
  ...(await orig<typeof import('@/services/inbox')>()),
  loadInbox: () => mockLoadInbox(),
  confirmInboxEntry: (...args: Parameters<typeof import('@/services/inbox').confirmInboxEntry>) =>
    mockConfirmInboxEntry(...args),
  skipInboxEntry: (...args: Parameters<typeof import('@/services/inbox').skipInboxEntry>) =>
    mockSkipInboxEntry(...args),
  mergePendingInboxPair: (...args: Parameters<typeof import('@/services/inbox').mergePendingInboxPair>) =>
    mockMergePendingInboxPair(...args),
}));

vi.mock('@/services/forecast', async (orig) => ({
  ...(await orig<typeof import('@/services/forecast')>()),
  loadForecast: () => mockLoadForecast(),
}));

vi.mock('@/stores/auth', async (orig) => ({
  ...(await orig<typeof import('@/stores/auth')>()),
  AUTH_ENABLED: true,
}));

function makeEntry(overrides: Partial<InboxEntry> = {}): InboxEntry {
  const today = todayKey();
  return {
    item: {
      id: 101,
      source: 'notify',
      text: '玉山 Unicard 於 星巴克 消費 NT$150',
      amount: '150',
      merchant: '星巴克',
      card: '玉山 Unicard',
      occurred: today,
      currency: 'TWD',
      created_at: new Date().toISOString(),
    },
    drafts: [
      {
        kind: 'expense',
        amount: 150,
        currency: 'TWD',
        date: today,
        dateGiven: true,
        note: '星巴克',
        raw: '星巴克 150',
        categoryId: 'exp-food',
        accountId: 'acc-esun',
        tagIds: [],
        categorySource: 'rule',
        accountSource: 'rule',
      },
    ],
    decisionId: 'dec-101',
    confidence: 'high',
    decisionReasons: ['card:玉山 Unicard', 'merchantAlias:星巴克'],
    secondCandidate: {
      label: '咖啡飲料',
      categoryId: 'exp-drink',
      accountId: 'acc-esun',
      ruleId: 'rule-2',
    },
    shadowMatch: {
      ruleId: 'rule-shadow-1',
      categoryId: 'exp-drink',
      label: '觀察期咖啡規則',
    },
    driftWarning: 'Template "esun" has 3 consecutive parse failures',
    ...overrides,
  };
}

async function seedBaseDb() {
  await Promise.all([
    db.accounts.clear(),
    db.categories.clear(),
    db.rules.clear(),
    db.transactions.clear(),
    db.auto_decisions.clear(),
    db.feedback_signals.clear(),
    db.merchant_aliases.clear(),
    db.meta.clear(),
  ]);
  const now = Date.now();
  await db.accounts.bulkPut([
    {
      id: 'acc-esun',
      name: '玉山銀行',
      icon: 'bank',
      color: '#0a8',
      type: 'bank',
      currency: 'TWD',
      initialBalanceMinor: 0,
      balanceMinor: 0,
      includeInNetWorth: true,
      isLiability: false,
      sort: 1,
      archived: 0,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'acc-cash',
      name: '現金',
      icon: 'cash',
      color: '#666',
      type: 'cash',
      currency: 'TWD',
      initialBalanceMinor: 0,
      balanceMinor: 0,
      includeInNetWorth: true,
      isLiability: false,
      sort: 2,
      archived: 0,
      createdAt: now,
      updatedAt: now,
    },
  ]);
  await db.categories.bulkPut([
    {
      id: 'exp-food',
      kind: 'expense',
      parentId: '',
      name: '餐飲',
      icon: 'food',
      color: '#e55',
      sort: 1,
      archived: 0,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'exp-drink',
      kind: 'expense',
      parentId: '',
      name: '飲品',
      icon: 'coffee',
      color: '#a52',
      sort: 2,
      archived: 0,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'exp-other_exp',
      kind: 'expense',
      parentId: '',
      name: '其他支出',
      icon: 'dots',
      color: '#999',
      sort: 3,
      archived: 0,
      createdAt: now,
      updatedAt: now,
    },
  ]);
}

function findButton(container: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find((b) =>
    (b.textContent ?? '').includes(text),
  ) as HTMLButtonElement | undefined;
}

describe('Wave 2B UI: InboxPage, HomeInbox, RulesPage', () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(async () => {
    vi.clearAllMocks();
    await seedBaseDb();
    useSettings.setState(structuredClone(DEFAULT_SETTINGS));
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  it('待確認卡片可直接開啟判斷細節，並可在入帳紀錄查看同一則的實際處理結果', async () => {
    const entry = makeEntry({ review: '請確認付款帳戶' });
    entry.item.expires_at = new Date(Date.now() + 3_600_000).toISOString();
    mockLoadInbox.mockResolvedValue([entry]);
    await db.meta.put({ key: INBOX_PENDING_SNAPSHOT, value: { ids: [entry.item.id], expiredCount: 2, checkedAt: Date.now() } });
    const { default: InboxPage } = await import('@/features/inbox/InboxPage');
    await act(async () => { root!.render(React.createElement(MemoryRouter, null, React.createElement(InboxPage))); });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });

    expect(host.querySelector('[role="status"]')?.textContent).toContain('24 小時內到期 1 則');
    expect(host.querySelector('[role="status"]')?.textContent).toContain('近 7 天已到期清除 2 則');
    const trigger = host.querySelector<HTMLButtonElement>('button.inbox-row-trigger');
    expect(trigger?.textContent).toContain('判斷細節');
    expect(trigger?.querySelector('time')?.dateTime).toBe(entry.item.expires_at);
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');
    await act(async () => { trigger!.click(); });
    const panel = document.getElementById(trigger!.getAttribute('aria-controls')!);
    expect(panel?.hidden).toBe(false);
    expect(panel?.textContent).toContain('待確認 · 請確認付款帳戶');

    await act(async () => {
      await addTransaction({
        id: 'inbox-101-0', type: 'expense', accountId: 'acc-esun', categoryId: 'exp-food',
        amountMinor: 15000, currency: 'TWD', date: todayKey(), ts: Date.now(), note: '星巴克',
      });
      await completeInboxDecision({
        itemId: 101, outcome: 'manual_booked', ledgerRefs: [{ kind: 'tx', id: 'inbox-101-0' }],
        disposition: { action: 'review', reason: '請確認付款帳戶' },
      });
    });
    await act(async () => { findButton(host, '入帳紀錄（1）')!.click(); });
    expect(host.textContent).toContain('手動確認');
    const details = host.querySelector('details.inbox-history-details');
    expect(details?.querySelector('summary')?.textContent).toBe('判斷細節');
    expect(details?.textContent).toContain('請確認付款帳戶');
  });

  it('收件匣的 Cilo 自動解析開關獨立於 Cilo 主開關與自動入帳', async () => {
    const { default: InboxWhitelistPage } = await import('@/features/settings/InboxWhitelistPage');
    useSettings.setState({ ai: { ...DEFAULT_SETTINGS.ai, enabled: true } });
    await act(async () => { root!.render(React.createElement(MemoryRouter, null, React.createElement(InboxWhitelistPage))); });
    const toggle = host.querySelector<HTMLInputElement>('input[role="switch"][aria-label="Cilo 自動解析收件匣"]');
    expect(toggle?.checked).toBe(false);
    await act(async () => { toggle!.click(); });
    expect(useSettings.getState().inbox).toMatchObject({ aiAutoParse: true, autoBook: false });
    expect(useSettings.getState().ai.enabled).toBe(true);
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
    });
    host.remove();
  });

  it('InboxPage 顯示信心度、決策理由、第二候選、觀察期與漂移警示，並支援切換備選與 editedFields 回報', async () => {
    const entry = makeEntry();
    mockLoadInbox.mockResolvedValue([entry]);

    const { default: InboxPage } = await import('@/features/inbox/InboxPage');
    await act(async () => {
      root!.render(React.createElement(MemoryRouter, null, React.createElement(InboxPage)));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    // 先展開該列才顯示引擎診斷與備選規則
    const rowMain = host.querySelector('.inbox-row-main') as HTMLElement | null;
    expect(rowMain).toBeTruthy();
    await act(async () => {
      rowMain!.click();
    });

    expect(host.textContent).toContain('信心 高');
    expect(host.textContent).toContain('卡片：玉山 Unicard');
    expect(host.textContent).toContain('改用備選：咖啡飲料');
    expect(host.textContent).toContain('觀察期預測：觀察期咖啡規則');
    expect(host.textContent).toContain('格式漂移：通知格式可能有變動，請核對金額與商家');

    const secondBtn = findButton(host, '改用備選：咖啡飲料');
    expect(secondBtn).toBeTruthy();
    await act(async () => {
      secondBtn!.click();
    });
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(mockLoadInbox.mock.calls.length).toBeGreaterThan(1);

    const bookBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent === '入帳');
    expect(bookBtn).toBeTruthy();
    await act(async () => {
      bookBtn!.click();
    });

    expect(mockConfirmInboxEntry).toHaveBeenCalledTimes(1);
    const [, opts] = mockConfirmInboxEntry.mock.calls[0] as [InboxEntry, { editedFields?: Array<{ field: string; beforeValue?: string; afterValue?: string }> }];
    expect(opts?.editedFields).toEqual([
      { field: 'category', beforeValue: 'exp-food', afterValue: 'exp-drink' },
    ]);
  });

  it('InboxPage 將兩則疑似重複通知放進同一組，一次呼叫合併', async () => {
    const first = makeEntry({ item: { ...makeEntry().item, id: 301, source: 'applepay' } });
    const second = makeEntry({
      item: { ...makeEntry().item, id: 302, source: 'notify' },
      dup: { from: 'inbox', level: 'strong', inboxId: 301, label: 'Apple Pay 那筆' },
    });
    mockLoadInbox.mockResolvedValue([second, first]);
    const { default: InboxPage } = await import('@/features/inbox/InboxPage');
    await act(async () => {
      root!.render(React.createElement(MemoryRouter, null, React.createElement(InboxPage)));
    });
    expect(host.querySelectorAll('.inbox-card-row')).toHaveLength(1);
    expect(host.textContent).toContain('Apple Pay');
    expect(host.textContent).toContain('通知');
    expect(findButton(host, '全部入帳')).toBeUndefined();

    mockLoadInbox.mockResolvedValue([]);
    await act(async () => { findButton(host, '合併成一筆')!.click(); });
    expect(mockMergePendingInboxPair).toHaveBeenCalledTimes(1);
    expect(mockMergePendingInboxPair).toHaveBeenCalledWith(second, first, 'acc-esun');
    expect(mockConfirmInboxEntry).not.toHaveBeenCalled();
    expect(host.textContent).toContain('收件匣是空的');
  });

  it('InboxPage 把帳戶回退項目排除於批次，並等使用者確認實際帳戶', async () => {
    const entry = makeEntry();
    entry.drafts[0].accountSource = 'default';
    mockLoadInbox.mockResolvedValue([entry]);
    const { default: InboxPage } = await import('@/features/inbox/InboxPage');
    await act(async () => {
      root!.render(React.createElement(MemoryRouter, null, React.createElement(InboxPage)));
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(findButton(host, '全部入帳')).toBeUndefined();
    expect(findButton(host, '更改帳戶')).toBeTruthy();
    const confirm = findButton(host, '確認帳戶後入帳')!;
    await act(async () => { confirm.click(); });
    expect(useUI.getState().confirm?.title).toContain('玉山銀行');
    expect(mockConfirmInboxEntry).not.toHaveBeenCalled();
    await act(async () => { useUI.getState().closeConfirm(false); });
    expect(mockConfirmInboxEntry).not.toHaveBeenCalled();

    await act(async () => { confirm.click(); });
    await act(async () => { useUI.getState().closeConfirm(true); });
    expect(mockConfirmInboxEntry).toHaveBeenCalledTimes(1);
  });

  it('InboxPage 分流略過（非交易 / 重複 / 這次不記）呼叫 skipInboxEntry 並移除項目', async () => {
    const entry = makeEntry({ item: { ...makeEntry().item, id: 202 } });
    mockLoadInbox.mockResolvedValue([entry]);

    const { default: InboxPage } = await import('@/features/inbox/InboxPage');
    await act(async () => {
      root!.render(React.createElement(MemoryRouter, null, React.createElement(InboxPage)));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    const moreBtn = findButton(host, '⋯');
    expect(moreBtn).toBeTruthy();
    await act(async () => {
      moreBtn!.click();
    });

    const skipToggle = findButton(host, '略過');
    expect(skipToggle).toBeTruthy();
    await act(async () => {
      skipToggle!.click();
    });

    const nonTxBtn = findButton(document.body, '非交易');
    const dupBtn = findButton(document.body, '重複');
    const ignoreBtn = findButton(document.body, '這次不記');
    expect(nonTxBtn).toBeTruthy();
    expect(dupBtn).toBeTruthy();
    expect(ignoreBtn).toBeTruthy();

    await act(async () => {
      nonTxBtn!.click();
    });
    expect(mockSkipInboxEntry).toHaveBeenCalledWith(expect.objectContaining({ item: expect.objectContaining({ id: 202 }) }), 'non_tx');
  });

  it('首頁顯示待處理入口，收件匣透過共用的自動化入口建立觀察期規則', async () => {
    const entry = makeEntry({ item: { ...makeEntry().item, id: 303 } });
    mockLoadInbox.mockResolvedValue([entry]);

    const { default: HomeInbox } = await import('@/features/home/HomeInbox');
    await act(async () => {
      root!.render(React.createElement(MemoryRouter, null, React.createElement(HomeInbox)));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(host.textContent).toContain('收件匣有 1 筆待處理');
    expect(host.textContent).not.toContain('信心 高');

    const { default: InboxPage } = await import('@/features/inbox/InboxPage');
    await act(async () => {
      root!.render(React.createElement(MemoryRouter, null, React.createElement(InboxPage)));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    const moreBtn = findButton(host, '⋯');
    expect(moreBtn).toBeTruthy();
    await act(async () => {
      moreBtn!.click();
    });

    expect(findButton(host, '編輯')?.textContent).toBe('編輯');
    expect(findButton(host, '加入白名單')).toBeUndefined();
    const automationBtn = findButton(host, '自動化');
    expect(automationBtn).toBeTruthy();
    await act(async () => { automationBtn!.click(); });
    expect(findButton(document.body, '加入白名單')).toBeTruthy();
    const scopeBtn = findButton(document.body, '建立規則');
    expect(scopeBtn).toBeTruthy();
    await act(async () => {
      scopeBtn!.click();
    });

    // Sheet mounts to document.body via portal
    expect(document.body.textContent).toContain('只此商家');
    expect(document.body.textContent).toContain('此卡＋此商家');
    expect(document.body.textContent).toContain('此來源');
    expect(document.body.textContent).toContain('此金額區間');

    const cardMerchantBtn = findButton(document.body, '此卡＋此商家');
    expect(cardMerchantBtn).toBeTruthy();
    await act(async () => {
      cardMerchantBtn!.click();
    });

    const createBtn = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent === '建立');
    expect(createBtn).toBeTruthy();
    await act(async () => {
      createBtn!.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    const rules = await db.rules.toArray();
    expect(rules.length).toBe(1);
    expect(rules[0].status).toBe('shadow');
    expect(rules[0].card).toBe('玉山 Unicard');
    expect(rules[0].merchantAlias).toBe('星巴克');
  });

  it('封鎖先選條件並顯示符合則數，確認後只儲存選定的條件', async () => {
    const second = makeEntry({ item: { ...makeEntry().item, id: 102, card: '其他銀行' } });
    mockLoadInbox.mockResolvedValue([makeEntry(), second]);
    const { default: InboxPage } = await import('@/features/inbox/InboxPage');
    await act(async () => { root!.render(React.createElement(MemoryRouter, null, React.createElement(InboxPage))); });
    await act(async () => { findButton(host, '⋯')!.click(); });
    await act(async () => { findButton(host, '封鎖')!.click(); });
    expect(document.body.textContent).toContain('目前符合 1 則');
    expect(useSettings.getState().inbox.blockRules ?? []).toEqual([]);

    await act(async () => { findButton(document.body, '通知含關鍵字')!.click(); });
    expect(findButton(document.body, '確認封鎖')!.disabled).toBe(true);
    await act(async () => { findButton(document.body, '同一商家')!.click(); });
    expect(document.body.textContent).toContain('目前符合 2 則');
    await act(async () => {
      findButton(document.body, '確認封鎖')!.click();
      await vi.waitFor(() => expect(useSettings.getState().inbox.blockRules).toBeDefined());
    });
    expect(useSettings.getState().inbox.blockRules).toEqual([{ field: 'merchant', value: '星巴克' }]);
  });

  it('RulesPage 規則清單可顯示狀態與信心並手動升為啟用；可切換至規則模擬器（含 Dry-run）與規則健康', async () => {
    const now = Date.now();
    const today = todayKey();
    await db.rules.put({
      id: 'rule-shadow',
      keyword: '星巴克',
      match: 'contains',
      kind: 'expense',
      categoryId: 'exp-drink',
      accountId: 'acc-esun',
      priority: 50,
      enabled: true,
      hits: 0,
      status: 'shadow',
      stats: {
        shown: 3,
        autoBooked: 0,
        cleanAccepted: 2,
        editedCategory: 0,
        editedAccount: 0,
        editedAmount: 0,
        rejected: 0,
      },
      createdAt: now,
      updatedAt: now,
    });
    await db.rules.put({
      id: 'rule-active',
      keyword: '全聯',
      match: 'contains',
      kind: 'expense',
      categoryId: 'exp-food',
      priority: 50,
      enabled: true,
      hits: 2,
      status: 'active',
      createdAt: now,
      updatedAt: now,
    });
    await db.transactions.put({
      id: 'tx-hist-1',
      type: 'expense',
      accountId: 'acc-cash',
      categoryId: 'exp-other_exp',
      amountMinor: 12000,
      currency: 'TWD',
      accountAmountMinor: 12000,
      baseAmountMinor: 12000,
      date: today,
      ts: now,
      note: '全聯福利中心',
      merchant: '全聯',
      tagIds: [],
      attachmentIds: [],
      createdAt: now,
      updatedAt: now,
    });
    await db.auto_decisions.put({
      id: 'dec-health-1',
      ts: now,
      source: 'notify',
      outcome: 'auto_booked',
      rawHash: 'abc',
      snippet: '全聯 120',
      matchedRuleId: 'rule-active',
      confidence: 0.9,
      confidenceLevel: 'high',
    });
    await db.feedback_signals.put({
      id: 'sig-health-1',
      ts: now,
      decisionId: 'dec-health-1',
      ruleId: 'rule-active',
      signalType: 'edit_field',
      field: 'category',
      weight: 1,
    });

    const { default: RulesPage } = await import('@/features/settings/RulesPage');
    await act(async () => {
      root!.render(React.createElement(MemoryRouter, null, React.createElement(RulesPage)));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(host.textContent).toContain('觀察期');
    expect(host.textContent).toContain('啟用中');
    expect(host.textContent).toContain('信心');

    // Toggle shadow -> active
    const promoteBtn = findButton(host, '升為啟用');
    expect(promoteBtn).toBeTruthy();
    await act(async () => {
      promoteBtn!.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    const promoted = await db.rules.get('rule-shadow');
    expect(promoted?.status).toBe('active');

    // Switch to 規則模擬器
    const simTab = findButton(host, '規則模擬器');
    expect(simTab).toBeTruthy();
    await act(async () => {
      simTab!.click();
    });

    const textInput = host.querySelector('input[placeholder*="全聯"]') as HTMLInputElement;
    expect(textInput).toBeTruthy();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(textInput, '於 全聯 消費 NT$200');
      textInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const runSimBtn = findButton(host, '執行模擬預覽');
    expect(runSimBtn).toBeTruthy();
    await act(async () => {
      runSimBtn!.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    const result = host.querySelector('[data-testid="simulator-preview-result"]');
    expect(result?.textContent).toContain('餐飲');
    expect(result?.textContent).toContain('待確認');
    expect(result?.querySelector('[data-testid="simulator-disposition-reason"]')?.textContent).toBeTruthy();
    expect(result?.querySelector('[data-testid="applied-rule-fields"]')?.textContent).toContain('分類規則');

    const dryRunBtn = findButton(host, '近 90 天歷史資料 Dry-run');
    expect(dryRunBtn).toBeTruthy();
    await act(async () => {
      dryRunBtn!.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    const dryText = host.querySelector('[data-testid="dryrun-result"]')?.textContent ?? '';
    expect(dryText).toContain('共掃描 1 筆近 90 天帳目，有 1 筆分類或帳戶會受影響');
    expect(dryText).toContain('其他支出 → 餐飲');

    // Verify dry-run is read-only
    const txAfter = await db.transactions.get('tx-hist-1');
    expect(txAfter?.categoryId).toBe('exp-other_exp');

    // Switch to 規則健康
    const healthTab = findButton(host, '規則健康');
    expect(healthTab).toBeTruthy();
    await act(async () => {
      healthTab!.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });

    expect(host.querySelector('[data-testid="north-star-card"]')?.textContent).toContain('未修正自動入帳率');
    expect(host.textContent).toContain('最常被改的規則');

    const healthTabEl = host.querySelector('[data-testid="rules-health-tab"]')!;
    const pauseBtn = findButton(healthTabEl, '暫停');
    expect(pauseBtn).toBeTruthy();
    await act(async () => {
      pauseBtn!.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    const pausedRule = await db.rules.get('rule-active');
    expect(pausedRule?.status).toBe('paused');
    expect(pausedRule?.enabled).toBe(false);
  });
});
