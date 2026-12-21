/**
 * 個股頁：現價與漲跌、市場狀態、走勢（1D/1W/1M/3M/1Y/ALL，標示平均成本）、持倉計算、
 * 「若今天賣出」扣除費稅後淨損益、成本／現價殖利率、交易與股利紀錄、手動輸入現價。
 */
import { Suspense, useEffect, useMemo, useState } from 'react';
import Decimal from 'decimal.js';
import { useNavigate, useParams } from 'react-router-dom';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '@/db/schema';
import type { Dividend, StockTrade } from '@/db/types';
import { deleteDividend, deleteTrade, restoreTrade } from '@/db/repo/invest';
import { isLegacyUnsupportedMarket, MARKET_STATE_LABEL, marketState } from '@/domain/invest/market-hours';
import { formatMoney } from '@/domain/money';
import { usePortfolio, fmtShares } from '@/services/portfolio';
import { fetchHistory, refreshQuotes, setManualPrice } from '@/services/quotes/registry';
import type { Bar, HistoryRange } from '@/services/quotes/providers';
import { useSettings } from '@/stores/settings';
import { ask, snackUndo, useUI } from '@/stores/ui';
import { Amount, EmptyState, Segmented, SkeletonRows } from '@/ui/controls';
import { Icon } from '@/ui/Icon';
import { Sheet } from '@/ui/Sheet';
import { SwipeRow } from '@/ui/SwipeRow';
import { chartTheme, useChartTheme } from '../reports/chart-theme';
import { MARKET_LABEL } from './StockSearch';
import { TradeSheet } from './TradeSheet';
import { DividendSheet } from './DividendsPage';
import { fmtXirr, pct, StaleBadge } from './InvestTab';
import { useScreenDetail } from '@/stores/screenContext';

import EChart from '../reports/LazyEChart';
const TYPE_LABEL: Record<StockTrade['type'], string> = { buy: '買進', sell: '賣出', stock_dividend: '配股', split: '分割' };

export default function StockDetailPage() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const base = useSettings((s) => s.baseCurrency);
  const stock = useLiveQuery(() => db.stocks.get(id), [id]);
  const price = useLiveQuery(() => db.price_cache.get(id), [id]);
  const trades = useLiveQuery(() => db.stock_trades.where('stockId').equals(id).filter((t) => !t.deletedAt).toArray(), [id]);
  const dividends = useLiveQuery(() => db.dividends.where('stockId').equals(id).toArray(), [id]);
  const pf = usePortfolio();
  const h = pf ? [...pf.holdings, ...pf.closed].find((x) => x.stock.id === id) : undefined;
  const [range, setRange] = useState<HistoryRange>('3m');
  const [hist, setHist] = useState<{ bars: Bar[]; source: string; offline: boolean } | null>(null);
  const [trade, setTrade] = useState<{ t?: StockTrade; type?: StockTrade['type'] } | null>(null);
  const [divOpen, setDivOpen] = useState(false);
  const [editDiv, setEditDiv] = useState<Dividend | undefined>();
  const [manual, setManual] = useState(false);
  const [mp, setMp] = useState('');
  const themeKey = useChartTheme();
  const t = chartTheme();

  useEffect(() => {
    if (!stock) return;
    let alive = true;
    setHist(null);
    fetchHistory(stock, range).then((r) => alive && setHist(r)).catch(() => alive && setHist({ bars: [], source: '', offline: true }));
    return () => { alive = false; };
  }, [stock?.id, range]); // eslint-disable-line react-hooks/exhaustive-deps

  const chartOption = useMemo(() => {
    const bars = (hist?.bars ?? []).filter((b) => Number.isFinite(b.close));
    if (!bars.length) return null;
    const up = bars[bars.length - 1].close >= bars[0].close;
    const color = up ? t.pos : t.neg;
    const avg = h && h.pos.shares.gt(0) ? h.pos.avgCost.toNumber() : null;
    return {
      grid: { left: 4, right: 4, top: 12, bottom: 4, containLabel: true },
      tooltip: { trigger: 'axis' },
      xAxis: { type: 'category', boundaryGap: false, data: bars.map((b) => (range === '1d' ? new Date(b.t).toTimeString().slice(0, 5) : b.date.slice(2).replace(/-/g, '/'))), axisLabel: { color: t.text3 }, axisLine: { lineStyle: { color: t.sep } } },
      yAxis: { type: 'value', scale: true, splitLine: { lineStyle: { color: t.sep, type: 'dashed' } }, axisLabel: { color: t.text3 } },
      series: [{
        type: 'line', smooth: true, symbol: 'none', data: bars.map((b) => +b.close.toFixed(4)), lineStyle: { color, width: 2 }, areaStyle: { color, opacity: 0.1 },
        markLine: avg ? { symbol: 'none', label: { formatter: `均價 ${avg.toFixed(2)}`, color: t.text2, position: 'insideEndTop' }, lineStyle: { color: t.text3, type: 'dashed' }, data: [{ yAxis: avg }] } : undefined,
      }],
    };
  }, [hist, h, range, themeKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!stock || isLegacyUnsupportedMarket(stock.market)) return;
    const tick = () => {
      if (document.visibilityState !== 'visible' || !navigator.onLine) return;
      void refreshQuotes([stock]).catch(() => undefined);
    };
    if (!price || Date.now() - price.marketTime > 60_000) tick();
    if (marketState(stock.market) !== 'open') return;
    const timer = window.setInterval(tick, 60_000);
    return () => window.clearInterval(timer);
  }, [stock?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // 讓 AI 對話知道你正在看哪一檔（在這裡說「買 1 張這檔」就會對到它）；只有代號、名稱與持有股數
  useScreenDetail(stock ? `個股頁：${stock.symbol} ${stock.name}（${stock.market}）${h && h.pos.shares.gt(0) ? `，目前持有 ${h.pos.shares.toString()} 股` : '，目前沒有持股'}` : null);
  if (stock === undefined) return <main className="page"><SkeletonRows /></main>;
  if (!stock) return <main className="page"><EmptyState emoji="🤔" title="找不到標的" action={<button className="btn small" onClick={() => navigate('/accounts?tab=invest')}>回投資</button>} /></main>;
  const unsupported = isLegacyUnsupportedMarket(stock.market);
  const st = marketState(stock.market);
  const chg = price ? Number(price.changeDec) : 0;
  const cur = stock.currency;
  const marketLabel = MARKET_LABEL[stock.market] ?? ((stock.market as string) === 'HK' ? '港股（已停用）' : stock.market);

  return (
    <main className="page">
      <header className="topbar">
        <button className="icon-btn" aria-label="返回" onClick={() => navigate(-1)}><Icon name="chevronL" /></button>
        <h1>{stock.symbol}</h1>
        <span className="icon-btn" aria-hidden="true" />
      </header>
      <section style={{ padding: '0 4px 8px' }}>
        <div style={{ fontWeight: 600 }}>{stock.name} <span className="muted" style={{ fontSize: '0.8rem' }}>{marketLabel}{stock.industry ? ` · ${stock.industry}` : ''} · {cur}</span></div>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
          <span className="hero-num num">{price ? Number(price.priceDec).toLocaleString('zh-TW', { maximumFractionDigits: 4 }) : '—'}</span>
          {price && <span className={`num ${chg >= 0 ? 'pos' : 'neg'}`} style={{ fontWeight: 600 }}>{chg >= 0 ? '▲' : '▼'} {Math.abs(chg).toLocaleString('zh-TW', { maximumFractionDigits: 4 })}（{pct(Number(price.changePctDec))}）</span>}
          {h && !unsupported && <StaleBadge h={h} />}
        </div>
        <div className="muted" style={{ fontSize: '0.78rem', display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <span className="chip" style={{ ['--c' as string]: !unsupported && st === 'open' ? 'var(--success)' : 'var(--text-3)' }}>{unsupported ? '已停止支援' : MARKET_STATE_LABEL[st]}</span>
          {price ? `${price.isManual ? '手動輸入' : price.source === 'tpex-esb-avg' ? '櫃買興櫃（無成交，均價參考）' : price.source === 'tpex-esb-prev' ? '櫃買興櫃（無成交，前日均價參考）' : price.source === 'tpex-esb-openapi' ? '櫃買興櫃（最新成交統計）' : price.source} · 行情時間 ${new Date(price.marketTime).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}` : '尚無報價'}
          {price?.highDec && <span className="num">高 {price.highDec} / 低 {price.lowDec}</span>}
          <button className="pill" onClick={() => { setMp(price?.priceDec ?? ''); setManual(true); }} style={{ minHeight: 32, padding: '0 10px', fontSize: '0.78rem' }}>手動輸入現價</button>
        </div>
        {unsupported && (
          <p className="muted" style={{ fontSize: '0.8rem', margin: '8px 0 0' }}>
            {(stock.market as string) === 'HK' ? '港股已停止支援報價，保留唯讀檢視' : '此市場已停止支援報價，保留唯讀檢視'}（歷史成本、交易與股利仍可查閱）。
          </p>
        )}
      </section>

      <section className="card">
        <Segmented value={range} onChange={setRange} ariaLabel="走勢期間"
          options={(['1d', '1w', '1m', '3m', '1y', 'all'] as HistoryRange[]).map((r) => ({ value: r, label: r.toUpperCase() }))} />
        {!hist ? <div className="skeleton" style={{ height: 200, marginTop: 8 }} /> : chartOption ? (
          <Suspense fallback={<div className="skeleton" style={{ height: 200 }} />}><EChart option={chartOption} height={200} ariaLabel={`${stock.name} 走勢圖`} /></Suspense>
        ) : <p className="muted" style={{ textAlign: 'center', padding: 24 }}>{hist.offline ? '離線或資料源暫時無法取得走勢' : '沒有走勢資料'}</p>}
        {hist && hist.bars.length > 0 && <div className="muted" style={{ fontSize: '0.7rem', textAlign: 'right' }}>資料來源：{hist.source}{hist.offline ? '（離線快取）' : ''}</div>}
      </section>

      {h && (
        <section className="card glass" aria-label="持倉">
          <div className="stat-grid">
            <div className="stat"><div className="k">持有股數</div><div className="v num">{fmtShares(h.pos.shares)}</div></div>
            <div className="stat"><div className="k">平均成本</div><div className="v num">{h.pos.avgCost.toDecimalPlaces(4).toString()}</div></div>
            <div className="stat"><div className="k">總成本</div><div className="v num"><Amount minor={h.pos.costMinor} currency={cur} tone="none" opts={{ compact: true }} /></div></div>
            <div className="stat"><div className="k">市值</div><div className="v num"><Amount minor={h.val?.marketValueMinor ?? h.pos.costMinor} currency={cur} tone="none" opts={{ compact: true }} /></div></div>
            <div className="stat"><div className="k">未實現 <span className={(h.val?.unrealizedPct ?? 0) >= 0 ? 'pos' : 'neg'}>{pct(h.val?.unrealizedPct ?? 0)}</span></div><div className="v num"><Amount minor={h.val?.unrealizedMinor ?? 0} currency={cur} tone="auto" opts={{ compact: true }} /></div></div>
            <div className="stat"><div className="k">今日</div><div className="v num"><Amount minor={h.val?.todayChangeMinor ?? 0} currency={cur} tone="auto" opts={{ compact: true }} /></div></div>
            <div className="stat"><div className="k">已實現</div><div className="v num"><Amount minor={h.pos.realizedMinor} currency={cur} tone="auto" opts={{ compact: true }} /></div></div>
            <div className="stat"><div className="k">累計股利{cur !== base ? `（${base}）` : ''}</div><div className="v num"><Amount minor={h.dividendsBaseMinor} currency={base} tone="none" opts={{ compact: true }} /></div></div>
            <div className="stat"><div className="k">XIRR</div><div className="v num">{fmtXirr(h.xirr)}</div></div>
          </div>
          {h.sellNowNetMinor !== undefined && (
            <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 12, fontSize: '0.9rem' }}>
              <span>若今天全部賣出（扣手續費與稅）</span>
              <b className="num"><Amount minor={h.sellNowNetMinor} currency={cur} tone="auto" opts={{ sign: 'always' }} /></b>
            </div>
          )}
          <div className="muted num" style={{ fontSize: '0.8rem', marginTop: 6 }}>
            殖利率（近 12 個月）：成本 {h.costYieldPct.toFixed(2)}%・現價 {h.priceYieldPct.toFixed(2)}%
          </div>
          {cur !== base && h.val && (
            <div className="muted num" style={{ fontSize: '0.8rem', marginTop: 6 }}>
              換算 {base}：市值 {formatMoney(h.val.marketValueBaseMinor, base)}・總損益 <Amount minor={h.val.unrealizedBaseMinor} currency={base} tone="auto" opts={{ sign: 'always' }} />
              （股價 <Amount minor={h.val.pricePnlBaseMinor} currency={base} tone="auto" opts={{ sign: 'always' }} />・匯差 <Amount minor={h.val.fxPnlBaseMinor} currency={base} tone="auto" opts={{ sign: 'always' }} />）
            </div>
          )}
          {cur === base ? null : <div className="muted" style={{ fontSize: '0.7rem' }}>目前匯率 1 {cur} = {h.fxNow} {base}</div>}
        </section>
      )}

      <div className="btn-row" style={{ marginBottom: 12 }}>
        <button className="btn small" style={{ flex: 1 }} disabled={unsupported} onClick={() => setTrade({ type: 'buy' })}>買進</button>
        <button className="btn small tinted" style={{ flex: 1 }} disabled={unsupported} onClick={() => setTrade({ type: 'sell' })}>賣出</button>
        <button className="btn small tinted" style={{ flex: 1 }} disabled={unsupported} onClick={() => { setEditDiv(undefined); setDivOpen(true); }}>股利</button>
      </div>

      <div className="section-title">交易紀錄</div>
      {!trades?.length ? <EmptyState emoji="🧾" title="尚無交易" /> : (
        <div className="list">
          {[...trades].sort((a, b) => b.date.localeCompare(a.date) || b.ts - a.ts).map((tr) => (
            <SwipeRow key={tr.id} flat onTap={() => setTrade({ t: tr })} onEdit={() => setTrade({ t: tr })}
              onDelete={() => void deleteTrade(tr.id).then(() => snackUndo('已刪除交易', () => restoreTrade(tr.id))).catch((e: Error) => useUI.getState().showSnack({ text: `刪除失敗：${e.message}` }))}>
              <div className="row">
                <span className="chip" style={{ ['--c' as string]: tr.type === 'buy' ? 'var(--c-pos)' : tr.type === 'sell' ? 'var(--c-neg)' : 'var(--accent)' }}>{TYPE_LABEL[tr.type]}</span>
                <div className="row-main">
                  <div className="row-title num">{tr.type === 'split' ? `1 拆 ${tr.sharesDec}` : `${fmtShares(new Decimal(tr.sharesDec))} 股${tr.type === 'buy' || tr.type === 'sell' ? ` @ ${tr.priceDec}` : ''}`}</div>
                  <div className="row-sub">{tr.date}{tr.isDCA ? ' · 定期定額' : ''}{tr.feeMinor ? ` · 費 ${formatMoney(tr.feeMinor, cur)}` : ''}{tr.taxMinor ? ` · 稅 ${formatMoney(tr.taxMinor, cur)}` : ''}</div>
                </div>
                {h?.pos.realized.find((r) => r.tradeId === tr.id) && <Amount minor={h.pos.realized.find((r) => r.tradeId === tr.id)!.pnlMinor} currency={cur} tone="auto" opts={{ sign: 'always' }} className="num" />}
              </div>
            </SwipeRow>
          ))}
        </div>
      )}
      {dividends && dividends.length > 0 && (
        <>
          <div className="section-title">股利</div>
          <div className="list">
            {[...dividends].sort((a, b) => b.payDate.localeCompare(a.payDate) || b.createdAt - a.createdAt).map((d) => (
              <SwipeRow key={d.id} flat onTap={() => { setEditDiv(d); setDivOpen(true); }} onEdit={() => { setEditDiv(d); setDivOpen(true); }}
                onDelete={async () => {
                  if (await ask('刪除這筆股利？相關的入帳帳目或配股也會移除。')) {
                    await deleteDividend(d.id);
                    useUI.getState().showSnack({ text: '已刪除股利' });
                  }
                }}>
                <div className="row">
                  <div className="row-main">
                    <div className="row-title">{d.kind === 'cash' ? `現金股利 ${d.perShareDec} 元／股` : `股票股利 ${d.perShareDec} 股／股`}</div>
                    <div className="row-sub">除息 {d.exDate} · 發放 {d.payDate}{d.status === 'announced' ? ' · 尚未發放' : ''}</div>
                  </div>
                  {d.kind === 'cash' && <Amount minor={d.netMinor} currency={d.currency} tone="pos" className="num" />}
                </div>
              </SwipeRow>
            ))}
          </div>
        </>
      )}

      <TradeSheet open={!!trade} onClose={() => setTrade(null)} stockId={stock.id} initialStock={stock} trade={trade?.t} initialType={trade?.type ?? 'buy'} />
      <DividendSheet open={divOpen} onClose={() => { setDivOpen(false); setEditDiv(undefined); }} stockId={stock.id} dividend={editDiv} />
      <Sheet open={manual} onClose={() => setManual(false)} title="手動輸入現價">
        <p className="muted" style={{ marginTop: 0 }}>當所有資料源都無法取得報價時使用。下次自動更新成功後會被覆蓋。</p>
        <input className="input num" inputMode="decimal" value={mp} onChange={(e) => setMp(e.target.value.replace(/[^0-9.]/g, ''))} placeholder="現價" autoFocus />
        <button className="btn" style={{ marginTop: 12 }} disabled={!Number(mp)} onClick={async () => { await setManualPrice(stock.id, mp); setManual(false); }}>儲存</button>
      </Sheet>
    </main>
  );
}
