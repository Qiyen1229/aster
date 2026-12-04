/**
 * 下拉重新整理：頁面捲到最上方時往下拉超過門檻放開即觸發。
 * 使用 position: fixed 浮動膠囊 + translate3d（GPU 合成層、零佈局重繪、拖曳過程不觸發 React 重繪）。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { haptic } from '@/services/haptics';
import type { RefreshResult } from '@/services/refresh';

const PTR_THRESHOLD = 48;

/** Portal 彈窗的 touch 事件會沿 React 樹冒泡回頁面；來源是彈窗時不啟動下拉更新，避免「下滑關彈窗」同時觸發刷新 */
export function isOverlayTouch(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('.sheet, .sheet-backdrop, .dlg-wrap, [role="dialog"], [role="alertdialog"]') !== null;
}

export function usePullToRefresh(onRefresh: () => Promise<unknown>) {
  const [armed, setArmed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [result, setResult] = useState<RefreshResult | null>(null);
  const pending = useRef(false);
  const mounted = useRef(true);
  const indicatorRef = useRef<HTMLDivElement>(null);
  const timer = useRef<number>();
  const ptrRef = useRef<{
    startY: number;
    startX: number;
    active: boolean;
    armed: boolean;
    currentY: number;
    rafId: number;
  } | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (ptrRef.current?.rafId) cancelAnimationFrame(ptrRef.current.rafId);
      clearTimeout(timer.current);
    };
  }, []);

  const hideIndicator = () => {
    const el = indicatorRef.current;
    if (!el) return;
    el.style.transition = 'transform 240ms cubic-bezier(0.2, 0, 0, 1), opacity 180ms ease';
    el.style.transform = 'translate3d(0, -60px, 0)';
    el.style.opacity = '0';
  };

  const refresh = async () => {
    if (pending.current) return;
    pending.current = true;
    setRefreshing(true);
    setResult(null);
    const el = indicatorRef.current;
    if (el) {
      const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      el.style.transition = reducedMotion ? 'opacity 160ms ease' : 'transform 260ms var(--ease), opacity 160ms ease';
      el.style.transform = 'translate3d(0, calc(var(--safe-t, 0px) + 52px), 0)';
      el.style.opacity = '1';
    }
    let outcome: RefreshResult;
    try {
      const data = await onRefresh();
      outcome = data && typeof data === 'object' && 'status' in data && 'message' in data
        ? data as RefreshResult : { status: 'success', message: '更新完成' };
    } catch {
      outcome = { status: 'error', message: '更新失敗，請稍後再試' };
    }
    if (!mounted.current) return;
    setResult(outcome);
    if (outcome.status === 'success') haptic('success');
    timer.current = window.setTimeout(() => {
      hideIndicator();
      pending.current = false;
      setRefreshing(false);
      setArmed(false);
      setResult(null);
    }, 1250);
  };

  const bind = {
    onTouchStart: (e: React.TouchEvent<HTMLElement>) => {
      if (refreshing || window.scrollY > 2 || isOverlayTouch(e.target)) return;
      const t = e.touches[0];
      if (!t) return;
      ptrRef.current = { startY: t.clientY, startX: t.clientX, active: false, armed: false, currentY: 0, rafId: 0 };
    },
    onTouchMove: (e: React.TouchEvent<HTMLElement>) => {
      const st = ptrRef.current;
      if (!st || refreshing) return;
      const t = e.touches[0];
      if (!t) return;
      const dy = t.clientY - st.startY;
      const dx = Math.abs(t.clientX - st.startX);
      if (!st.active) {
        if (dy < 8 || dx > dy || window.scrollY > 2) {
          if (dx > 14 || dy < -4) ptrRef.current = null;
          return;
        }
        st.active = true;
        if (indicatorRef.current) indicatorRef.current.style.transition = 'none';
      }
      const damped = Math.max(0, Math.min(78, Math.pow(Math.max(0, dy - 8), 0.76) * 2.2));
      st.currentY = damped;

      if (damped >= PTR_THRESHOLD && !st.armed) {
        st.armed = true;
        setArmed(true);
        haptic('medium');
      } else if (damped < PTR_THRESHOLD && st.armed) {
        st.armed = false;
        setArmed(false);
        haptic('selection');
      }

      if (!st.rafId) {
        st.rafId = requestAnimationFrame(() => {
          if (ptrRef.current) {
            ptrRef.current.rafId = 0;
            const el = indicatorRef.current;
            if (el) {
              const y = ptrRef.current.currentY;
              el.style.transform = `translate3d(0, calc(var(--safe-t, 0px) + ${y + 8}px), 0)`;
              el.style.opacity = `${Math.min(1, y / 28)}`;
            }
          }
        });
      }
    },
    onTouchCancel: () => {
      const st = ptrRef.current;
      ptrRef.current = null;
      if (st?.rafId) cancelAnimationFrame(st.rafId);
      setArmed(false);
      hideIndicator();
    },
    onTouchEnd: () => {
      const st = ptrRef.current;
      ptrRef.current = null;
      if (!st || !st.active) return;
      if (st.rafId) cancelAnimationFrame(st.rafId);

      if (st.armed && !refreshing) {
        void refresh();
      } else {
        setArmed(false);
        hideIndicator();
      }
    },
  };

  return { armed, refreshing, result, refresh, indicatorRef, bind };
}

export function PullToRefresh({ onRefresh, children }: { onRefresh: () => Promise<unknown>; children: ReactNode }) {
  const { armed, refreshing, result, indicatorRef, bind } = usePullToRefresh(onRefresh);
  return (
    <div {...bind}>
      <div
        ref={indicatorRef}
        className={`ptr-indicator${refreshing ? ' refreshing' : armed ? ' armed' : ''}`}
        aria-hidden={!refreshing}
      >
        <span className="ptr-pill">
          {!result && <span className="ptr-spinner" aria-hidden="true" />}
          <span role="status">{result?.message ?? (refreshing ? '更新中…' : armed ? '放開以更新' : '下拉更新')}</span>
        </span>
      </div>
      {children}
    </div>
  );
}
