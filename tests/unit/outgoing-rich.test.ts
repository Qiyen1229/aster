// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/db/schema';
import { DEFAULT_SETTINGS } from '@/db/repo/settings';
import { useSettings } from '@/stores/settings';
import { useSync } from '@/services/sync';

const apiMock = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({ channels: 1, sent: 1, failed: [] }));
vi.mock('@/services/api', () => ({
  api: (...args: unknown[]) => apiMock(...args),
}));
vi.mock('@/stores/auth', () => ({
  AUTH_ENABLED: true,
}));

describe('對外通道富卡片（LINE 週報／預算圖表與隱私保護）', () => {
  beforeEach(async () => {
    apiMock.mockClear();
    await db.delete();
    await db.open();
    await db.meta.put({ key: 'outgoingActive', value: true });
    useSettings.setState({ ...DEFAULT_SETTINGS, outgoingDetail: true } as never);
    useSync.setState({ e2ee: { enabled: false, unlocked: false } } as never);
  });

  it('emitFromReminder 送出結構化 event、subtitle、fields 與 bars（僅保留合法 hex 顏色）', async () => {
    const { emitFromReminder } = await import('@/services/outgoing');
    await emitFromReminder('insight', '📊 上週花了 $5,200', '比前一週少花 12%', '/reports/summary?unit=week', 'weekly:2026-12-21', {
      event: 'weekly',
      level: 'info',
      subtitle: '12/14～12/20・共 9 筆',
      fields: [['支出', '$5,200'], ['收入', '$12,000']],
      bars: [
        { label: '餐飲', value: '$3,000', pct: 58, color: '#FF9F0A' },
        { label: '交通', value: '$1,200', pct: 120, color: 'not-a-hex' },
      ],
    });
    expect(apiMock).toHaveBeenCalledTimes(1);
    const [path, opts] = apiMock.mock.calls[0] as unknown as [string, { method: string; body: Record<string, unknown> }];
    expect(path).toBe('/notify/event');
    expect(opts.body.event).toBe('weekly');
    expect(opts.body.subtitle).toBe('12/14～12/20・共 9 筆');
    expect(opts.body.fields).toEqual([['支出', '$5,200'], ['收入', '$12,000']]);
    expect(opts.body.bars).toEqual([
      { label: '餐飲', value: '$3,000', pct: 58, color: '#FF9F0A' },
      { label: '交通', value: '$1,200', pct: 100, color: '' },
    ]);
  });

  it('開啟 E2EE 且關閉 outgoingDetail 時，隱藏金額、fields、subtitle 與 bars', async () => {
    useSettings.setState({ ...DEFAULT_SETTINGS, outgoingDetail: false } as never);
    useSync.setState({ e2ee: { enabled: true, unlocked: true } } as never);
    const { emitFromReminder } = await import('@/services/outgoing');
    await emitFromReminder('insight', '📊 上週花了 $5,200', '敏感內文', '/reports/summary?unit=week', 'weekly:2026-12-21', {
      event: 'weekly',
      subtitle: '12/14～12/20',
      fields: [['支出', '$5,200']],
      bars: [{ label: '餐飲', value: '$3,000', pct: 58, color: '#FF9F0A' }],
    });
    const [, opts] = apiMock.mock.calls[0] as unknown as [string, { body: Record<string, unknown> }];
    expect(opts.body.title).toBe('週報出爐');
    expect(opts.body.body).toBe('點開 Aster 查看詳情');
    expect(opts.body.subtitle).toBeUndefined();
    expect(opts.body.fields).toBeUndefined();
    expect(opts.body.bars).toBeUndefined();
  });

  it('notify 在 system:false 且 outgoing.always=true 時仍轉送到對外通道', async () => {
    const { notify } = await import('@/services/notifications');
    await notify('📊 上週花了 $1,000', '摘要', '/reports/summary?unit=week', 'insight', 'weekly:2026-12-21', {
      system: false,
      outgoing: { event: 'weekly', always: true, fields: [['支出', '$1,000']] },
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(apiMock).toHaveBeenCalledTimes(1);
    const [, opts] = apiMock.mock.calls[0] as unknown as [string, { body: Record<string, unknown> }];
    expect(opts.body.event).toBe('weekly');
    expect(opts.body.fields).toEqual([['支出', '$1,000']]);
  });

  it('IA-1：Web Push 先寫入 db.reminders 後，notify 與 runReminderChecks 仍補送一次對外富卡片且不重複', async () => {
    const { addAccount } = await import('@/db/repo/accounts');
    const { addTransaction } = await import('@/db/repo/ledger');
    const { buildDefaultCategories } = await import('@/db/seed/categories');
    const { notify, runReminderChecks } = await import('@/services/notifications');
    const { summaryRange } = await import('@/services/summary');
    const { addDays, todayKey } = await import('@/domain/period');

    await db.categories.bulkAdd(buildDefaultCategories());
    const acc = await addAccount({
      name: '台新',
      type: 'bank',
      currency: 'TWD',
      initialBalanceMinor: 100_000,
      icon: 'bank',
      color: '#007AFF',
      includeInNetWorth: true,
      isLiability: false,
    });
    const today = todayKey();
    const curStart = summaryRange('week', today).range.start;
    const prevDate = addDays(curStart, -1);
    await addTransaction({
      type: 'expense',
      accountId: acc.id,
      categoryId: 'exp-food',
      amountMinor: 50_000,
      currency: 'TWD',
      date: prevDate,
      ts: Date.now(),
      note: '晚餐',
    });

    // 模擬背景推播先寫入 reminders（且已讀清除）
    const id = `weekly:${curStart}`;
    await db.reminders.put({
      id,
      kind: 'insight',
      refId: '/reports/summary?unit=week',
      dueAt: Date.now(),
      done: 1,
      cleared: 1,
      notifiedAt: Date.now(),
      title: '📊 上週摘要出爐',
      body: '點開看看',
    });

    useSettings.setState({
      ...DEFAULT_SETTINGS,
      outgoingDetail: true,
      notify: { ...DEFAULT_SETTINGS.notify, enabled: true, push: true, daily: false, weekly: true, monthly: false },
    } as never);

    const now = new Date(`${curStart}T10:00:00`);
    await runReminderChecks(now);
    await new Promise((r) => setTimeout(r, 40));
    expect(apiMock).toHaveBeenCalledTimes(1);
    const [, opts] = apiMock.mock.calls[0] as unknown as [string, { body: Record<string, unknown> }];
    expect(opts.body.event).toBe('weekly');
    expect(opts.body.fields).toBeTruthy();

    // 原有提醒狀態保留（不被覆寫）
    const rem = await db.reminders.get(id);
    expect(rem?.done).toBe(1);
    expect(rem?.cleared).toBe(1);

    // 再次開啟 App 檢查：不重複送出
    await runReminderChecks(now);
    await notify('📊 上週花了 $500', '重複', '/reports/summary?unit=week', 'insight', id, {
      system: false,
      outgoing: { event: 'weekly', always: true },
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(apiMock).toHaveBeenCalledTimes(1);
  });

  it('CL-1：emitFromReminder 依伺服器 schema 上限截斷欄位且不切斷 emoji', async () => {
    const { emitFromReminder } = await import('@/services/outgoing');
    const longEmojiTitle = '📊'.repeat(130);
    const longBody = '內'.repeat(1200);
    const longPath = '/x'.repeat(150);
    const longKey = 'k'.repeat(180);
    const longSub = 's'.repeat(160);
    const manyFields: [string, string][] = Array.from({ length: 12 }, (_, i) => [`欄位${i}_${'a'.repeat(40)}`, `值${'b'.repeat(120)}`]);
    const manyBars = [
      { label: '   ', value: '$1', pct: 10 },
      ...Array.from({ length: 7 }, (_, i) => ({ label: `類${i}_${'c'.repeat(35)}`, value: '$'.repeat(50), pct: 50, color: '#123456' })),
    ];

    await emitFromReminder('insight', longEmojiTitle, longBody, longPath, longKey, {
      event: 'weekly',
      subtitle: longSub,
      fields: manyFields,
      bars: manyBars,
    });

    expect(apiMock).toHaveBeenCalledTimes(1);
    const [, opts] = apiMock.mock.calls[0] as unknown as [string, { body: Record<string, unknown> }];
    expect(Array.from(opts.body.title as string)).toHaveLength(120);
    expect(Array.from(opts.body.body as string)).toHaveLength(1000);
    expect(Array.from(opts.body.path as string)).toHaveLength(200);
    expect(Array.from(opts.body.key as string)).toHaveLength(120);
    expect(Array.from(opts.body.subtitle as string)).toHaveLength(120);
    const fields = opts.body.fields as [string, string][];
    expect(fields).toHaveLength(10);
    expect(Array.from(fields[0][0])).toHaveLength(30);
    expect(Array.from(fields[0][1])).toHaveLength(100);
    const bars = opts.body.bars as { label: string; value: string }[];
    expect(bars).toHaveLength(6);
    expect(Array.from(bars[0].label)).toHaveLength(30);
    expect(Array.from(bars[0].value)).toHaveLength(40);
  });
});
