// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/db/schema';
import type { Market, Stock } from '@/db/types';
import { addTrade, deleteTrade, ensureStock, updateTrade } from '@/db/repo/invest';
import {
  exchangeDate,
  isLegacyUnsupportedMarket,
  isSupportedMarket,
  marketGroup,
  marketState,
} from '@/domain/invest/market-hours';
import { PROVIDERS } from '@/services/quotes/providers';
import { fetchHistory, refreshQuotes } from '@/services/quotes/registry';

const makeHKStock = (id = 'hk-0700'): Stock => ({
  id,
  market: 'HK' as Market,
  symbol: '0700',
  name: '騰訊控股',
  currency: 'HKD',
  assetType: 'stock',
  lotSize: 100,
  createdAt: 1,
  updatedAt: 1,
});

describe('HK 舊版資料相容與優雅降級', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(async () => {
    await db.delete();
    await db.open();
    vi.stubGlobal('navigator', { ...navigator, onLine: true });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('market-hours 正確識別不支援市場且不誤分類為台股', () => {
    expect(isSupportedMarket('TWSE')).toBe(true);
    expect(isSupportedMarket('TPEX')).toBe(true);
    expect(isSupportedMarket('EMERGING')).toBe(true);
    expect(isSupportedMarket('US')).toBe(true);
    expect(isSupportedMarket('HK')).toBe(false);
    expect(isSupportedMarket('JP')).toBe(false);

    expect(isLegacyUnsupportedMarket('HK')).toBe(true);
    expect(isLegacyUnsupportedMarket('TWSE')).toBe(false);

    expect(marketGroup('HK')).toBe('UNSUPPORTED');
    expect(marketGroup('UNKNOWN')).toBe('UNSUPPORTED');
    expect(marketGroup('TWSE')).toBe('TW');
    expect(marketGroup('EMERGING')).toBe('TW');
    expect(marketGroup('US')).toBe('US');

    expect(marketState('HK', new Date('2026-10-12T02:00:00Z'))).toBe('closed');
    // 2026-10-11 16:30 UTC = 2026-10-12 00:30 HKT
    expect(exchangeDate('HK', new Date('2026-10-11T16:30:00Z'))).toBe('2026-10-12');
    expect(exchangeDate('UNKNOWN', new Date('2026-10-12T02:00:00Z'))).toBe('2026-10-12');
  });

  it('refreshQuotes 與 fetchHistory 跳過 HK／不支援市場，不打任何外部 API', async () => {
    const fetchMock = vi.fn(() => {
      throw new Error('不應發出報價請求');
    });
    globalThis.fetch = fetchMock;

    const hk = makeHKStock();
    await db.stocks.put(hk);
    await db.price_history.put({ stockId: hk.id, date: '2026-10-01', closeDec: '420' });

    const r = await refreshQuotes([hk]);
    expect(r.updated).toBe(0);
    expect(r.failed).toEqual([]);
    expect(r.errors).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();

    const hist = await fetchHistory(hk, '3m');
    expect(hist.offline).toBe(true);
    expect(hist.source).toBe('快取');
    expect(hist.bars).toEqual([{ t: Date.parse('2026-10-01'), date: '2026-10-01', close: 420 }]);
    expect(fetchMock).not.toHaveBeenCalled();

    // 直接呼叫 provider 也不會發出請求
    const yahoo = PROVIDERS.find((p) => p.id === 'yahoo')!;
    const finmind = PROVIDERS.find((p) => p.id === 'finmind')!;
    expect(await yahoo.quote([{ market: 'HK' as Market, symbol: '0700' }])).toEqual([]);
    expect(await yahoo.history!({ market: 'HK' as Market, symbol: '0700' }, '3m')).toEqual([]);
    expect(await finmind.history!({ market: 'HK' as Market, symbol: '0700' }, '3m')).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('repo/invest 拒絕在 HK 舊標的執行新增／編輯交易，但保留讀取與刪除', async () => {
    const hk = makeHKStock();
    await db.stocks.put(hk);
    await db.stock_trades.put({
      id: 'hk-trade-1',
      stockId: hk.id,
      accountId: 'acc-1',
      type: 'buy',
      date: '2026-01-10',
      ts: 1,
      sharesDec: '100',
      priceDec: '400',
      feeMinor: 0,
      taxMinor: 0,
      fxRateDec: '4',
      isDCA: false,
      syncToLedger: false,
      note: '歷史買進',
      createdAt: 1,
      updatedAt: 1,
    });

    await expect(
      ensureStock({ market: 'HK' as Market, symbol: '0700', name: '騰訊', currency: 'HKD', assetType: 'stock' }),
    ).rejects.toThrow(/港股已停止支援/);

    await expect(
      addTrade({
        stockId: hk.id,
        accountId: 'acc-1',
        type: 'buy',
        date: '2026-10-01',
        ts: 2,
        sharesDec: '100',
        priceDec: '420',
        feeMinor: 0,
        taxMinor: 0,
        fxRateDec: '4',
        isDCA: false,
        syncToLedger: false,
        note: '',
      }),
    ).rejects.toThrow(/港股已停止支援/);

    await expect(
      updateTrade('hk-trade-1', {
        stockId: hk.id,
        accountId: 'acc-1',
        type: 'buy',
        date: '2026-10-01',
        ts: 2,
        sharesDec: '200',
        priceDec: '420',
        feeMinor: 0,
        taxMinor: 0,
        fxRateDec: '4',
        isDCA: false,
        syncToLedger: false,
        note: '',
      }),
    ).rejects.toThrow(/港股已停止支援/);

    // 歷史讀取與刪除照常運作
    expect((await db.stock_trades.get('hk-trade-1'))?.deletedAt).toBeFalsy();
    await deleteTrade('hk-trade-1');
    expect((await db.stock_trades.get('hk-trade-1'))?.deletedAt).toBeTruthy();
  });
});
