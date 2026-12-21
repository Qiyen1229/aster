/**
 * 可插拔報價資料源。每個資料源實作 QuoteProvider；registry 依使用者設定的優先順序呼叫並自動 fallback。
 *
 * 台股：twse-mis（即時）→ twse-openapi／tpex-openapi（收盤）→ finmind（日資料）→ yahoo
 * 美股：yahoo → finnhub → twelvedata → alphavantage（後三者需自備免費 API Key）
 */
import Decimal from 'decimal.js';
import type { Market } from '@/db/types';
import { useSettings } from '@/stores/settings';
import { getJson } from './http';
import { isSupportedMarket, TW_HOLIDAYS } from '@/domain/invest/market-hours';

export interface StockRef { market: Market; symbol: string }
export interface Quote {
  market: Market;
  symbol: string;
  priceDec: string;
  prevCloseDec: string;
  openDec?: string;
  highDec?: string;
  lowDec?: string;
  volume?: number;
  marketTime: number;
  source: string;
  name?: string;
}
export interface Bar { t: number; date: string; close: number }
export type HistoryRange = '1d' | '1w' | '1m' | '3m' | '1y' | 'all';

export interface QuoteProvider {
  id: string;
  label: string;
  group: 'TW' | 'US' | 'ALL';
  keyName?: 'finnhub' | 'twelvedata' | 'alphavantage' | 'finmind';
  quote(refs: StockRef[]): Promise<Quote[]>;
  history?(ref: StockRef, range: HistoryRange): Promise<Bar[]>;
}

const num = (v: unknown): string | null => {
  if (v === null || v === undefined) return null;
  const s = String(v).replace(/,/g, '').trim();
  if (!s || s === '-' || s === '--' || isNaN(Number(s))) return null;
  return new Decimal(s).toString();
};
const posNum = (v: unknown): string | null => {
  const n = num(v);
  return n && Number(n) > 0 ? n : null;
};
const isTW = (m: Market) => m === 'TWSE' || m === 'TPEX' || m === 'EMERGING';
const keys = () => useSettings.getState().quote.keys;
/** 本地日期（FinMind 查詢起日用） */
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Unix 秒 → 交易所當地日期（offset 為交易所 UTC 偏移秒數，Yahoo meta.gmtoffset） */
export function exchangeDateOf(unixSec: number, offsetSec: number): string {
  return new Date((unixSec + offsetSec) * 1000).toISOString().slice(0, 10);
}

/** Yahoo 代號：台股上市 2330.TW、上櫃／興櫃 6488.TWO */
export function yahooSymbol(r: StockRef): string {
  if (r.market === 'TWSE') return `${r.symbol}.TW`;
  if (r.market === 'TPEX' || r.market === 'EMERGING') return `${r.symbol}.TWO`;
  return r.symbol.toUpperCase();
}

/**
 * 證交所 MIS 一檔的「最新價」。
 * z＝最近一筆成交價，但該秒沒有成交（含收盤那一刻）時是 '-'；這時真正的最後成交價在 trade.z（或 pz）。
 * 以前直接退到「最佳買價」，所以畫面上的價格會比實際成交價低一檔，而且收盤後就一直停在那個錯的價格。
 * 順序：z → trade.z → pz → 最佳買賣價中間值 → 最佳買價 → 昨收。
 */
export function misPrice(m: { z?: unknown; pz?: unknown; trade?: { z?: unknown }; a?: unknown; b?: unknown; y?: unknown }): string | null {
  const first = (v: unknown) => num(String(v ?? '').split('_')[0]);
  const bid = first(m.b), ask = first(m.a);
  const mid = bid && ask && Number(bid) > 0 && Number(ask) > 0 ? new Decimal(bid).plus(ask).div(2).toString() : null;
  return num(m.z) ?? num(m.trade?.z) ?? num(m.pz) ?? mid ?? (bid && Number(bid) > 0 ? bid : null) ?? num(m.y);
}

// ───── 證交所即時（mis.twse.com.tw）─────
const twseMis: QuoteProvider = {
  id: 'twse-mis', label: '證交所即時（MIS）', group: 'TW',
  async quote(refs) {
    const tw = refs.filter((r) => r.market === 'TWSE' || r.market === 'TPEX');
    const out: Quote[] = [];
    for (let i = 0; i < tw.length; i += 40) {
      const chunk = tw.slice(i, i + 40);
      const exCh = chunk.map((r) => `${r.market === 'TPEX' ? 'otc' : 'tse'}_${r.symbol}.tw`).join('|');
      const j = await getJson(`https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=${encodeURIComponent(exCh)}&json=1&delay=0&_=${Date.now()}`);
      for (const m of j.msgArray ?? []) {
        const prev = num(m.y);
        const price = misPrice(m);
        if (!price || !prev) continue;
        out.push({
          market: m.ex === 'otc' ? 'TPEX' : 'TWSE', symbol: m.c, name: m.n, priceDec: price, prevCloseDec: prev,
          openDec: num(m.o) ?? undefined, highDec: num(m.h) ?? undefined, lowDec: num(m.l) ?? undefined,
          volume: m.v ? Number(m.v) * 1000 : undefined, marketTime: Number(m.tlong) || Date.now(), source: 'twse-mis',
        });
      }
    }
    return out;
  },
};

function parseTwClock(rawTime?: unknown): string {
  if (typeof rawTime === 'string') {
    const digits = rawTime.replace(/\D/g, '');
    if (digits.length === 6) {
      const hh = Number(digits.slice(0, 2));
      const mm = Number(digits.slice(2, 4));
      const ss = Number(digits.slice(4, 6));
      if (hh >= 0 && hh < 24 && mm >= 0 && mm < 60 && ss >= 0 && ss < 60) {
        return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
      }
    }
  }
  return '13:30:00';
}

export function parseTwMarketTime(rawDate?: unknown, rawTime?: unknown): number {
  const clock = parseTwClock(rawTime);
  if (typeof rawDate === 'string' && rawDate.trim()) {
    const s = rawDate.trim();
    const m = s.match(/^(\d{2,4})[/-](\d{1,2})[/-](\d{1,2})$/);
    if (m) {
      let yr = Number(m[1]);
      if (yr < 1900) yr += 1911;
      const mo = m[2].padStart(2, '0');
      const da = m[3].padStart(2, '0');
      const ts = Date.parse(`${yr}-${mo}-${da}T${clock}+08:00`);
      if (!Number.isNaN(ts)) return ts;
    }
    const digits = s.replace(/\D/g, '');
    if (digits.length === 7) {
      const yr = Number(digits.slice(0, 3)) + 1911;
      const mo = digits.slice(3, 5);
      const da = digits.slice(5, 7);
      const ts = Date.parse(`${yr}-${mo}-${da}T${clock}+08:00`);
      if (!Number.isNaN(ts)) return ts;
    } else if (digits.length === 8) {
      const yr = Number(digits.slice(0, 4));
      const mo = digits.slice(4, 6);
      const da = digits.slice(6, 8);
      const ts = Date.parse(`${yr}-${mo}-${da}T${clock}+08:00`);
      if (!Number.isNaN(ts)) return ts;
    }
  }
  const now = new Date();
  const utc = now.getTime() + now.getTimezoneOffset() * 60000;
  const twNow = new Date(utc + 8 * 3600000);
  twNow.setDate(twNow.getDate() - 1);
  for (let i = 0; i < 14; i++) {
    const yr = twNow.getFullYear();
    const mo = String(twNow.getMonth() + 1).padStart(2, '0');
    const da = String(twNow.getDate()).padStart(2, '0');
    const key = `${yr}-${mo}-${da}`;
    if (twNow.getDay() !== 0 && twNow.getDay() !== 6 && !TW_HOLIDAYS.has(key)) {
      return Date.parse(`${key}T13:30:00+08:00`);
    }
    twNow.setDate(twNow.getDate() - 1);
  }
  const fallbackKey = `${twNow.getFullYear()}-${String(twNow.getMonth() + 1).padStart(2, '0')}-${String(twNow.getDate()).padStart(2, '0')}`;
  return Date.parse(`${fallbackKey}T13:30:00+08:00`);
}

// ───── 證交所／櫃買 OpenAPI（每日收盤）─────
const twseOpenApi: QuoteProvider = {
  id: 'twse-openapi', label: '證交所／櫃買 OpenAPI（收盤）', group: 'TW',
  async quote(refs) {
    const out: Quote[] = [];
    const want = new Set(refs.map((r) => r.symbol));
    let firstErr: unknown = null;
    if (refs.some((r) => r.market === 'TWSE')) {
      try {
        const list = await getJson<any[]>('https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL');
        for (const x of list) {
          if (!want.has(x.Code)) continue;
          const close = num(x.ClosingPrice);
          const chg = num(x.Change) ?? '0';
          if (!close) continue;
          out.push({
            market: 'TWSE', symbol: x.Code, name: x.Name, priceDec: close, prevCloseDec: new Decimal(close).minus(chg).toString(),
            openDec: num(x.OpeningPrice) ?? undefined, highDec: num(x.HighestPrice) ?? undefined, lowDec: num(x.LowestPrice) ?? undefined,
            volume: Number(x.TradeVolume) || undefined, marketTime: parseTwMarketTime(x.Date), source: 'twse-openapi',
          });
        }
      } catch (e) { firstErr ??= e; }
    }
    if (refs.some((r) => r.market === 'TPEX')) {
      try {
        const list = await getJson<any[]>('https://www.tpex.org.tw/openapi/v1/tpex_mainboard_daily_close_quotes');
        for (const x of list) {
          if (!want.has(x.SecuritiesCompanyCode)) continue;
          const close = num(x.Close);
          const chg = num(x.Change) ?? '0';
          if (!close) continue;
          out.push({
            market: 'TPEX', symbol: x.SecuritiesCompanyCode, name: x.CompanyName, priceDec: close,
            prevCloseDec: new Decimal(close).minus(chg).toString(), openDec: num(x.Open) ?? undefined,
            highDec: num(x.High) ?? undefined, lowDec: num(x.Low) ?? undefined, marketTime: parseTwMarketTime(x.Date), source: 'tpex-openapi',
          });
        }
      } catch (e) { firstErr ??= e; }
    }
    if (refs.some((r) => r.market === 'EMERGING')) {
      try {
        const list = await getJson<any[]>('https://www.tpex.org.tw/openapi/v1/tpex_esb_latest_statistics');
        for (const x of list) {
          if (!want.has(x.SecuritiesCompanyCode)) continue;
          const latest = posNum(x.LatestPrice);
          const avg = posNum(x.Average);
          const prevAvg = posNum(x.PreviousAveragePrice);
          const price = latest ?? avg ?? prevAvg;
          if (!price) continue;
          const prev = prevAvg ?? price;
          const source = latest ? 'tpex-esb-openapi' : avg ? 'tpex-esb-avg' : 'tpex-esb-prev';
          out.push({
            market: 'EMERGING', symbol: x.SecuritiesCompanyCode, name: x.CompanyName, priceDec: price,
            prevCloseDec: prev, highDec: posNum(x.Highest) ?? undefined, lowDec: posNum(x.Lowest) ?? undefined,
            volume: Number(x.TransactionVolume) || undefined, marketTime: parseTwMarketTime(x.Date, x.Time), source,
          });
        }
      } catch (e) { firstErr ??= e; }
    }
    if (!out.length && firstErr) throw firstErr;
    return out;
  },
};

// ───── FinMind ─────
const finmind: QuoteProvider = {
  id: 'finmind', label: 'FinMind', group: 'TW', keyName: 'finmind',
  async quote(refs) {
    const out: Quote[] = [];
    const start = ymd(new Date(Date.now() - 14 * 86400000));
    for (const r of refs.filter((x) => isTW(x.market))) {
      const token = keys().finmind ? `&token=${encodeURIComponent(keys().finmind)}` : '';
      const j = await getJson(`https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockPrice&data_id=${r.symbol}&start_date=${start}${token}`);
      const d = (j.data ?? []) as any[];
      if (d.length < 1) continue;
      const last = d[d.length - 1];
      const prev = d.length > 1 ? d[d.length - 2].close : last.close - (last.spread ?? 0);
      out.push({
        market: r.market, symbol: r.symbol, priceDec: String(last.close), prevCloseDec: String(prev),
        openDec: String(last.open), highDec: String(last.max), lowDec: String(last.min), volume: last.Trading_Volume,
        marketTime: Date.parse(`${last.date}T13:30:00+08:00`), source: 'finmind',
      });
    }
    return out;
  },
  async history(r, range) {
    if (!isTW(r.market)) return [];
    const days = { '1d': 5, '1w': 10, '1m': 35, '3m': 100, '1y': 370, all: 3650 }[range];
    const token = keys().finmind ? `&token=${encodeURIComponent(keys().finmind)}` : '';
    const j = await getJson(`https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockPrice&data_id=${r.symbol}&start_date=${ymd(new Date(Date.now() - days * 86400000))}${token}`);
    return (j.data ?? [])
      .filter((x: any) => typeof x?.close === 'number' && Number.isFinite(x.close) && typeof x?.date === 'string')
      .map((x: any) => ({ t: Date.parse(x.date), date: x.date, close: x.close }));
  },
};

// ───── Yahoo Finance（非官方）─────
const YAHOO_RANGE: Record<HistoryRange, [string, string]> = {
  '1d': ['1d', '5m'], '1w': ['5d', '30m'], '1m': ['1mo', '1d'], '3m': ['3mo', '1d'], '1y': ['1y', '1d'], all: ['max', '1wk'],
};
const yahoo: QuoteProvider = {
  id: 'yahoo', label: 'Yahoo Finance', group: 'ALL',
  async quote(refs) {
    const out: Quote[] = [];
    for (const r of refs.filter((x) => isSupportedMarket(x.market))) {
      const j = await getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol(r))}?range=5d&interval=1d`);
      const meta = j.chart?.result?.[0]?.meta;
      if (!meta?.regularMarketPrice) continue;
      const closes: number[] = (j.chart.result[0].indicators?.quote?.[0]?.close ?? []).filter((x: number | null) => x != null);
      // 5 日日線的倒數第二根即前一交易日收盤
      const prev = closes.length >= 2 ? closes[closes.length - 2] : meta.chartPreviousClose ?? meta.previousClose;
      out.push({
        market: r.market, symbol: r.symbol, name: meta.shortName ?? meta.longName, priceDec: String(meta.regularMarketPrice),
        prevCloseDec: String(prev ?? meta.regularMarketPrice), highDec: meta.regularMarketDayHigh ? String(meta.regularMarketDayHigh) : undefined,
        lowDec: meta.regularMarketDayLow ? String(meta.regularMarketDayLow) : undefined, volume: meta.regularMarketVolume,
        marketTime: (meta.regularMarketTime ?? Date.now() / 1000) * 1000, source: 'yahoo',
      });
    }
    return out;
  },
  async history(r, range) {
    if (!isSupportedMarket(r.market)) return [];
    const [rg, iv] = YAHOO_RANGE[range];
    const j = await getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol(r))}?range=${rg}&interval=${iv}`);
    const res = j.chart?.result?.[0];
    if (!res) return [];
    const ts: number[] = res.timestamp ?? [];
    const close: (number | null)[] = res.indicators?.quote?.[0]?.close ?? [];
    // 以「交易所當地時區」換算日期（例：台股週線時間戳為台北 00:00 = UTC 前一天 16:00），與使用者所在時區無關
    const offset = Number(res.meta?.gmtoffset ?? 0);
    return ts.map((t, i) => ({ t: t * 1000, date: exchangeDateOf(t, offset), close: close[i] as number }))
      .filter((b) => b.close != null);
  },
};

// ───── Finnhub（需 Key，支援 CORS）─────
const finnhub: QuoteProvider = {
  id: 'finnhub', label: 'Finnhub', group: 'US', keyName: 'finnhub',
  async quote(refs) {
    const k = keys().finnhub;
    if (!k) return [];
    const out: Quote[] = [];
    for (const r of refs.filter((x) => x.market === 'US')) {
      const j = await getJson(`https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(r.symbol)}&token=${encodeURIComponent(k)}`, { direct: true });
      const price = num(j.c);
      if (!price) continue;
      out.push({
        market: r.market, symbol: r.symbol, priceDec: price,
        prevCloseDec: num(j.pc) ?? price,
        openDec: num(j.o) ?? undefined, highDec: num(j.h) ?? undefined, lowDec: num(j.l) ?? undefined,
        marketTime: (Number(j.t) || Date.now() / 1000) * 1000, source: 'finnhub',
      });
    }
    return out;
  },
};

// ───── Twelve Data（需 Key）─────
const twelvedata: QuoteProvider = {
  id: 'twelvedata', label: 'Twelve Data', group: 'US', keyName: 'twelvedata',
  async quote(refs) {
    const k = keys().twelvedata;
    if (!k) return [];
    const out: Quote[] = [];
    for (const r of refs.filter((x) => x.market === 'US')) {
      const j = await getJson(`https://api.twelvedata.com/quote?symbol=${encodeURIComponent(r.symbol)}&apikey=${encodeURIComponent(k)}`, { direct: true });
      const close = num(j.close);
      if (!close) continue;
      out.push({
        market: r.market, symbol: r.symbol, name: j.name, priceDec: close,
        prevCloseDec: num(j.previous_close) ?? close,
        openDec: num(j.open) ?? undefined, highDec: num(j.high) ?? undefined, lowDec: num(j.low) ?? undefined,
        volume: Number(j.volume) || undefined, marketTime: (Number(j.timestamp) || Date.now() / 1000) * 1000, source: 'twelvedata',
      });
    }
    return out;
  },
};

// ───── Alpha Vantage（需 Key）─────
const alphavantage: QuoteProvider = {
  id: 'alphavantage', label: 'Alpha Vantage', group: 'US', keyName: 'alphavantage',
  async quote(refs) {
    const k = keys().alphavantage;
    if (!k) return [];
    const out: Quote[] = [];
    for (const r of refs.filter((x) => x.market === 'US')) {
      const j = await getJson(`https://www.alphavantage.co/query?function=GLOBAL_QUOTE&symbol=${encodeURIComponent(r.symbol)}&apikey=${encodeURIComponent(k)}`, { direct: true });
      const q = j['Global Quote'];
      if (!q?.['05. price']) continue;
      const p = num(q['05. price'])!;
      const prev = num(q['08. previous close']) ?? p;
      out.push({ market: r.market, symbol: r.symbol, priceDec: p, prevCloseDec: prev, marketTime: Date.parse(q['07. latest trading day']) || Date.now(), source: 'alphavantage' });
    }
    return out;
  },
};

export const PROVIDERS: QuoteProvider[] = [twseMis, twseOpenApi, finmind, yahoo, finnhub, twelvedata, alphavantage];
export const providerById = (id: string) => PROVIDERS.find((p) => p.id === id);
