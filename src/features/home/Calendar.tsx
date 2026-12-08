/**
 * Aster 膠囊週曆（Weekly Glance Strip）與全月展開檢視。
 * - 採用 3 頁式 GPU 硬體加速軌道（translate3d），手指與滑鼠拖曳時 0 React 渲染，即時跟隨。
 * - 放開時依手指速度決定動畫長短（快甩就快、慢放就柔和），動畫結束後在同一個畫面更新內換內容並歸位，不會閃一下。
 * - 週曆 ⇄ 整月：容器高度用 WAAPI 平滑展開／收合，舊內容留一份「殘影」淡出、新內容從選取日那一列的位置滑開，像 iOS 行事曆。
 * - 微型小光點（•）採絕對定位鎖定底部基準線，藍點（支出）與紅點（收入）保證像素級水平置中。
 */
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { addDays, fromDateKey, monthGrid, todayKey, type CalendarCell } from '@/domain/period';
import type { Totals } from '@/domain/ledger';
import { currencyInfo, fromMinor } from '@/domain/money';
import type { DayPnlResult, MonthPnlSummary } from '@/domain/invest/pnlCalendar';
import { formatPnlCompact, formatPnlPct } from '@/domain/invest/pnlCalendar';
import { haptic } from '@/services/haptics';
import { Icon } from '@/ui/Icon';
import { useSettings } from '@/stores/settings';

const SHORT_WEEK_LABELS = ['日', '一', '二', '三', '四', '五', '六'];

function pnlTint(pnl?: DayPnlResult): string {
  const amounts = pnl?.currencies.map(({ pnlMinor }) => pnlMinor).filter(Boolean) ?? [];
  if (!amounts.length) return '';
  if (amounts.every((amount) => amount > 0)) return 'pnl-tint-pos';
  if (amounts.every((amount) => amount < 0)) return 'pnl-tint-neg';
  return '';
}

function daysBetween(a: string, b: string): number {
  return Math.round((fromDateKey(b).getTime() - fromDateKey(a).getTime()) / 86_400_000);
}

export function trimTrailingOutMonthRow(cells: CalendarCell[]): CalendarCell[] {
  if (cells.length >= 42 && cells.slice(35, 42).every((c) => !c.inMonth)) {
    return cells.slice(0, 35);
  }
  return cells;
}

export type CalendarMode = 'ledger' | 'pnl';

interface Props {
  year: number;
  month0: number;
  selected: string;
  weekStart: 0 | 1;
  dayTotals: Map<string, Totals>;
  daysWithRecords: Set<string>;
  collapsed: boolean;
  mode?: CalendarMode;
  hidePnlToggle?: boolean;
  pnlDays?: Map<string, DayPnlResult>;
  monthPnlSummary?: MonthPnlSummary;
  onSelect: (key: string) => void;
  onMonthShift: (delta: number) => void;
  onWeekShift: (delta: number) => void;
  onToggleCollapse: () => void;
  onModeChange?: (mode: CalendarMode) => void;
}

export function Calendar({
  year,
  month0,
  selected,
  weekStart,
  dayTotals,
  daysWithRecords,
  collapsed,
  mode = 'ledger',
  hidePnlToggle = false,
  pnlDays,
  monthPnlSummary,
  onSelect,
  onMonthShift,
  onWeekShift,
  onToggleCollapse,
  onModeChange,
}: Props) {
  const today = todayKey();
  const hideAmounts = useSettings((s) => s.hideAmounts);

  // 星期標籤順序
  const orderedLabels = useMemo(() => {
    return weekStart === 1
      ? [...SHORT_WEEK_LABELS.slice(1), SHORT_WEEK_LABELS[0]]
      : SHORT_WEEK_LABELS;
  }, [weekStart]);

  // 連續連結式週曆（以 weekAnchor 為中心前後各 30 天，共 61 天；滑近邊緣無縫延伸）
  const [weekAnchor, setWeekAnchor] = useState(selected);
  const weekScrollRef = useRef<HTMLDivElement | null>(null);
  const scrollRestoreRef = useRef<{ date: string; offsetInVp: number } | null>(null);
  const didInitialCenter = useRef(false);

  useLayoutEffect(() => {
    if (Math.abs(daysBetween(weekAnchor, selected)) > 20) {
      scrollRestoreRef.current = null;
      didInitialCenter.current = false;
      setWeekAnchor(selected);
    }
  }, [selected, weekAnchor]);

  const weekRibbonDays = useMemo(
    () => Array.from({ length: 61 }, (_, i) => addDays(weekAnchor, i - 30)),
    [weekAnchor],
  );

  useLayoutEffect(() => {
    if (!collapsed) {
      didInitialCenter.current = false;
      return;
    }
    const el = weekScrollRef.current;
    if (!el) return;

    if (scrollRestoreRef.current) {
      const { date, offsetInVp } = scrollRestoreRef.current;
      scrollRestoreRef.current = null;
      const anchorPill = el.querySelector(`[data-date="${date}"]`) as HTMLElement | null;
      if (anchorPill) {
        el.scrollLeft = anchorPill.offsetLeft - offsetInVp;
      }
      return;
    }

    const pill = el.querySelector(`[data-date="${selected}"]`) as HTMLElement | null;
    if (!pill) return;
    const targetLeft = Math.max(0, pill.offsetLeft - (el.clientWidth - pill.offsetWidth) / 2);
    if (!didInitialCenter.current) {
      didInitialCenter.current = true;
      el.style.scrollSnapType = 'none';
      el.scrollLeft = targetLeft;
      void el.offsetWidth;
      requestAnimationFrame(() => { el.style.scrollSnapType = ''; });
      return;
    }
    const pillLeft = pill.offsetLeft;
    const pillRight = pillLeft + pill.offsetWidth;
    const viewLeft = el.scrollLeft;
    const viewRight = viewLeft + el.clientWidth;
    if (pillLeft < viewLeft + 24 || pillRight > viewRight - 24) {
      if (typeof el.scrollTo === 'function') {
        el.scrollTo({ left: targetLeft, behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
      } else {
        el.scrollLeft = targetLeft;
      }
    }
  }, [collapsed, selected, weekAnchor]);

  const handleWeekScroll = () => {
    const el = weekScrollRef.current;
    if (!el || scrollRestoreRef.current) return;
    const maxScroll = el.scrollWidth - el.clientWidth;
    if (maxScroll <= 0) return;
    const nearLeft = el.scrollLeft < 200;
    const nearRight = el.scrollLeft > maxScroll - 200;
    if (!nearLeft && !nearRight) return;

    const pills = el.querySelectorAll<HTMLElement>('.cal-pill[data-date]');
    let anchorPill: HTMLElement | null = null;
    for (const p of pills) {
      if (p.offsetLeft + p.offsetWidth > el.scrollLeft) {
        anchorPill = p;
        break;
      }
    }
    const anchorDate = anchorPill?.dataset.date;
    if (!anchorPill || !anchorDate) return;
    scrollRestoreRef.current = {
      date: anchorDate,
      offsetInVp: anchorPill.offsetLeft - el.scrollLeft,
    };
    setWeekAnchor((prev) => addDays(prev, nearLeft ? -21 : 21));
  };

  // 月曆 3 頁：前一月、當月、下一月
  const { prevMonthCells, currMonthCells, nextMonthCells, prevLabel, currLabel, nextLabel } = useMemo(() => {
    const p = new Date(year, month0 - 1, 1);
    const n = new Date(year, month0 + 1, 1);
    const pY = p.getFullYear();
    const pM = p.getMonth();
    const nY = n.getFullYear();
    const nM = n.getMonth();

    return {
      prevMonthCells: trimTrailingOutMonthRow(monthGrid(pY, pM, weekStart)),
      currMonthCells: trimTrailingOutMonthRow(monthGrid(year, month0, weekStart)),
      nextMonthCells: trimTrailingOutMonthRow(monthGrid(nY, nM, weekStart)),
      prevLabel: `${pY} 年 ${pM + 1} 月`,
      currLabel: `${year} 年 ${month0 + 1} 月`,
      nextLabel: `${nY} 年 ${nM + 1} 月`,
    };
  }, [year, month0, weekStart]);

  // DOM 軌道與手勢控制
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const morph = useRef<{ ghost: HTMLElement; oldH: number; oldTop: number; oldVpH: number; row: number } | null>(null);

  const dragStart = useRef<{ x: number; y: number; time: number } | null>(null);
  const last = useRef({ x: 0, t: 0, v: 0 });
  const isDragging = useRef(false);
  const isAnimating = useRef(false);
  const justSwiped = useRef(false);
  const wheelLock = useRef<number>(0);

  // 滑動轉場：先播完位移動畫，動畫結束後「同一個畫面更新」內才換內容並把軌道歸位（見下方 useLayoutEffect），
  // 不會出現舊內容閃一下的跳動。放開時依手指速度決定動畫長短，快甩就快、慢放就柔和。
  const settle = useRef<(() => void) | null>(null);
  const cancelTransition = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => cancelTransition.current?.(), []);
  const queuedShift = useRef(0);
  const animateTo = (dir: 1 | -1 | 0, velocity = 0) => {
    if (!viewportRef.current || !trackRef.current) return;
    cancelTransition.current?.();
    queuedShift.current += dir;
    const shift = queuedShift.current;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      resetTrack();
      if (shift) (collapsed ? onWeekShift : onMonthShift)(shift);
      return;
    }
    const width = viewportRef.current.clientWidth;
    const track = trackRef.current;
    isAnimating.current = true;

    const targetPx = shift > 0 ? -2 * width : shift < 0 ? 0 : -width;
    const current = new DOMMatrixReadOnly(getComputedStyle(track).transform).m41;
    const remain = Math.abs(targetPx - current);
    // 柔順減速：甩動時依速度與剩餘距離動態配比，落在 220～340ms 舒適黃金區間；手動點擊或無初速給予 280ms
    const ms = velocity > 0.15
      ? Math.round(Math.min(340, Math.max(220, remain / Math.max(0.45, velocity))))
      : 280;
    track.style.transition = `transform ${ms}ms cubic-bezier(0.16, 1, 0.3, 1)`;
    track.style.transform = `translate3d(${targetPx}px, 0, 0)`;

    const cancel = () => {
      track.removeEventListener('transitionend', onEnd);
      window.clearTimeout(fallback);
      cancelTransition.current = null;
    };
    const finish = () => {
      cancel();
      if (!shift) { resetTrack(); return; }
      // 換內容；軌道歸位由 useLayoutEffect 在內容更新的同一個 commit 完成
      settle.current = () => { settle.current = null; };
      if (collapsed) onWeekShift(shift);
      else onMonthShift(shift);
      // 保險：父層狀態沒變（沒有觸發重繪）時也要歸位
      requestAnimationFrame(() => requestAnimationFrame(() => { if (settle.current) resetTrack(); }));
    };
    const onEnd = (e: TransitionEvent) => { if (e.target === track && e.propertyName === 'transform') finish(); };
    track.addEventListener('transitionend', onEnd);
    const fallback = window.setTimeout(finish, ms + 80);
    cancelTransition.current = cancel;
  };

  const resetTrack = () => {
    cancelTransition.current?.();
    queuedShift.current = 0;
    const track = trackRef.current;
    if (!track) return;
    track.style.transition = 'none';
    track.style.transform = 'translate3d(-33.333333%, 0, 0)';
    settle.current = null;
    isAnimating.current = false;
  };
  // 日期或月份換了、新內容已經在 DOM 裡：同一個畫面立刻把軌道歸位到中間頁
  useLayoutEffect(() => { if (isAnimating.current) resetTrack(); }, [selected, year, month0, collapsed, weekStart]);

  // 展開／收合：先記下舊內容（殘影）與高度，狀態換掉後在同一個 commit 內開始動畫
  const toggle = () => {
    haptic('light');
    const c = containerRef.current, vp = viewportRef.current;
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (c && vp && typeof c.animate === 'function' && !reduce) {
      c.getAnimations().forEach((a) => a.finish()); // 上一段還沒播完就先收尾
      const ghost = vp.cloneNode(true) as HTMLElement;
      ghost.setAttribute('aria-hidden', 'true');
      ghost.querySelectorAll('button').forEach((b) => b.setAttribute('tabindex', '-1'));
      const idx = collapsed ? -1 : currMonthCells.findIndex((x) => x.key === selected);
      morph.current = { ghost, oldH: c.offsetHeight, oldTop: vp.offsetTop, oldVpH: vp.offsetHeight, row: idx >= 0 ? Math.floor(idx / 7) : 0 };
    }
    onToggleCollapse();
  };
  useLayoutEffect(() => {
    const m = morph.current;
    morph.current = null;
    const c = containerRef.current, vp = viewportRef.current;
    if (!m || !c || !vp) return;
    const EASE = 'cubic-bezier(0.16, 1, 0.3, 1)'; // 流體減速曲線：俐落、順滑、不生硬
    const D = 340;
    const newH = c.offsetHeight;
    const newTop = vp.offsetTop;
    const expanding = !collapsed;
    // 選取日那一列：展開時在新月曆裡，收合時在舊月曆（殘影）裡
    const idx = expanding ? currMonthCells.findIndex((x) => x.key === selected) : -1;
    const row = expanding ? Math.max(0, Math.floor(idx / 7)) : m.row;
    const rows = Math.max(1, currMonthCells.length / 7);
    const rowH = (expanding ? vp.offsetHeight : m.oldVpH) / rows;
    const dTop = m.oldTop - newTop;
    c.style.overflow = 'hidden';
    const hAnim = c.animate([{ height: `${m.oldH}px` }, { height: `${newH}px` }], { duration: D, easing: EASE });
    const centerWeekPill = () => {
      const ws = weekScrollRef.current;
      if (!ws) return;
      const p = ws.querySelector(`[data-date="${selected}"]`) as HTMLElement | null;
      if (!p) return;
      const targetLeft = Math.max(0, p.offsetLeft - (ws.clientWidth - p.offsetWidth) / 2);
      ws.style.scrollSnapType = 'none';
      ws.scrollLeft = targetLeft;
      void ws.offsetWidth;
      requestAnimationFrame(() => { ws.style.scrollSnapType = ''; });
    };
    const clean = () => {
      c.style.overflow = '';
      m.ghost.remove();
      if (!expanding) centerWeekPill();
    };
    hAnim.onfinish = clean;
    hAnim.oncancel = clean;
    // 殘影：留在原位，往「選取日那一列」的位置收攏並淡出
    const gh = m.ghost;
    gh.style.position = 'absolute'; gh.style.left = '0'; gh.style.right = '0'; gh.style.top = `${m.oldTop}px`; gh.style.pointerEvents = 'none';
    c.appendChild(gh);
    const ghostTo = expanding ? newTop - m.oldTop + row * rowH : -row * rowH;
    gh.animate([{ transform: 'translateY(0)', opacity: 1 }, { transform: `translateY(${ghostTo}px)`, opacity: 0 }], { duration: D, easing: EASE, fill: 'forwards' });
    // 新內容：展開月曆時由選取日位置滑開；收合為週曆時僅淡入（避免 WebKit 橫向捲動容器被合成層裁切）
    if (expanding) {
      const vpFrom = dTop - row * rowH;
      vp.animate([{ transform: `translateY(${vpFrom}px)`, opacity: 0 }, { transform: 'translateY(0)', opacity: 1 }], { duration: D, easing: EASE });
    } else {
      requestAnimationFrame(centerWeekPill);
    }
    c.querySelector('.cal-week-header')?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: D, easing: EASE });
    // 展開／收合鈕跟著容器底邊走，不會先消失再冒出來
    c.querySelector('.cal-toggle-bar')?.animate([{ transform: `translateY(${m.oldH - newH}px)` }, { transform: 'translateY(0)' }], { duration: D, easing: EASE });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collapsed]);

  // 指標按下（滑鼠、觸控）：週曆模式使用原生橫向捲動，不攔截手勢
  const handlePointerDown = (e: React.PointerEvent) => {
    if (collapsed || isAnimating.current) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    dragStart.current = { x: e.clientX, y: e.clientY, time: performance.now() };
    last.current = { x: e.clientX, t: performance.now(), v: 0 };
    isDragging.current = false;
  };

  // 指標移動（直接更新 DOM transform，0 React 重新渲染）
  const handlePointerMove = (e: React.PointerEvent) => {
    if (collapsed || !dragStart.current || isAnimating.current || !viewportRef.current || !trackRef.current) return;
    const dx = e.clientX - dragStart.current.x;
    const dy = e.clientY - dragStart.current.y;

    if (!isDragging.current) {
      if (Math.abs(dx) > 6 && Math.abs(dx) > Math.abs(dy) * 1.1) {
        isDragging.current = true;
        try {
          (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        } catch {
          /* ignore */
        }
      }
    }

    if (isDragging.current) {
      const now = performance.now();
      const dt = now - last.current.t;
      if (dt > 0) {
        const instantV = (e.clientX - last.current.x) / dt;
        last.current = { x: e.clientX, t: now, v: 0.65 * last.current.v + 0.35 * instantV };
      } else {
        last.current.x = e.clientX;
      }
      const width = viewportRef.current.clientWidth;
      let clampedDx = dx;
      if (Math.abs(dx) > width) {
        const sign = dx < 0 ? -1 : 1;
        const over = Math.abs(dx) - width;
        clampedDx = sign * (width + over * 0.4);
      }
      trackRef.current.style.transition = 'none';
      trackRef.current.style.transform = `translate3d(${-width + clampedDx}px, 0, 0)`;
    }
  };

  // 指標放開：位移夠大或甩得夠快就換頁，否則彈回
  const handlePointerUp = (e: React.PointerEvent) => {
    if (collapsed || !dragStart.current || isAnimating.current) return;
    const dx = e.clientX - dragStart.current.x;
    const wasDrag = isDragging.current;
    const v = last.current.v; // px/ms，往右為正

    dragStart.current = null;
    isDragging.current = false;

    try {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }

    if (wasDrag) {
      justSwiped.current = true;
      window.setTimeout(() => { justSwiped.current = false; }, 80);
      const width = viewportRef.current?.clientWidth ?? 320;
      const flick = Math.abs(v) > 0.22; // 輕甩門檻更靈敏
      // 位移達 13% 或輕輕一甩即順暢換頁
      if (dx < -width * 0.13 || (flick && v < 0 && dx < -12)) animateTo(1, Math.abs(v));
      else if (dx > width * 0.13 || (flick && v > 0 && dx > 12)) animateTo(-1, Math.abs(v));
      else animateTo(0, Math.abs(v));
    }
  };

  const handlePointerCancel = (e: React.PointerEvent) => {
    if (collapsed || !dragStart.current || isAnimating.current) return;
    const wasDrag = isDragging.current;
    dragStart.current = null;
    isDragging.current = false;
    try {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    if (wasDrag) animateTo(0, 0);
  };

  // 觸控板左右滑動（Mac 雙指水平捲動）
  const handleWheel = (e: React.WheelEvent) => {
    if (collapsed || isAnimating.current || isDragging.current) return;
    if (Date.now() < wheelLock.current) return;
    if (Math.abs(e.deltaX) > 22 && Math.abs(e.deltaX) > Math.abs(e.deltaY) * 1.2) {
      wheelLock.current = Date.now() + 380;
      animateTo(e.deltaX > 0 ? 1 : -1);
    }
  };

  // 繪製連續連結式週曆膠囊
  const renderWeekSlide = (days: string[], selDate: string) => (
    <div className="cal-week-grid" role="grid" aria-label="週曆">
    <div ref={weekScrollRef} className="cal-week-strip cal-week-scroll" role="row" onScroll={handleWeekScroll}>
      {days.map((k) => {
        const d = fromDateKey(k);
        const dayNum = d.getDate();
        const weekday = d.getDay();
        const isToday = k === today;
        const isSelected = k === selDate;
        const has = daysWithRecords.has(k);
        const t = dayTotals.get(k);
        const hasExp = (t?.expense ?? 0) > 0;
        const hasInc = (t?.income ?? 0) > 0;
        const isWeekend = weekday === 0 || weekday === 6;

        const pnl = pnlDays?.get(k);
        const hasPnl = mode === 'pnl' && pnl && pnl.hasActivity && pnl.currencies.length > 0;
        const pnlTintClass = hasPnl && !hideAmounts ? pnlTint(pnl) : '';

        return (
          <button
            key={k}
            data-date={k}
            role="gridcell"
            className={`cal-pill ${mode === 'pnl' ? 'pnl-mode' : ''} ${(mode === 'pnl' ? !hasPnl : !has) ? 'cal-empty' : ''} ${isSelected ? 'selected' : ''} ${isToday ? 'today' : ''} ${isWeekend ? 'weekend' : ''} ${pnlTintClass}`}
            onClick={(e) => {
              if (justSwiped.current) {
                e.preventDefault();
                e.stopPropagation();
                return;
              }
              if (isAnimating.current) resetTrack();
              if (k !== selDate) haptic('selection');
              onSelect(k);
            }}
            aria-selected={isSelected}
            aria-label={`${k}${mode === 'pnl' ? (hasPnl ? '，有損益' : '') : has ? '，有紀錄' : ''}`}
          >
            <span className={dayNum === 1 ? 'cal-pill-day cal-pill-month-start' : 'cal-pill-day'}>
              {dayNum === 1 ? `${d.getMonth() + 1}月` : SHORT_WEEK_LABELS[weekday]}
            </span>
            <span className="cal-pill-num num">{dayNum}</span>
            {mode === 'ledger' ? (
              <span className="cal-pill-dots" aria-hidden="true">
                {hasExp && <i className="dot exp" />}
                {hasInc && <i className="dot inc" />}
                {!hasExp && !hasInc && has && <i className="dot other" />}
              </span>
            ) : hasPnl && hideAmounts ? <span className="cal-pnl-amt" aria-hidden="true">••••</span> : hasPnl && pnl ? (
              <div className="cal-cell-pnl num" aria-hidden="true">
                {pnl.currencies.length === 1 ? (
                  <>
                    <span className={`cal-pnl-amt ${pnl.currencies[0].pnlMinor > 0 ? 'pos' : pnl.currencies[0].pnlMinor < 0 ? 'neg' : 'flat'}`}>
                      {formatPnlCompact(pnl.currencies[0])}
                    </span>
                    <span className={`cal-pnl-pct ${pnl.currencies[0].pnlMinor > 0 ? 'pos' : pnl.currencies[0].pnlMinor < 0 ? 'neg' : 'flat'}`}>
                      {formatPnlPct(pnl.currencies[0].pnlPct)}
                    </span>
                  </>
                ) : (
                  <div className="cal-cell-pnl-dual">
                    <span className={`cal-pnl-amt ${pnl.currencies[0].pnlMinor > 0 ? 'pos' : pnl.currencies[0].pnlMinor < 0 ? 'neg' : 'flat'}`}>
                      {formatPnlCompact(pnl.currencies[0], true)}
                    </span>
                    <span className={`cal-pnl-amt ${pnl.currencies[1].pnlMinor > 0 ? 'pos' : pnl.currencies[1].pnlMinor < 0 ? 'neg' : 'flat'}`}>
                      {formatPnlCompact(pnl.currencies[1], true)}
                    </span>
                  </div>
                )}
              </div>
            ) : null}
          </button>
        );
      })}
    </div>
    </div>
  );

  // 繪製單月 42 格（以 7 格一列包裹 role="row" + display:contents，維持 ARIA grid 階層與 CSS 7 欄排版）
  const renderMonthSlide = (cells: CalendarCell[], selDate: string, label: string) => (
    <div className={`cal-grid ${mode === 'pnl' ? 'cal-grid-pnl' : ''}`} role="grid" aria-label={label}>
      {Array.from({ length: Math.ceil(cells.length / 7) }, (_, rowIdx) => (
        <div key={rowIdx} role="row" style={{ display: 'contents' }}>
          {cells.slice(rowIdx * 7, rowIdx * 7 + 7).map((c) => {
            const t = dayTotals.get(c.key);
            const has = daysWithRecords.has(c.key);
            const hasExp = (t?.expense ?? 0) > 0;
            const hasInc = (t?.income ?? 0) > 0;
            const isToday = c.key === today;
            const isSelected = c.key === selDate;
            const isWeekend = c.weekday === 0 || c.weekday === 6;

            const pnl = pnlDays?.get(c.key);
            const hasPnl = mode === 'pnl' && pnl && pnl.hasActivity && pnl.currencies.length > 0;
            const pnlTintClass = hasPnl && !hideAmounts ? pnlTint(pnl) : '';

            return (
              <button
                key={c.key}
                className={`cal-grid-cell ${mode === 'pnl' ? 'pnl-mode' : ''} ${c.inMonth ? '' : 'out'} ${(mode === 'pnl' ? !hasPnl : !has) ? 'cal-empty' : ''} ${isToday ? 'today' : ''} ${isSelected ? 'selected' : ''} ${isWeekend ? 'weekend' : ''} ${pnlTintClass}`}
                role="gridcell"
                aria-selected={isSelected}
                aria-label={`${c.key}${mode === 'pnl' ? (hasPnl ? '，有損益' : '') : has ? '，有紀錄' : ''}`}
                onClick={(e) => {
                  if (justSwiped.current) {
                    e.preventDefault();
                    e.stopPropagation();
                    return;
                  }
                  if (isAnimating.current) resetTrack();
                  if (c.key !== selDate) haptic('selection');
                  onSelect(c.key);
                }}
              >
                <span className="cal-grid-num num">
                  {c.day === 1 ? `${Number(c.key.slice(5, 7))}月` : c.day}
                </span>
                {mode === 'ledger' ? (
                  <span className="cal-pill-dots" aria-hidden="true">
                    {hasExp && <i className="dot exp" />}
                    {hasInc && <i className="dot inc" />}
                    {!hasExp && !hasInc && has && <i className="dot other" />}
                  </span>
                ) : hasPnl && hideAmounts ? <span className="cal-pnl-amt" aria-hidden="true">••••</span> : hasPnl && pnl ? (
                  <div className="cal-cell-pnl num" aria-hidden="true">
                    {pnl.currencies.length === 1 ? (
                      <>
                        <span className={`cal-pnl-amt ${pnl.currencies[0].pnlMinor > 0 ? 'pos' : pnl.currencies[0].pnlMinor < 0 ? 'neg' : 'flat'}`}>
                          {formatPnlCompact(pnl.currencies[0])}
                        </span>
                        <span className={`cal-pnl-pct ${pnl.currencies[0].pnlMinor > 0 ? 'pos' : pnl.currencies[0].pnlMinor < 0 ? 'neg' : 'flat'}`}>
                          {formatPnlPct(pnl.currencies[0].pnlPct)}
                        </span>
                      </>
                    ) : (
                      <div className="cal-cell-pnl-dual">
                        <span className={`cal-pnl-amt ${pnl.currencies[0].pnlMinor > 0 ? 'pos' : pnl.currencies[0].pnlMinor < 0 ? 'neg' : 'flat'}`}>
                          {formatPnlCompact(pnl.currencies[0], true)}
                        </span>
                        <span className={`cal-pnl-amt ${pnl.currencies[1].pnlMinor > 0 ? 'pos' : pnl.currencies[1].pnlMinor < 0 ? 'neg' : 'flat'}`}>
                          {formatPnlCompact(pnl.currencies[1], true)}
                        </span>
                      </div>
                    )}
                  </div>
                ) : null}
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );

  return (
    <div
      ref={containerRef}
      className={`cal-container ${mode === 'pnl' ? 'cal-mode-pnl' : ''}`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onWheel={handleWheel}
    >
      {/* 獨立切換列（記帳日曆 ⇄ 盈虧日曆）＋全月盈虧摘要 */}
      {!hidePnlToggle && (
      <div className="cal-top-toolbar">
        <div className="cal-mode-segmented" role="tablist" aria-label="日曆檢視模式">
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'ledger'}
            className={`cal-mode-btn ${mode === 'ledger' ? 'active' : ''}`}
            onClick={(e) => {
              e.stopPropagation();
              if (mode !== 'ledger') {
                haptic('selection');
                onModeChange?.('ledger');
              }
            }}
          >
            記帳日曆
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'pnl'}
            className={`cal-mode-btn ${mode === 'pnl' ? 'active' : ''}`}
            onClick={(e) => {
              e.stopPropagation();
              if (mode !== 'pnl') {
                haptic('selection');
                onModeChange?.('pnl');
              }
            }}
          >
            盈虧日曆
          </button>
        </div>

        {mode === 'pnl' && monthPnlSummary && (
          <div className="cal-pnl-month-glance num" aria-label="當月總盈虧">
            {monthPnlSummary.currencies.length === 0 ? (
              <span className="cal-pnl-glance-empty">本月無交易與持股</span>
            ) : (
              monthPnlSummary.currencies.map((c) => {
                const isPos = c.totalPnlMinor > 0;
                const isNeg = c.totalPnlMinor < 0;
                const tone = isPos ? 'pos' : isNeg ? 'neg' : 'flat';
                const sign = isPos ? '+' : isNeg ? '-' : '';
                const val = fromMinor(Math.abs(c.totalPnlMinor), c.currency).toNumber().toLocaleString('en-US', {
                  maximumFractionDigits: currencyInfo(c.currency).exp,
                });
                return (
                  <span key={c.currency} className={`cal-pnl-glance-badge ${hideAmounts ? 'flat' : tone}`}>
                    <span className="cal-pnl-glance-cur">{c.currency === 'TWD' ? 'NT$' : currencyInfo(c.currency).symbol}</span>
                    <span className="cal-pnl-glance-val">{hideAmounts ? '••••' : `${sign}${val}`}</span>
                  </span>
                );
              })
            )}
          </div>
        )}
      </div>
      )}

      {!collapsed && (
        <div className="cal-week-header" aria-hidden="true">
          {orderedLabels.map((l) => (
            <span key={l}>{l}</span>
          ))}
        </div>
      )}

      {/* 週曆：連續橫向捲動；整月：3 頁式 GPU 硬體加速視口 */}
      <div ref={viewportRef} className="cal-viewport">
        {collapsed ? (
          renderWeekSlide(weekRibbonDays, selected)
        ) : (
          <div ref={trackRef} className="cal-track">
            <div className="cal-slide" aria-hidden="true" {...({ inert: '' } as Record<string, unknown>)}>{renderMonthSlide(prevMonthCells, '', prevLabel)}</div>
            <div className="cal-slide">{renderMonthSlide(currMonthCells, selected, currLabel)}</div>
            <div className="cal-slide" aria-hidden="true" {...({ inert: '' } as Record<string, unknown>)}>{renderMonthSlide(nextMonthCells, '', nextLabel)}</div>
          </div>
        )}
      </div>

      {/* 控制列：左右切換箭頭 + 展開／收合開關 */}
      <div className="cal-toggle-bar">
        <button
          className="cal-nav-arrow-btn"
          onClick={(e) => {
            e.stopPropagation();
            if (collapsed) onWeekShift(-1);
            else animateTo(-1);
          }}
          aria-label={collapsed ? '上一週' : '上一月'}
          title={collapsed ? '上一週' : '上一月'}
        >
          <Icon name="chevronL" size={14} />
        </button>

        <button
          className="cal-toggle-btn"
          onClick={toggle}
          aria-expanded={!collapsed}
          aria-label={collapsed ? '展開整月' : '收合為週曆'}
        >
          <span>{collapsed ? '展開整月' : '收合為週曆'}</span>
          <Icon name={collapsed ? 'chevronD' : 'up'} size={13} />
        </button>

        <button
          className="cal-nav-arrow-btn"
          onClick={(e) => {
            e.stopPropagation();
            if (collapsed) onWeekShift(1);
            else animateTo(1);
          }}
          aria-label={collapsed ? '下一週' : '下一月'}
          title={collapsed ? '下一週' : '下一月'}
        >
          <Icon name="chevronR" size={14} />
        </button>
      </div>
    </div>
  );
}
