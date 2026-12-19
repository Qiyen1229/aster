// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { db } from '@/db/schema';
import { useSettings } from '@/stores/settings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockReadCachedAiInsights = vi.fn();
const mockAiInsights = vi.fn();

vi.mock('@/services/ai', async (orig) => ({
  ...(await orig<typeof import('@/services/ai')>()),
  readCachedAiInsights: (...args: unknown[]) => mockReadCachedAiInsights(...args),
  aiInsights: (...args: unknown[]) => mockAiInsights(...args),
}));

vi.mock('@/services/summary', async (orig) => ({
  ...(await orig<typeof import('@/services/summary')>()),
  loadSummary: vi.fn(async () => ({
    expense: 5000,
    income: 10000,
    prevExpense: 0,
    prevIncome: 0,
    changePct: null,
    count: 1,
    noSpendDays: 0,
    elapsedDays: 19,
    dailyAvg: 263,
    categories: [],
    biggest: null,
  })),
}));

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('AiInsightsCard（方案 A：快取直顯，未命中點擊才呼叫 API）', () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(async () => {
    await db.delete();
    await db.open();
    mockReadCachedAiInsights.mockReset();
    mockAiInsights.mockReset();
    useSettings.setState((s) => ({
      ...s,
      baseCurrency: 'TWD',
      ai: { ...s.ai, enabled: true, allowData: true },
    }));
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => { root?.unmount(); });
    host?.remove();
  });

  it('快取未命中時不自動呼叫 aiInsights，點擊「請 Cilo 解讀」才觸發', async () => {
    mockReadCachedAiInsights.mockResolvedValue(null);
    mockAiInsights.mockResolvedValue({
      value: { headline: '本月收支穩健', points: ['結餘 50 元'], suggestion: '保持紀錄' },
      cached: false,
      quota: { daily: { used: 1, limit: 30, remaining: 29 }, weekly: { used: 1, limit: 120, remaining: 119 }, monthly: { used: 1, limit: 400, remaining: 399 } },
    });

    const { AiInsightsCard } = await import('@/features/ai/AiExplain');
    await act(async () => {
      root!.render(
        <MemoryRouter>
          <AiInsightsCard unit="month" anchor="2026-12-01" />
        </MemoryRouter>,
      );
      await flush();
      await flush();
    });

    expect(mockReadCachedAiInsights).toHaveBeenCalledTimes(1);
    expect(mockAiInsights).not.toHaveBeenCalled();

    const btn = Array.from(host.querySelectorAll<HTMLButtonElement>('button'))
      .find((b) => b.textContent?.trim() === '請 Cilo 解讀');
    expect(btn).toBeDefined();

    await act(async () => {
      btn!.click();
      await flush();
      await flush();
    });

    expect(mockAiInsights).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('本月收支穩健');
    expect(host.textContent).toContain('Cilo 額度剩 29 次');
  });

  it('快取命中時自動顯示既有結果且不呼叫 aiInsights', async () => {
    mockReadCachedAiInsights.mockResolvedValue({
      value: { headline: '快取解讀標題', points: ['重點一'] },
      cached: true,
    });

    const { AiInsightsCard } = await import('@/features/ai/AiExplain');
    await act(async () => {
      root!.render(
        <MemoryRouter>
          <AiInsightsCard unit="month" anchor="2026-12-01" />
        </MemoryRouter>,
      );
      await flush();
      await flush();
    });

    expect(mockReadCachedAiInsights).toHaveBeenCalledTimes(1);
    expect(mockAiInsights).not.toHaveBeenCalled();
    expect(host.textContent).toContain('快取解讀標題');
    expect(host.textContent).toContain('使用先前的分析結果（未扣額度）');
  });
});
