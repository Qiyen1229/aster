/**
 * 報表（Tab 4）：
 *  - 期間：月（依記帳月起算日）／年／自訂；篩選：帳戶、專案、標籤、幣別
 *  - 指標：支出、收入、結餘、儲蓄率、收支比、日均、最大單筆、最常花錢的星期與時段
 *  - 圖表：分類環形圖（點主分類下鑽子分類、點子分類看明細）、趨勢（月：每日；年：每月）、
 *          近 12 個月收支、淨資產成長曲線、星期／時段分佈
 *  - 比較：本期 vs 上期、本期 vs 去年同期
 *  - 年度回顧、列印／PDF
 */
import { Suspense, useMemo, useState } from 'react';
import { useScreenDetail } from '@/stores/screenContext';
import { useNavigate } from 'react-router-dom';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '@/db/schema';
import type { Transaction } from '@/db/types';
import { analyze, pctChange } from '@/domain/reports';
import { accountingMonth, addMonths, eachDay, todayKey, yearRange, type Range } from '@/domain/period';
import { formatMoney } from '@/domain/money';
import { countsInStats, statAmount } from '@/domain/ledger';
import { projectStats } from '@/db/repo/plan';
import { netWorthSeries } from '@/services/networth';
import { useAccounts, useCategories, useProjects, useTags } from '@/app/hooks';
import { useSettings } from '@/stores/settings';
import { Amount, EmptyState, Segmented, SkeletonRows } from '@/ui/controls';
import { CustomDateInput } from '@/ui/form';
import { CatIcon, Icon, iconEmoji } from '@/ui/Icon';
import { Sheet } from '@/ui/Sheet';
import { LedgerRow } from '../ledger/LedgerRow';
import { cleanDisplayNote } from '@/domain/displayNote';
import { chartTheme, useChartTheme } from './chart-theme';
import { SankeyCard } from './SankeyCard';

import EChart from './LazyEChart';

interface RFilter { accountIds: string[]; projectIds: string[]; tagIds: string[]; currencies: string[] }
type ReportCardKey = 'category' | 'trend' | 'sankey' | 'compare' | 'networth' | 'topNotes';
const CARD_TITLES: Record<ReportCardKey, string> = {
  category: '分類佔比',
  trend: '收支趨勢',
  sankey: '資金流向',
  compare: '同期比較',
  networth: '淨資產成長',
  topNotes: '花最多項目',
};

async function loadTxs(range: Range, f: RFilter, excludeProjectIds?: Set<string>): Promise<Transaction[]> {
  const all = await db.transactions.where('date').between(range.start, range.end, true, true).toArray();
  return all.filter((t) => !t.deletedAt
    && (!f.accountIds.length || f.accountIds.includes(t.accountId))
    && (!f.projectIds.length || f.projectIds.includes(t.projectId ?? ''))
    && (!f.tagIds.length || f.tagIds.some((x) => t.tagIds.includes(x)))
    && (!f.currencies.length || f.currencies.includes(t.currency))
    && (!excludeProjectIds || !t.projectId || !excludeProjectIds.has(t.projectId)));
}

function shiftRange(unit: 'month' | 'year', r: Range, n: number, msd: number): Range {
  return unit === 'year' ? yearRange(addMonths(r.start, 12 * n)) : accountingMonth(addMonths(r.start, n), msd);
}

export default function ReportsPage() {
  const navigate = useNavigate();
  const { baseCurrency: base, monthStartDay, travelModeProjectId, excludeTravelFromReports, hideAmounts, set: setSetting } = useSettings();
  const travelProject = useLiveQuery(
    () => (travelModeProjectId ? db.projects.get(travelModeProjectId) : undefined),
    [travelModeProjectId]
  );
  const allTravelProjectsRaw = useLiveQuery(() => db.projects.filter((p) => !!p.isTravel).toArray(), []);
  const allTravelProjects = useMemo(() => allTravelProjectsRaw ?? [], [allTravelProjectsRaw]);
  const travelProjectStats = useLiveQuery(
    () => (travelProject ? projectStats(travelProject) : null),
    [travelProject]
  );

  const [unit, setUnit] = useState<'month' | 'year' | 'custom'>('month');
  const [anchor, setAnchor] = useState(todayKey());
  const [custom, setCustom] = useState<Range>({ start: addMonths(todayKey(), -3), end: todayKey() });
  const [kind, setKind] = useState<'expense' | 'income'>('expense');
  const [drill, setDrill] = useState<string | null>(null);
  const [filter, setFilter] = useState<RFilter>({ accountIds: [], projectIds: [], tagIds: [], currencies: [] });
  const [filterOpen, setFilterOpen] = useState(false);
  const [detail, setDetail] = useState<{ title: string; txs: Transaction[] } | null>(null);
  const [activeCard, setActiveCard] = useState<ReportCardKey | null>(null);
  const [trendList, setTrendList] = useState(false);
  const cats = useCategories();
  const accounts = useAccounts(true);
  const tags = useTags();

  const excludeSet = useMemo(() => {
    if (travelModeProjectId) return undefined;
    if (!excludeTravelFromReports || allTravelProjects.length === 0) return undefined;
    if (filter.projectIds.length > 0) return undefined;
    return new Set(allTravelProjects.map((p) => p.id));
  }, [travelModeProjectId, excludeTravelFromReports, allTravelProjects, filter.projectIds]);

  const range: Range = unit === 'custom' ? custom : unit === 'year' ? yearRange(anchor) : accountingMonth(anchor, monthStartDay);
  const prev = unit === 'custom' ? null : shiftRange(unit, range, -1, monthStartDay);
  const lastYear = unit === 'month' ? accountingMonth(addMonths(range.start, -12), monthStartDay) : null;
  const trendRange: Range = { start: addMonths(range.end, -11).slice(0, 8) + '01', end: range.end };
  const fkey = JSON.stringify(filter);
  const tick = useLiveQuery(() => db.transactions.count(), []);

  const data = useLiveQuery(async () => {
    const [cur, p, ly, trend] = await Promise.all([
      loadTxs(range, filter, excludeSet),
      prev ? loadTxs(prev, filter, excludeSet) : Promise.resolve([]),
      lastYear ? loadTxs(lastYear, filter, excludeSet) : Promise.resolve([]),
      loadTxs(trendRange, filter, excludeSet),
    ]);
    return { cur, p, ly, trend };
  }, [range.start, range.end, fkey, tick, excludeSet]);
  const nw = useLiveQuery(() => netWorthSeries(12), [tick]);

  const tripByCat = useMemo(() => {
    if (!travelProjectStats) return [];
    const m = new Map<string, number>();
    for (const [cid, v] of travelProjectStats.byCat) {
      const c = cats.map.get(cid);
      const main = c?.parentId || cid;
      m.set(main, (m.get(main) ?? 0) + v);
    }
    return [...m].sort((a, b) => b[1] - a[1]);
  }, [travelProjectStats, cats.map]);

  const tripItems = useMemo(() => {
    if (!travelProjectStats) return [];
    return [...travelProjectStats.txs].sort((a, b) => (a.date === b.date ? b.ts - a.ts : a.date < b.date ? 1 : -1))
      .map((t) => ({ kind: 'tx' as const, id: t.id, date: t.date, ts: t.ts, tx: t }));
  }, [travelProjectStats]);

  const a = useMemo(() => (data ? analyze(data.cur, cats.map, range, kind, todayKey()) : null), [data, cats.map, kind, range.start, range.end]); // eslint-disable-line react-hooks/exhaustive-deps
  const ap = useMemo(() => (data && prev ? analyze(data.p, cats.map, prev, kind) : null), [data, cats.map, kind]); // eslint-disable-line react-hooks/exhaustive-deps
  const aly = useMemo(() => (data && lastYear ? analyze(data.ly, cats.map, lastYear, kind) : null), [data, cats.map, kind]); // eslint-disable-line react-hooks/exhaustive-deps
  const at = useMemo(() => (data ? analyze(data.trend, cats.map, trendRange, kind) : null), [data, cats.map, kind]); // eslint-disable-line react-hooks/exhaustive-deps

  const label = unit === 'year' ? `${range.start.slice(0, 4)} 年` : unit === 'month' && monthStartDay === 1
    ? `${range.start.slice(0, 4)} 年 ${Number(range.start.slice(5, 7))} 月` : `${range.start.replace(/-/g, '/')} – ${range.end.slice(5).replace('-', '/')}`;
  useScreenDetail(a ? (hideAmounts ? `報表：${label}` : `報表：${label}，支出 ${formatMoney(a.expense, base, { decimals: 0 })}、收入 ${formatMoney(a.income, base, { decimals: 0 })}`) : null);
  const fcount = filter.accountIds.length + filter.projectIds.length + filter.tagIds.length + filter.currencies.length;
  const fmt = (v: number) => hideAmounts ? '••••' : formatMoney(v, base, { compact: true });
  const themeKey = useChartTheme();
  const t = chartTheme();

  // ── 環形圖（可下鑽） ──
  const pie = useMemo(() => {
    if (!a) return null;
    const src = drill ? a.bySub.get(drill) ?? new Map() : a.byMain;
    const items = [...src].sort((x, y) => y[1] - x[1]);
    return {
      items,
      option: {
        tooltip: { trigger: 'item', valueFormatter: (v: number) => formatMoney(v, base) },
        series: [{
          type: 'pie', radius: ['55%', '82%'], avoidLabelOverlap: true, itemStyle: { borderRadius: 6, borderColor: t.surface, borderWidth: 2 },
          label: { show: false }, emphasis: { scale: true, scaleSize: 6 },
          data: items.map(([id, v]) => ({ name: cats.map.get(id)?.name ?? '未分類', value: v, id, itemStyle: { color: cats.map.get(id)?.color } })),
        }],
      },
    };
  }, [a, drill, cats.map, base, themeKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const openCategory = (catId: string, isMain: boolean) => {
    if (!data) return;
    const ids = isMain ? new Set([catId, ...cats.all.filter((c) => c.parentId === catId).map((c) => c.id)]) : new Set([catId]);
    setDetail({ title: cats.map.get(catId)?.name ?? '明細', txs: data.cur.filter((x) => ids.has(x.categoryId) && x.type !== 'adjust' && !x.excludeFromStats) });
  };

  const openKindDetail = (k: 'expense' | 'income' | 'all') => {
    if (!data) return;
    const txs = data.cur.filter((x) => countsInStats(x) && (k === 'all' || x.type === k));
    const title = k === 'expense' ? `支出明細（${txs.length} 筆）` : k === 'income' ? `收入明細（${txs.length} 筆）` : `收支總明細（${txs.length} 筆）`;
    setDetail({ title, txs });
  };
  const openTrendPeriod = (key?: string) => {
    if (!key || !data) return;
    if (unit === 'year') {
      setUnit('month');
      setAnchor(`${key}-${String(Math.max(1, monthStartDay)).padStart(2, '0')}`);
    } else setDetail({ title: key, txs: data.cur.filter((tx) => tx.date === key && countsInStats(tx)) });
  };

  // ── 趨勢（月：每日；年／自訂：每月） ──
  const today = todayKey();
  const trend = useMemo(() => {
    if (!a) return null;
    const keys: string[] = [];
    const trendEnd = unit === 'month' && today >= range.start && today < range.end ? today : range.end;
    if (unit === 'month') for (let d = range.start; d <= trendEnd; d = addDays1(d)) keys.push(d);
    else for (let m = range.start.slice(0, 7); m <= range.end.slice(0, 7); m = addMonths(m + '-01', 1).slice(0, 7)) keys.push(m);
    const src = unit === 'month' ? a.byDay : a.byMonth;
    return {
      keys,
      option: {
        grid: { left: 8, right: 8, top: 24, bottom: 4, containLabel: true },
        legend: { top: 0, right: 0, textStyle: { color: t.text2 }, itemWidth: 10, itemHeight: 10 },
        tooltip: { trigger: 'axis', valueFormatter: (v: number) => formatMoney(v, base) },
        xAxis: { type: 'category', data: keys.map((k) => (unit === 'month' ? String(Number(k.slice(8))) : `${Number(k.slice(5, 7))}月`)), axisLine: { lineStyle: { color: t.sep } }, axisLabel: { color: t.text3 } },
        yAxis: { type: 'value', splitLine: { lineStyle: { color: t.sep, type: 'dashed' } }, axisLabel: { color: t.text3, formatter: (v: number) => fmt(v).replace('$', '') } },
        series: [
          { name: '支出', type: 'bar', data: keys.map((k) => src.get(k)?.expense ?? 0), itemStyle: { color: t.cfOut, borderRadius: [4, 4, 0, 0] }, barMaxWidth: 18 },
          { name: '收入', type: 'bar', data: keys.map((k) => src.get(k)?.income ?? 0), itemStyle: { color: t.cfIn, borderRadius: [4, 4, 0, 0] }, barMaxWidth: 18 },
        ],
      },
    };
  }, [a, unit, range.start, range.end, base, themeKey, today]); // eslint-disable-line react-hooks/exhaustive-deps

  const year12 = useMemo(() => {
    if (!at) return null;
    const keys: string[] = [];
    for (let i = 11; i >= 0; i--) keys.push(addMonths(range.end, -i).slice(0, 7));
    return {
      keys,
      option: {
        grid: { left: 8, right: 8, top: 24, bottom: 4, containLabel: true },
        legend: { top: 0, right: 0, textStyle: { color: t.text2 }, itemWidth: 10, itemHeight: 10 },
        tooltip: { trigger: 'axis', valueFormatter: (v: number) => formatMoney(v, base) },
        xAxis: { type: 'category', data: keys.map((k) => `${Number(k.slice(5))}月`), axisLabel: { color: t.text3 }, axisLine: { lineStyle: { color: t.sep } } },
        yAxis: { type: 'value', splitLine: { lineStyle: { color: t.sep, type: 'dashed' } }, axisLabel: { color: t.text3, formatter: (v: number) => fmt(v).replace('$', '') } },
        series: [
          { name: '支出', type: 'bar', data: keys.map((k) => at.byMonth.get(k)?.expense ?? 0), itemStyle: { color: t.cfOut, borderRadius: [4, 4, 0, 0] }, barMaxWidth: 16 },
          { name: '收入', type: 'bar', data: keys.map((k) => at.byMonth.get(k)?.income ?? 0), itemStyle: { color: t.cfIn, borderRadius: [4, 4, 0, 0] }, barMaxWidth: 16 },
          { name: '結餘', type: 'line', smooth: true, symbol: 'circle', symbolSize: 5, data: keys.map((k) => (at.byMonth.get(k)?.income ?? 0) - (at.byMonth.get(k)?.expense ?? 0)), itemStyle: { color: t.accent }, lineStyle: { width: 2 } },
        ],
      },
    };
  }, [at, range.end, base, themeKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const nwOption = useMemo(() => nw && nw.length > 1 ? {
    grid: { left: 8, right: 24, top: 28, bottom: 4, containLabel: true },
    legend: { top: 0, right: 0, textStyle: { color: t.text2 }, itemWidth: 14, itemHeight: 8 },
    tooltip: { trigger: 'axis', valueFormatter: (v: number) => formatMoney(v, base) },
    xAxis: { type: 'category', boundaryGap: false, data: nw.map((p) => p.date.slice(2, 7).replace('-', '/')), axisLabel: { color: t.text3 }, axisLine: { lineStyle: { color: t.sep } } },
    yAxis: { type: 'value', scale: true, splitLine: { lineStyle: { color: t.sep, type: 'dashed' } }, axisLabel: { color: t.text3, formatter: (v: number) => fmt(v).replace('$', '') } },
    series: [
      { name: '淨資產', type: 'line', smooth: true, data: nw.map((p) => p.netWorth), symbol: 'none', lineStyle: { width: 2.5, color: t.accent }, areaStyle: { color: t.accent, opacity: 0.12 } },
      { name: '投資市值', type: 'line', smooth: true, data: nw.map((p) => p.invest), symbol: 'none', lineStyle: { width: 1.5, color: t.pos, type: 'dashed' } },
    ],
  } : null, [nw, base, themeKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const Change = ({ cur, prevV, invert }: { cur: number; prevV: number; invert?: boolean }) => {
    const c = pctChange(cur, prevV);
    if (c === null) return <span className="muted">—</span>;
    if (Math.abs(c) < 0.05) return <span className="muted">持平</span>;
    const good = invert ? c < 0 : c > 0;
    return <span className={`report-delta report-delta-pill ${good ? 'good' : 'bad'}`}>{c > 0 ? '▲' : '▼'} {Math.abs(c).toFixed(1)}%</span>;
  };

  if (travelProject) {
    const daysCount = eachDay({ start: travelProject.start, end: travelProject.end && travelProject.end < todayKey() ? travelProject.end : todayKey() }).length || 1;
    return (
      <main className="page">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 12, marginBottom: 12 }}>
          <div>
            <div className="travel-mode-badge-group">
              <span className="travel-mode-chip">旅遊模式</span>
              <h1 className="large-title" style={{ margin: 0, fontSize: '1.4rem' }}>{travelProject.name} 報表</h1>
            </div>
            <div className="travel-hero-day-sub" style={{ marginTop: 4 }}>
              {travelProject.start.replace(/-/g, '/')}{travelProject.end ? ` – ${travelProject.end.replace(/-/g, '/')}` : ' 起'} · {travelProject.currency}
            </div>
          </div>
          <button
            type="button"
            className="travel-switch-btn"
            onClick={() => setSetting('travelModeProjectId', null)}
            aria-label="切換回一般模式"
          >
            切換回一般模式
          </button>
        </div>

        <section className="card glass">
          <div className="muted" style={{ fontSize: '0.8rem' }}>總花費（{travelProject.currency}）</div>
          <div className="hero-num num">
            <Amount minor={travelProjectStats?.expense ?? 0} currency={travelProject.currency} tone="none" animate />
          </div>
          {travelProject.currency !== travelProjectStats?.base && travelProjectStats && travelProjectStats.expenseBase > 0 && (
            <div className="muted num" style={{ fontSize: '0.85rem' }}>
              ≈ <Amount minor={travelProjectStats.expenseBase} currency={travelProjectStats.base} tone="none" />
            </div>
          )}
          {travelProject.budgetMinor ? (
            <>
              <div className="bar" style={{ marginTop: 10 }}>
                <i
                  style={{
                    width: `${Math.min(100, travelProjectStats ? (travelProjectStats.expense / travelProject.budgetMinor) * 100 : 0)}%`,
                    ['--c' as string]: (travelProjectStats?.expense ?? 0) > travelProject.budgetMinor ? 'var(--danger)' : travelProject.color,
                  }}
                />
              </div>
              <div className="muted num" style={{ fontSize: '0.8rem', marginTop: 6 }}>
                預算 <Amount minor={travelProject.budgetMinor} currency={travelProject.currency} tone="none" />・剩餘{' '}
                <Amount minor={travelProject.budgetMinor - (travelProjectStats?.expense ?? 0)} currency={travelProject.currency} tone="cf-net" />
              </div>
            </>
          ) : null}
          <div className="stat-grid" style={{ marginTop: 12 }}>
            <div className="stat"><div className="k">筆數</div><div className="v num">{travelProjectStats?.txs.length ?? 0}</div></div>
            <div className="stat"><div className="k">日均</div><div className="v num"><Amount minor={Math.round((travelProjectStats?.expense ?? 0) / daysCount)} currency={travelProject.currency} tone="none" /></div></div>
            <div className="stat"><div className="k">天數</div><div className="v num">{daysCount}</div></div>
          </div>
        </section>

        {tripByCat.length > 0 && (
          <div className="list" style={{ marginTop: 12 }}>
            <div className="section-title">類別支出分佈</div>
            {tripByCat.map(([cid, v]) => {
              const c = cats.map.get(cid);
              const p = travelProjectStats!.expense ? (v / travelProjectStats!.expense) * 100 : 0;
              return (
                <div key={cid} className="row with-icon">
                  <span className="cat-icon sm" style={{ ['--c' as string]: c?.color }} aria-hidden="true"><CatIcon icon={c?.icon} size={16} /></span>
                  <div className="row-main">
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6 }}>
                      <span>{c?.name} <span className="muted num" style={{ fontSize: '0.8rem' }}>{p.toFixed(1)}%</span></span>
                      <Amount minor={v} currency={travelProject.currency} tone="none" className="num" />
                    </div>
                    <div className="bar"><i style={{ width: `${p}%`, ['--c' as string]: c?.color }} /></div>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <div className="section-title" style={{ marginTop: 16 }}>旅程消費明細</div>
        {tripItems.length === 0 ? (
          <EmptyState emoji="🧾" title="這趟旅程還沒有帳目" text="點擊「＋」或首頁「記一筆旅行開銷」開始記錄。" />
        ) : (
          tripItems.map((it) => (
            <LedgerRow key={it.id} item={it} cats={cats.map} accounts={accounts.map} tags={tags.map} showDate />
          ))
        )}
      </main>
    );
  }

  return (
    <main className="page">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 12 }}>
        <h1 className="large-title" style={{ margin: '4px 4px 8px' }}>報表</h1>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="icon-btn" aria-label={`篩選${fcount ? `（${fcount}）` : ''}`} onClick={() => setFilterOpen(true)} style={fcount ? { background: 'var(--accent)', color: 'var(--on-accent)' } : undefined}><Icon name="filter" /></button>
          <button className="icon-btn" aria-label="列印或儲存 PDF" onClick={() => {
            // 列印沿用目前篩選的帳戶／專案／標籤／幣別（可在列印頁再調整）
            const q = new URLSearchParams({ start: range.start, end: range.end });
            if (filter.accountIds.length) q.set('accounts', filter.accountIds.join(','));
            if (filter.projectIds.length) q.set('projects', filter.projectIds.join(','));
            if (filter.tagIds.length) q.set('tags', filter.tagIds.join(','));
            if (filter.currencies.length) q.set('currencies', filter.currencies.join(','));
            navigate(`/reports/print?${q}`);
          }}><Icon name="download" /></button>
        </div>
      </div>
      {allTravelProjects.length > 0 && (
        <div style={{ margin: '8px 0' }}>
          <Segmented
            value={excludeTravelFromReports ? 'exclude' : 'include'}
            onChange={(v) => setSetting('excludeTravelFromReports', v === 'exclude')}
            options={[
              { value: 'exclude', label: '排除旅遊專案' },
              { value: 'include', label: '包含旅遊專案' },
            ]}
            ariaLabel="旅遊專案統計"
          />
        </div>
      )}
      <Segmented value={unit} onChange={(u) => { setUnit(u); setDrill(null); }} options={[{ value: 'month', label: '月' }, { value: 'year', label: '年' }, { value: 'custom', label: '自訂' }]} ariaLabel="期間" />
      {unit === 'custom' ? (
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', margin: '12px 0' }}>
          <CustomDateInput className="input" style={{ flex: 1, minWidth: 0 }} title="開始日期" aria-label="開始" value={custom.start} max={custom.end} onChange={(v) => setCustom((c) => ({ ...c, start: v }))} />
          <span className="muted">–</span>
          <CustomDateInput className="input" style={{ flex: 1, minWidth: 0 }} title="結束日期" aria-label="結束" value={custom.end} min={custom.start} onChange={(v) => setCustom((c) => ({ ...c, end: v }))} />
        </div>
      ) : (
        <div className="period-bar">
          <button className="icon-btn plain" aria-label="上一期" onClick={() => { setAnchor(shiftRange(unit, range, -1, monthStartDay).start); setDrill(null); }}><Icon name="chevronL" /></button>
          <button className="num period-label" onClick={() => setAnchor(todayKey())}>{label}</button>
          <button className="icon-btn plain" aria-label="下一期" onClick={() => { setAnchor(shiftRange(unit, range, 1, monthStartDay).start); setDrill(null); }}><Icon name="chevronR" /></button>
        </div>
      )}

      {!a || !data ? <SkeletonRows n={5} /> : a.count === 0 ? (
        <EmptyState emoji="📊" title="這段期間沒有資料" text={fcount ? '試著調整或清除篩選條件。' : '記幾筆帳之後，這裡會出現完整的圖表分析。'} />
      ) : (
        <>
          <section className="card glass" aria-label="摘要">
            <div className="stat-grid">
              <button type="button" className="stat clickable" onClick={() => openKindDetail('expense')} aria-label="查看支出明細">
                <div className="k stat-head">
                  <span>支出</span>
                  <Icon name="chevronR" size={12} className="muted" />
                </div>
                <div className="v num"><Amount minor={a.expense} currency={base} tone="cf-out" animate /></div>
              </button>
              <button type="button" className="stat clickable" onClick={() => openKindDetail('income')} aria-label="查看收入明細">
                <div className="k stat-head">
                  <span>收入</span>
                  <Icon name="chevronR" size={12} className="muted" />
                </div>
                <div className="v num"><Amount minor={a.income} currency={base} tone="cf-in" animate /></div>
              </button>
              <button type="button" className="stat clickable" onClick={() => openKindDetail('all')} aria-label="查看結餘總明細">
                <div className="k stat-head">
                  <span>結餘</span>
                  <Icon name="chevronR" size={12} className="muted" />
                </div>
                <div className="v num"><Amount minor={a.net} currency={base} tone="cf-net" animate /></div>
              </button>
              <div className="stat"><div className="k">儲蓄率</div><div className="v num">{a.savingRate === null ? '—' : `${a.savingRate.toFixed(1)}%`}</div></div>
              <div className="stat"><div className="k">收支比</div><div className="v num">{a.ratio === null ? '—' : `${a.ratio.toFixed(0)}%`}</div></div>
              <div className="stat"><div className="k">日均花費</div><div className="v num"><Amount minor={a.dailyAvg} currency={base} tone="none" opts={{ decimals: 0 }} /></div></div>
            </div>
            <div className="reports-summary-foot muted">
              {a.maxTx && (
                <button type="button" className="touch-action-text reports-max-tx-btn" onClick={() => setDetail({ title: '最大單筆', txs: [a.maxTx!] })}>
                  <span className="reports-max-tx-label">最大單筆</span>
                  <Amount minor={statAmount(a.maxTx)} currency={base} />
                  <span className="reports-max-tx-note">（{cleanDisplayNote(a.maxTx.note, cats.map.get(a.maxTx.categoryId)?.name ?? '').title}）</span>
                </button>
              )}
              {a.maxTx && <span className="reports-summary-sep" aria-hidden="true">·</span>}
              <span className="reports-summary-count">共 {a.count} 筆</span>
            </div>
          </section>

          {(() => {
            const topCat = pie?.items[0];
            const topCatTotal = pie?.items.reduce((s, [, x]) => s + x, 0) ?? 0;
            const topCatMeta = topCat ? cats.map.get(topCat[0]) : undefined;
            const hasTrend = (trend && unit !== 'custom') || (year12 && !hideAmounts && unit !== 'year');
            const hasCompare = (ap && ap.count > 0) || (aly && aly.count > 0);
            const hasNw = !!(nwOption && !hideAmounts && nw && nw.length > 0);
            const hasTopNotes = a.expense > 0 && a.topNotes.length > 0;
            const comparePrev = ap && ap.count > 0 ? ap.expense : aly?.expense ?? 0;
            const compareLabel = ap && ap.count > 0 ? (unit === 'year' ? '去年' : '上個月') : '去年同月';
            return (
              <div className="report-hub-grid" aria-label="報表分析卡片">
                <button type="button" className="report-hub-card" onClick={() => setActiveCard('category')}>
                  <div className="report-hub-head">
                    <Icon name="tags" size={15} />
                    <span className="report-hub-title">分類佔比</span>
                    <Icon name="chevronR" size={14} className="muted" />
                  </div>
                  <div className="report-hub-val num">
                    {topCat && topCatTotal > 0 ? `${topCatMeta?.name ?? '未分類'} ${((topCat[1] / topCatTotal) * 100).toFixed(1)}%` : '無資料'}
                  </div>
                  <div className="report-hub-sub num">
                    {topCat ? `${fmt(topCat[1])} · 共 ${pie!.items.length} 個分類` : `${kind === 'expense' ? '支出' : '收入'}尚無明細`}
                  </div>
                </button>

                {hasTrend && (
                  <button type="button" className="report-hub-card" onClick={() => setActiveCard('trend')}>
                    <div className="report-hub-head">
                      <Icon name="chart" size={15} />
                      <span className="report-hub-title">收支趨勢</span>
                      <Icon name="chevronR" size={14} className="muted" />
                    </div>
                    <div className="report-hub-val num">
                      <Amount minor={a.net} currency={base} tone="cf-net" opts={{ sign: 'always', decimals: 0 }} />
                    </div>
                    <div className="report-hub-sub">
                      {unit === 'month' ? '每日收支・近 12 個月' : '每月收支趨勢'}
                    </div>
                  </button>
                )}

                {!hideAmounts && (
                  <button type="button" className="report-hub-card" onClick={() => setActiveCard('sankey')}>
                    <div className="report-hub-head">
                      <Icon name="repeat" size={15} />
                      <span className="report-hub-title">資金流向</span>
                      <Icon name="chevronR" size={14} className="muted" />
                    </div>
                    <div className="report-hub-val num">
                      {a.net >= 0 ? `結餘 ${fmt(a.net)}` : `動用存款 ${fmt(-a.net)}`}
                    </div>
                    <div className="report-hub-sub">收入與支出流向圖</div>
                  </button>
                )}

                {hasCompare && (
                  <button type="button" className="report-hub-card" onClick={() => setActiveCard('compare')}>
                    <div className="report-hub-head">
                      <Icon name="slidersHorizontal" size={15} />
                      <span className="report-hub-title">同期比較</span>
                      <Icon name="chevronR" size={14} className="muted" />
                    </div>
                    <div className="report-hub-val num">
                      <Change cur={a.expense} prevV={comparePrev} invert />
                    </div>
                    <div className="report-hub-sub">vs {compareLabel}支出</div>
                  </button>
                )}

                {hasNw && nw && (
                  <button type="button" className="report-hub-card" onClick={() => setActiveCard('networth')}>
                    <div className="report-hub-head">
                      <Icon name="wallet" size={15} />
                      <span className="report-hub-title">淨資產成長</span>
                      <Icon name="chevronR" size={14} className="muted" />
                    </div>
                    <div className="report-hub-val num">{fmt(nw[nw.length - 1].netWorth)}</div>
                    <div className="report-hub-sub num">
                      <Change cur={nw[nw.length - 1].netWorth} prevV={nw[0].netWorth} /> · 近 12 個月
                    </div>
                  </button>
                )}

                {hasTopNotes && (
                  <button type="button" className="report-hub-card" onClick={() => setActiveCard('topNotes')}>
                    <div className="report-hub-head">
                      <Icon name="receipt" size={15} />
                      <span className="report-hub-title">花最多項目</span>
                      <Icon name="chevronR" size={14} className="muted" />
                    </div>
                    <div className="report-hub-val">{a.topNotes[0].note}</div>
                    <div className="report-hub-sub num">
                      {formatMoney(a.topNotes[0].amount, base, { decimals: 0 })} · ×{a.topNotes[0].count}
                    </div>
                  </button>
                )}
              </div>
            );
          })()}

          <button
            type="button"
            className="year-review-banner"
            onClick={() => navigate(`/reports/review/${range.start.slice(0, 4)}`)}
          >
            <span className="set-tile" aria-hidden="true"><Icon name="sparkles" size={18} /></span>
            <span className="row-main">
              <span className="year-review-title">{range.start.slice(0, 4)} 年度回顧</span>
              <span className="year-review-sub">看看這一年的錢都花到哪裡去了</span>
            </span>
            <Icon name="chevronR" size={16} className="row-chev" />
          </button>
          <div className="list" style={{ marginTop: 12 }}>
            <button className="row" onClick={() => navigate('/reports/cashflow')}>
              <span className="set-tile" aria-hidden="true"><Icon name="chart" size={18} /></span>
              <span className="row-main"><span className="row-title">現金流預測</span><span className="row-sub" style={{ display: 'block' }}>未來 30～180 天的錢夠不夠用、哪天哪個帳戶會不夠付卡費</span></span>
              <Icon name="chevronR" className="row-chev" />
            </button>
            <button className="row" onClick={() => navigate('/reports/fire')}>
              <span className="set-tile" aria-hidden="true"><Icon name="compass" size={18} /></span>
              <span className="row-main"><span className="row-title">財務自由試算</span><span className="row-sub" style={{ display: 'block' }}>依目前淨資產與儲蓄，模擬幾歲可以不用工作</span></span>
              <Icon name="chevronR" className="row-chev" />
            </button>
            <button className="row" onClick={() => navigate('/reports/tax')}>
              <span className="set-tile" aria-hidden="true"><Icon name="receipt" size={18} /></span>
              <span className="row-main"><span className="row-title">投資稅務彙總</span><span className="row-sub" style={{ display: 'block' }}>股利合併／分開計稅比較、海外所得與最低稅負</span></span>
              <Icon name="chevronR" className="row-chev" />
            </button>
          </div>
        </>
      )}

      <Sheet open={filterOpen} onClose={() => setFilterOpen(false)} title="報表篩選"
        left={<button className="accent" style={{ minHeight: 44 }} onClick={() => setFilter({ accountIds: [], projectIds: [], tagIds: [], currencies: [] })}>清除</button>}
        right={<button className="accent" style={{ minHeight: 44, fontWeight: 600 }} onClick={() => setFilterOpen(false)}>完成</button>}>
        <ReportFilter value={filter} onChange={setFilter} />
      </Sheet>
      <Sheet open={!!activeCard} onClose={() => setActiveCard(null)} title={activeCard ? CARD_TITLES[activeCard] : ''} full>
        {activeCard === 'category' && a && (
          <section className="card" aria-label="分類佔比">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
              {drill ? (
                <button className="btn small secondary" onClick={() => setDrill(null)}><Icon name="chevronL" size={16} />{cats.map.get(drill)?.name}</button>
              ) : <span style={{ fontWeight: 600, flex: 1 }}>分類佔比</span>}
              <div style={{ width: 140, marginLeft: 'auto' }}>
                <Segmented value={kind} onChange={(k) => { setKind(k); setDrill(null); }} options={[{ value: 'expense', label: '支出' }, { value: 'income', label: '收入' }]} ariaLabel="收支" />
              </div>
            </div>
            {pie && pie.items.length > 0 ? (
              <>
                {!hideAmounts && <div style={{ position: 'relative' }}>
                  <Suspense fallback={<div className="skeleton" style={{ height: 220 }} />}>
                    <EChart option={pie.option} height={220} ariaLabel="分類環形圖"
                      onClick={(p) => { const id = pie.items[p.dataIndex]?.[0]; if (!id) return; if (!drill && (a.bySub.get(id)?.size ?? 0) > 1) setDrill(id); else openCategory(id, !drill); }} />
                  </Suspense>
                  <div style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', pointerEvents: 'none', textAlign: 'center' }}>
                    <div><div className="muted" style={{ fontSize: '0.75rem' }}>{drill ? cats.map.get(drill)?.name : kind === 'expense' ? '總支出' : '總收入'}</div>
                      <div className="num" style={{ fontWeight: 700 }}>{fmt(pie.items.reduce((s, [, v]) => s + v, 0))}</div></div>
                  </div>
                </div>}
                <div className="list list-flat" style={{ marginTop: 8 }}>
                  {pie.items.map(([id, v]) => {
                    const c = cats.map.get(id);
                    const total = pie.items.reduce((s, [, x]) => s + x, 0);
                    const hasSub = !drill && (a.bySub.get(id)?.size ?? 0) > 1;
                    return (
                      <button
                        key={id}
                        className="row row-compact touch-action-row"
                        onClick={() => (hasSub ? setDrill(id) : openCategory(id, !drill))}
                      >
                        <span className="cat-icon sm" style={{ ['--c' as string]: c?.color }} aria-hidden="true"><CatIcon icon={c?.icon} size={16} /></span>
                        <span className="row-main">{c?.name ?? '未分類'} <span className="muted num" style={{ fontSize: '0.8rem' }}>{((v / total) * 100).toFixed(1)}%</span></span>
                        <Amount minor={v} currency={base} tone="none" className="num" />
                        <Icon name="chevronR" className="row-chev" />
                      </button>
                    );
                  })}
                </div>
              </>
            ) : <p className="muted" style={{ textAlign: 'center' }}>沒有{kind === 'expense' ? '支出' : '收入'}資料</p>}
          </section>
        )}

        {activeCard === 'trend' && a && (
          <>
            {trend && unit !== 'custom' && (
              <section className="card" aria-label="趨勢">
                <div className="wallet-filter-status">
                  <strong>{unit === 'month' ? '每日收支' : '每月收支'}</strong>
                  {!hideAmounts && <button className="touch-action-text" type="button" aria-pressed={trendList} onClick={() => setTrendList((value) => !value)}>
                    {trendList ? '查看圖表' : '查看明細'}
                  </button>}
                </div>
                {trendList || hideAmounts ? (
                  <div className="list">
                    {trend.keys.map((key) => {
                      const values = (unit === 'month' ? a.byDay : a.byMonth).get(key);
                      if (!values) return null;
                      return <button className="row touch-action-row" type="button" key={key} onClick={() => openTrendPeriod(key)}>
                        <span className="row-main">{key}</span>
                        <span className="muted">支出 <Amount minor={values.expense} currency={base} /></span>
                        <span className="muted">收入 <Amount minor={values.income} currency={base} /></span>
                        <Icon name="chevronR" size={14} />
                      </button>;
                    })}
                  </div>
                ) : <Suspense fallback={<div className="skeleton" style={{ height: 200 }} />}>
                  <EChart option={trend.option} height={200} ariaLabel="收支趨勢長條圖" onClick={(p) => openTrendPeriod(trend.keys[p.dataIndex])} />
                </Suspense>}
              </section>
            )}
            {year12 && !hideAmounts && unit !== 'year' && (
              <section className="card" aria-label="近 12 個月">
                <div style={{ fontWeight: 600, marginBottom: 4 }}>近 12 個月</div>
                <Suspense fallback={<div className="skeleton" style={{ height: 220 }} />}>
                  <EChart option={year12.option} height={220} ariaLabel="近 12 個月收支" onClick={(p) => {
                    const k = year12.keys[p.dataIndex];
                    setUnit('month'); setAnchor(`${k}-${String(Math.max(1, monthStartDay)).padStart(2, '0')}`);
                    setActiveCard(null);
                  }} />
                </Suspense>
              </section>
            )}
          </>
        )}

        {activeCard === 'sankey' && data && !hideAmounts && (
          <SankeyCard txs={data.cur} cats={cats.map} accounts={accounts.map} base={base} onOpenCategory={openCategory} />
        )}

        {activeCard === 'compare' && a && ((ap && ap.count > 0) || (aly && aly.count > 0)) && (
          <section className="card" aria-label="比較">
            <div className="card-head"><span>比較</span></div>
            <div className="list list-flat">
              {ap && ap.count > 0 && <div className="row row-compact"><span className="row-main">{unit === 'year' ? '比去年' : '比上個月'}支出</span><span className="num muted" style={{ marginRight: 8 }}>{formatMoney(ap.expense, base, { decimals: 0 })}</span><Change cur={a.expense} prevV={ap.expense} invert /></div>}
              {ap && ap.count > 0 && <div className="row row-compact"><span className="row-main">{unit === 'year' ? '比去年' : '比上個月'}收入</span><span className="num muted" style={{ marginRight: 8 }}>{formatMoney(ap.income, base, { decimals: 0 })}</span><Change cur={a.income} prevV={ap.income} /></div>}
              {aly && aly.count > 0 && <div className="row row-compact"><span className="row-main">比去年同月支出</span><span className="num muted" style={{ marginRight: 8 }}>{formatMoney(aly.expense, base, { decimals: 0 })}</span><Change cur={a.expense} prevV={aly.expense} invert /></div>}
            </div>
          </section>
        )}

        {activeCard === 'networth' && nwOption && !hideAmounts && (
          <section className="card" aria-label="淨資產成長">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
              <span style={{ fontWeight: 600 }}>淨資產成長</span>
              {nw && <span className="num muted" style={{ fontSize: '0.85rem' }}>{fmt(nw[nw.length - 1].netWorth)}（<Change cur={nw[nw.length - 1].netWorth} prevV={nw[0].netWorth} />）</span>}
            </div>
            <Suspense fallback={<div className="skeleton" style={{ height: 200 }} />}>
              <EChart option={nwOption} height={200} ariaLabel="淨資產成長曲線" />
            </Suspense>
            <p className="muted" style={{ fontSize: '0.72rem', margin: 0 }}>早於每日快照的月份由帳目倒推帳戶餘額；投資市值取當時快照。</p>
          </section>
        )}

        {activeCard === 'topNotes' && a && a.expense > 0 && a.topNotes.length > 0 && (
          <section className="card" aria-label="花最多的項目">
            <div style={{ fontWeight: 600, margin: '0 0 4px' }}>花最多的項目</div>
            {a.topNotes.map((n) => (
              <div key={n.note} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, fontSize: '0.88rem', padding: '4px 0' }}>
                <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{n.note} <span className="muted">×{n.count}</span></span>
                <Amount minor={n.amount} currency={base} className="num" />
              </div>
            ))}
          </section>
        )}
      </Sheet>
      <Sheet open={!!detail} onClose={() => setDetail(null)} title={detail?.title} full>
        {detail && (detail.txs.length ? detail.txs.sort((x, y) => (x.date < y.date ? 1 : -1)).map((tx) => (
          <LedgerRow key={tx.id} item={{ kind: 'tx', id: tx.id, date: tx.date, ts: tx.ts, tx }} cats={cats.map} accounts={accounts.map} tags={tags.map} showDate />
        )) : <EmptyState emoji="🫥" title="沒有帳目" />)}
      </Sheet>
    </main>
  );
}

function addDays1(d: string) {
  const x = new Date(`${d}T00:00:00`);
  x.setDate(x.getDate() + 1);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
}

function ReportFilter({ value, onChange }: { value: RFilter; onChange: (f: RFilter) => void }) {
  const baseCurrency = useSettings((s) => s.baseCurrency);
  const accounts = useAccounts(true);
  const projects = useProjects();
  const tags = useTags();
  const currencies = useMemo(() => [...new Set([baseCurrency, ...accounts.list.map((a) => a.currency)].filter(Boolean))], [baseCurrency, accounts.list]);
  const toggle = (k: keyof RFilter, id: string) => onChange({ ...value, [k]: value[k].includes(id) ? value[k].filter((x) => x !== id) : [...value[k], id] });
  const group = (title: string, k: keyof RFilter, items: { id: string; label: string }[]) => items.length > 0 && (
    <>
      <div className="section-title">{title}</div>
      <div className="wrap-chips">
        {items.map((it) => <button key={it.id} className="pill" aria-pressed={value[k].includes(it.id)} onClick={() => toggle(k, it.id)}>{it.label}</button>)}
      </div>
    </>
  );
  return (
    <>
      {group('帳戶', 'accountIds', accounts.list.map((a) => ({ id: a.id, label: `${iconEmoji(a.icon)} ${a.name}` })))}
      {group('專案', 'projectIds', projects.list.map((p) => ({ id: p.id, label: `${iconEmoji(p.icon)} ${p.name}` })))}
      {group('標籤', 'tagIds', tags.list.map((t) => ({ id: t.id, label: t.name })))}
      {group('幣別', 'currencies', currencies.map((c) => ({ id: c, label: c })))}
    </>
  );
}

