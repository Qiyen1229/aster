/**
 * Aster 首頁（中央 Tab）——一個畫面一個重點：
 * - 頂部：月份、（不是今天時的）回今天、搜尋、提醒。
 * - 下拉刷新：頁面頂端往下拉即可立即觸發雲端同步與匯率更新。
 * - 主角：這個月花了多少（一個大數字＋結餘／今日還可花）。
 * - 週曆（預設收成一週，可展開整月）。
 * - 當日：一行標題（日期＋支出／收入）＋帳目清單；「全部 ›」進帳目列表。
 * - 小工具預設不在首頁（設定 → 首頁快覽配置可加回）。
 */
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '@/db/schema';
import { listLedger, listStatTxs } from '@/db/repo/ledger';
import { addDays, fromDateKey, monthGrid, toDateKey, todayKey } from '@/domain/period';
import { totals, totalsByDay } from '@/domain/ledger';
import { computePnlCalendar, type DayPnlResult, type MonthPnlSummary } from '@/domain/invest/pnlCalendar';
import { useAccounts, useCategories, useTags, useMediaQuery } from '@/app/hooks';
import { useSettings } from '@/stores/settings';
import { useUI } from '@/stores/ui';
import { Icon } from '@/ui/Icon';
import { usePullToRefresh } from '@/ui/PullToRefresh';
import { Amount, EmptyState, SkeletonRows } from '@/ui/controls';
import { Calendar } from './Calendar';
import { MonthPicker } from './MonthPicker';
import { HomeHero } from './HomeHero';
import { TravelHero } from './TravelHero';
import { TravelTimeline } from './TravelTimeline';
import { useUnreadCount } from './RemindersSheet';
import { GestureTour } from '../onboarding/GestureTour';
import { refreshAsterData } from '@/services/refresh';
import { openVoice } from '@/services/voice';
import { useChat } from './aiChatStore';
import { haptic } from '@/services/haptics';
import { LedgerRow } from '../ledger/LedgerRow';

const Widgets = lazy(() => import('./Widgets').then((m) => ({ default: m.Widgets })));
const HomeInbox = lazy(() => import('./HomeInbox'));
const WEEK_NAMES = ['週日', '週一', '週二', '週三', '週四', '週五', '週六'];
export default function HomePage() {
  const navigate = useNavigate();
  const desktop = useMediaQuery('(min-width: 1024px)');
  const selected = useUI((s) => s.selectedDate);
  const setSelected = useUI((s) => s.setSelectedDate);
  const openAdd = useUI((s) => s.openAdd);
  const { onboarded, gestureTourDone, weekStart, calendarCollapsed, baseCurrency, homeWidgets, travelModeProjectId, hideAmounts, set } = useSettings();
  const costMethod = useSettings((s) => s.invest.costMethod);
  const travelProject = useLiveQuery(
    () => (travelModeProjectId ? db.projects.get(travelModeProjectId) : undefined),
    [travelModeProjectId]
  );
  const travelProjects = useLiveQuery(
    () => db.projects.filter((p) => !p.deletedAt && p.status === 'active' && !!p.isTravel).toArray(),
    []
  );
  const [calendarMode, setCalendarMode] = useState<'ledger' | 'pnl'>('ledger');
  const [pnlListOpen, setPnlListOpen] = useState(true);
  const hasInvestments = useLiveQuery(
    async () => ((await db.stocks.count()) > 0 || (await db.stock_trades.count()) > 0),
    [],
    false,
  );
  const effectiveCalendarMode = (!travelProject && hasInvestments) ? calendarMode : 'ledger';
  const [monthOpen, setMonthOpen] = useState(false);
  const unread = useUnreadCount();

  useEffect(() => {
    const onScrollTop = () => {
      window.scrollTo?.({ top: 0, behavior: 'smooth' });
      const pageEl = document.querySelector<HTMLElement>('.page');
      if (pageEl) pageEl.scrollTop = 0;
    };
    window.addEventListener('aster:home-scroll-top', onScrollTop);
    return () => window.removeEventListener('aster:home-scroll-top', onScrollTop);
  }, []);

  // 下拉刷新（Pull-to-Refresh）：共用 hook
  const { armed, refreshing, result, refresh, indicatorRef, bind: ptrBind } = usePullToRefresh(() => refreshAsterData(baseCurrency));

  const sel = fromDateKey(selected);
  const year = sel.getFullYear();
  const month0 = sel.getMonth();
  const grid = useMemo(() => monthGrid(year, month0, weekStart), [year, month0, weekStart]);
  // 延伸包含前後一個月，確保滑動切換週與月時相鄰面板的小光點皆已預先載入
  const gridStart = useMemo(() => addDays(grid[0].key, -35), [grid]);
  const gridEnd = useMemo(() => addDays(grid[41].key, 35), [grid]);

  const accounts = useAccounts(true);
  const cats = useCategories();
  const tags = useTags();

  const stat = useLiveQuery(async () => {
    const travelId = travelProject?.id;
    const [rawTxs, trDays] = await Promise.all([
      listStatTxs(gridStart, gridEnd),
      travelId
        ? Promise.resolve([])
        : db.transfers.where('date').between(gridStart, gridEnd, true, true).toArray().then((r) => r.filter((t) => !t.deletedAt)),
    ]);
    const txs = travelId ? rawTxs.filter((t) => t.projectId === travelId) : rawTxs;
    const byDay = totalsByDay(txs);
    const days = new Set<string>([...txs.map((t) => t.date), ...trDays.map((t) => t.date)]);
    return { byDay, days };
  }, [gridStart, gridEnd, travelProject?.id]);

  const items = useLiveQuery(async () => {
    const list = await listLedger(selected, selected);
    return travelProject?.id
      ? list.filter((it) => it.kind === 'tx' && it.tx.projectId === travelProject.id)
      : list;
  }, [selected, travelProject?.id]);
  const dayTotal = useLiveQuery(async () => {
    const raw = await listStatTxs(selected, selected);
    const txs = travelProject?.id ? raw.filter((t) => t.projectId === travelProject.id) : raw;
    return totals(txs);
  }, [selected, travelProject?.id]);

  // 投資資料與盈虧日曆計算
  const fetchedHistRef = useRef<Set<string>>(new Set());
  const invData = useLiveQuery(async () => {
    if (calendarMode !== 'pnl') return null;
    const [stocks, trades, priceCaches, priceHistories] = await Promise.all([
      db.stocks.toArray(),
      db.stock_trades.toArray(),
      db.price_cache.toArray(),
      db.price_history.toArray(),
    ]);
    const histFrom = addDays(gridStart, -10);
    return {
      stocks,
      trades: trades.filter((t) => !t.deletedAt),
      priceCaches,
      priceHistories: priceHistories.filter((h) => h.date >= histFrom && h.date <= gridEnd),
    };
  }, [calendarMode, gridStart, gridEnd]);

  const pnlData = useMemo(() => {
    if (!invData) {
      return {
        days: new Map<string, DayPnlResult>(),
        monthSummary: {
          monthKey: `${year}-${String(month0 + 1).padStart(2, '0')}`,
          byCurrency: new Map(),
          currencies: [],
          totalTrades: 0,
        } as MonthPnlSummary,
      };
    }
    return computePnlCalendar({
      stocks: invData.stocks,
      trades: invData.trades,
      priceCaches: invData.priceCaches,
      priceHistories: invData.priceHistories,
      startDate: gridStart,
      endDate: gridEnd,
      today: todayKey(),
      monthKey: `${year}-${String(month0 + 1).padStart(2, '0')}`,
      costMethod,
    });
  }, [invData, gridStart, gridEnd, year, month0, costMethod]);

  const selectedDayPnl = pnlData.days.get(selected);

  // 切換到盈虧日曆時，若有持股尚未取得近 30 天日線、或日線未更新到上一個平日（例如週五缺漏），於背景補抓
  useEffect(() => {
    if (calendarMode !== 'pnl' || !invData) return;
    const heldStockIds = new Set(invData.trades.map((t) => t.stockId));
    const heldStocks = invData.stocks.filter((s) => heldStockIds.has(s.id));
    if (heldStocks.length === 0) return;

    const today = todayKey();
    // 找嚴格早於 today（且不超過 gridEnd）的最近一個平日（週一～週五）
    let expected = addDays(today < gridEnd ? today : addDays(gridEnd, 1), -1);
    while (fromDateKey(expected).getDay() === 0 || fromDateKey(expected).getDay() === 6) {
      expected = addDays(expected, -1);
    }

    const latestByStock = new Map<string, string>();
    for (const h of invData.priceHistories) {
      if (h.date >= today) continue;
      const cur = latestByStock.get(h.stockId);
      if (!cur || h.date > cur) latestByStock.set(h.stockId, h.date);
    }

    const stale = heldStocks.filter((stock) => {
      const latest = latestByStock.get(stock.id);
      const needsFetch = !latest || (expected >= gridStart && latest < expected);
      const key = `${stock.id}:${expected}`;
      if (!needsFetch || fetchedHistRef.current.has(key)) return false;
      fetchedHistRef.current.add(key);
      return true;
    });
    if (stale.length === 0) return;

    import('@/services/quotes/registry').then((m) => {
      for (const stock of stale) m.fetchHistory(stock, '1m').catch(() => {});
    });
  }, [calendarMode, invData, gridStart, gridEnd]);

  const goMonth = (y: number, m0: number) => {
    const target = new Date(y, m0, 1);
    const today = todayKey();
    const t = fromDateKey(today);
    // 切到「本月」時直接選今天，否則選該月 1 號
    if (t.getFullYear() === target.getFullYear() && t.getMonth() === target.getMonth()) setSelected(today);
    else setSelected(toDateKey(target));
  };
  const shiftMonth = (d: number) => goMonth(year, month0 + d);

  const shiftWeek = (d: number) => {
    setSelected(addDays(selected, d * 7));
  };

  const isToday = selected === todayKey();
  const incomeTotal = dayTotal?.income ?? 0;
  const expenseTotal = dayTotal?.expense ?? 0;

  return (
    <main className="page home-page" {...ptrBind}>
      {/* 下拉刷新指示器（浮動膠囊，零佈局重繪硬體加速） */}
      <div
        ref={indicatorRef}
        className={`ptr-indicator${refreshing ? ' refreshing' : armed ? ' armed' : ''}`}
        aria-live="polite"
      >
        <span className="ptr-pill">
          {!result && <span className="ptr-spinner" aria-hidden="true" />}
          <span>{result?.message ?? (refreshing ? '同步更新中…' : armed ? '放開立即同步' : '下拉同步')}</span>
        </span>
      </div>

      {/* 頂部功能列：月份選取 + 動作按鈕 */}
      <header className="home-topbar" key={travelProject ? 'travel' : 'normal'}>
        {travelProject ? (
          <span className="month-selector-text num travel-topbar-range" aria-label="旅程日期">
            {Number(travelProject.start.slice(5, 7))}/{Number(travelProject.start.slice(8, 10))}
            {' – '}
            {travelProject.end ? `${Number(travelProject.end.slice(5, 7))}/${Number(travelProject.end.slice(8, 10))}` : '返程未定'}
          </span>
        ) : (
          <button
            className="month-selector-btn"
            aria-label={`選擇月份，目前 ${year} 年 ${month0 + 1} 月`}
            aria-haspopup="dialog"
            onClick={() => { haptic('selection'); setMonthOpen(true); }}
          >
            <span className="month-selector-text num">{year} 年 {month0 + 1} 月</span>
            <Icon name="chevronD" size={14} className="month-selector-icon" />
          </button>
        )}

        <div className="home-topbar-actions">
          {travelProjects && travelProjects.length > 0 && (
            <button
              className="travel-mode-pill"
              onClick={() => {
                haptic('selection');
                set('travelModeProjectId', travelProject ? null : travelProjects[0].id);
              }}
            >
              <Icon name="compass" size={13} />
              <span>{travelProject ? '一般模式' : '旅遊模式'}</span>
            </button>
          )}
          {!isToday && (
            <button className="chip-today-btn" onClick={() => { haptic('light'); setSelected(todayKey()); }}>
              今天
            </button>
          )}
          <button className="icon-btn" aria-label="搜尋" onClick={() => { haptic('selection'); navigate('/search'); }}>
            <Icon name="search" />
          </button>
          <button
            className="icon-btn"
            aria-label={`提醒${unread ? `（${unread} 則未讀）` : ''}`}
            onClick={() => { haptic('selection'); navigate('/reminders'); }}
            style={{ position: 'relative' }}
          >
            <Icon name="bell" />
            {unread > 0 && <span className="badge" aria-hidden="true">{unread > 9 ? '9+' : unread}</span>}
          </button>
        </div>
      </header>

      {/* 桌機寬屏：右側看板（hero＋收件匣＋快覽）sticky；手機用 display:contents＋order 維持原本直向順序 */}
      <div className="home-side">
      {travelProject ? (
        <TravelHero
          project={travelProject}
          onSwitchNormal={() => set('travelModeProjectId', null)}
          onAddTripExpense={() => openAdd({ date: todayKey(), projectId: travelProject.id, currency: travelProject.currency })}
          onViewProject={() => navigate(`/plan/projects/${travelProject.id}`)}
        />
      ) : (
        <HomeHero
          selected={selected}
          mode={effectiveCalendarMode}
          pnlSummary={pnlData.monthSummary}
        />
      )}

      {/* 收件匣：自動記帳的待確認項目，放在首頁隨時核對；旅遊模式下隱藏（旅程帳目走時間軸） */}
      {!travelProject && <Suspense fallback={null}><HomeInbox /></Suspense>}
      {!desktop && <nav className="home-quick-actions" aria-label="首頁快捷操作">
        <button type="button" className="touch-shortcut" onClick={() => { haptic('selection'); openVoice(); }}><Icon name="mic" size={19} />語音記帳</button>
        <button type="button" className="touch-shortcut" onClick={() => { haptic('selection'); useChat.getState().setOpen(true); }}><Icon name="sparkles" size={19} />Cilo</button>
        <button type="button" className="touch-shortcut" disabled={refreshing} onClick={() => void refresh()}><Icon name="repeat" size={19} />同步</button>
      </nav>}

      {/* 快覽（今日可用、預算、淨資產…可在右上角自訂）；旅遊模式下隱藏一般日常快覽 */}
      {!travelProject && (
        <div className="home-lower" aria-label="快覽">
          <div className="home-widgets-head">
            <span className="section-title">快覽</span>
            <button type="button" className="home-widgets-edit" onClick={() => navigate('/settings/widgets')}>
              自訂
            </button>
          </div>
          {homeWidgets.length > 0 && <Suspense fallback={null}><Widgets /></Suspense>}
        </div>
      )}
      </div>

      <div className="home-main">
      {travelProject ? (
        <TravelTimeline project={travelProject} cats={cats.map} accounts={accounts.map} tags={tags.map} />
      ) : (
        <>
      {/* 膠囊週曆（可平滑展開為全月，支援記帳與盈虧雙模式；旅遊模式下隱藏盈虧切換） */}
      <Calendar
        year={year}
        month0={month0}
        selected={selected}
        weekStart={weekStart}
        dayTotals={stat?.byDay ?? new Map()}
        daysWithRecords={stat?.days ?? new Set()}
        collapsed={desktop ? false : calendarCollapsed}
        mode={effectiveCalendarMode}
        hidePnlToggle={Boolean(travelProject) || !hasInvestments}
        pnlDays={pnlData.days}
        monthPnlSummary={pnlData.monthSummary}
        onSelect={setSelected}
        onMonthShift={shiftMonth}
        onWeekShift={shiftWeek}
        onToggleCollapse={() => set('calendarCollapsed', !calendarCollapsed)}
        onModeChange={setCalendarMode}
      />

      {/* 當日：一行標題（記帳模式：支出／收入；盈虧模式：分幣別投資淨利淨損） */}
      <div className="day-head">
        <div className="day-head-title">
          <span className="date-text num">{Number(selected.slice(5, 7))}/{Number(selected.slice(8))}</span>
          <span className="weekday-text">{WEEK_NAMES[sel.getDay()]}</span>
          {isToday && <span className="today-badge">今天</span>}
        </div>
        {effectiveCalendarMode === 'ledger' ? (
          <div className="day-head-sum num">
            <span>支出 <Amount minor={expenseTotal} currency={baseCurrency} tone="none" opts={{ decimals: 0 }} /></span>
            {incomeTotal > 0 && <span>收入 <Amount minor={incomeTotal} currency={baseCurrency} tone="pos" opts={{ decimals: 0 }} /></span>}
          </div>
        ) : (
          <div className="day-head-sum num pnl-head-sum">
            {selectedDayPnl && selectedDayPnl.currencies.length > 0 ? (
              selectedDayPnl.currencies.map((c) => {
                const isPos = c.pnlMinor > 0;
                const isNeg = c.pnlMinor < 0;
                const tone = isPos ? 'pos' : isNeg ? 'neg' : 'flat';
                const clampedPct = Math.max(-999.9, Math.min(999.9, Number.isFinite(c.pnlPct) ? c.pnlPct : 0));
                const pctStr = `${clampedPct >= 0 ? '+' : ''}${clampedPct.toFixed(1)}%`;
                return (
                  <span key={c.currency} className={`pnl-head-pill ${hideAmounts ? 'flat' : tone}`}>
                    <Amount minor={c.pnlMinor} currency={c.currency} opts={{ sign: 'always' }} />
                    {!hideAmounts && <span className="pnl-head-pct">({pctStr})</span>}
                  </span>
                );
              })
            ) : (
              <span className="pnl-head-empty">本日無持股波動</span>
            )}
          </div>
        )}
        {effectiveCalendarMode === 'ledger' ? (
          <button className="day-head-all" onClick={() => navigate('/ledger')} aria-label="全部帳目">
            全部 <Icon name="chevronR" size={14} />
          </button>
        ) : (
          <button className="day-head-all" onClick={() => navigate('/invest')} aria-label="投資總覽">
            投資總覽 <Icon name="chevronR" size={14} />
          </button>
        )}
      </div>

      {/* 當日帳目明細清單 或 股票明細清單 */}
      {effectiveCalendarMode === 'ledger' ? (
        <section className="day-ledger-section" aria-label="當日帳目明細">
          {!items || cats.loading || accounts.loading ? (
            <SkeletonRows n={3} />
          ) : items.length === 0 ? (
            <div className="day-empty-compact">這天尚無記帳紀錄，點下方「＋」新增</div>
          ) : (
            <div className="day-ledger-list" key={selected}>
              {items.map((it) => (
                <LedgerRow key={it.id} item={it} cats={cats.map} accounts={accounts.map} tags={tags.map} />
              ))}
            </div>
          )}
        </section>
      ) : (
        <section className="day-ledger-section day-pnl-section" aria-label="當日股票明細">
          {!selectedDayPnl || selectedDayPnl.stocks.length === 0 ? (
            <EmptyState
              emoji="📈"
              title="這天無股票交易或持股波動"
              text="這天未進行股票平倉，股市亦無收盤變動或無持股。"
              action={<button className="btn tinted small" onClick={() => navigate('/invest')}>查看投資組合</button>}
            />
          ) : (
            <>
              <button
                type="button"
                className="pnl-list-toggle"
                aria-expanded={pnlListOpen}
                onClick={() => { haptic('selection'); setPnlListOpen((v) => !v); }}
              >
                <span>當日持股明細（{selectedDayPnl.stocks.length}）</span>
                <Icon name={pnlListOpen ? 'up' : 'chevronD'} size={14} />
              </button>
              {pnlListOpen && (
                <div className="day-pnl-list">
              {selectedDayPnl.stocks.map((s) => {
                const isPos = s.pnlMinor > 0;
                const isNeg = s.pnlMinor < 0;
                const tone = isPos ? 'pos' : isNeg ? 'neg' : 'flat';
                return (
                  <button
                    key={s.stockId}
                    type="button"
                    className="day-stock-card"
                    onClick={() => {
                      haptic('light');
                      navigate(`/invest/stock/${s.stockId}`);
                    }}
                  >
                    <div className="stock-card-left">
                      <div className="stock-card-title-row">
                        <span className="stock-card-name">{s.name}</span>
                        <span className="stock-card-symbol num">{s.symbol}</span>
                        <span className="stock-card-market chip">{s.market}</span>
                      </div>
                      <div className="stock-card-sub">
                        {s.trades.length > 0 ? (
                          <span className="stock-card-action">
                            {s.tradeType === 'buy' ? '買進' : s.tradeType === 'sell' ? '賣出' : '當沖沖銷'} {s.tradeShares} 股
                            {s.tradePrice && !hideAmounts ? ` @ $${s.tradePrice}` : ''}
                          </span>
                        ) : (
                          <span className="stock-card-held">
                            持股 {s.heldShares} 股{!hideAmounts && ` · 收盤 $${s.closePriceDec}`}
                            {s.priceChangePct !== undefined ? ` (${s.priceChangePct >= 0 ? '+' : ''}${s.priceChangePct.toFixed(2)}%)` : ''}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="stock-card-right num">
                      <div className={`stock-card-pnl ${hideAmounts ? 'flat' : tone}`}>
                        <Amount minor={s.pnlMinor} currency={s.currency} opts={{ sign: 'always' }} />
                      </div>
                      {s.realizedMinor !== 0 && s.unrealizedChangeMinor !== 0 ? (
                        <div className="stock-card-pnl-sub">
                          已實現 <Amount minor={s.realizedMinor} currency={s.currency} opts={{ sign: 'always' }} />
                        </div>
                      ) : s.realizedMinor !== 0 ? (
                        <div className="stock-card-pnl-sub">已實現平倉</div>
                      ) : (
                        <div className="stock-card-pnl-sub">持股收盤波動</div>
                      )}
                    </div>
                  </button>
                );
              })}
                </div>
              )}
            </>
          )}
        </section>
      )}
        </>
      )}
      </div>

      <MonthPicker open={monthOpen} onClose={() => setMonthOpen(false)} year={year} month0={month0} onPick={goMonth} />
      {onboarded && gestureTourDone === false && <GestureTour desktop={desktop} />}
    </main>
  );
}
