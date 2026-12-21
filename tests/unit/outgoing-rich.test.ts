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
});
