/**
 * Aster 底部導覽列（實色貼底、簡潔黑金風格）
 * - 選中分頁以金色圖示＋金色文字標示，支援左右滑動切換分頁（scrub）
 * - 中央按鈕與膠囊等高、圖示置中：
 *   - 主頁（/ 或 /ledger）：「＋」短按新增記帳，長按（0.35s）直接開啟語音記帳
 *   - 其他頁面：品牌花體 A 標記，點擊回到今日記帳
 *   - 任何頁面往上滑：叫出 AI 對話（唯一全局入口）。對話會知道你正在看哪個畫面（「📍 目前畫面」標籤，可一鍵取消），
 *     所以停在投資頁、帳戶頁或報表時都能直接對眼前的東西下指令；一切都是手動觸發，不會自動呼叫 AI
 *   - 有待確認電子發票或未讀提醒時，右上角出現靜態小紅點
 */
import { startTransition, useEffect, useRef, useState } from 'react';
import { projectEnd } from '@/domain/spring';
import { NavLink, useLocation, useNavigate } from 'react-router-dom';
import { Icon, type IconName } from '@/ui/Icon';
import { closeVoice, holdGuard, openVoice, releaseVoice } from '@/services/voice';
import { haptic } from '@/services/haptics';
import { markDockNav } from './navSource';
import { prefetchTab } from './routePrefetch';
import { useUI } from '@/stores/ui';
import { useUnreadCount } from '@/features/home/RemindersSheet';
import { useInboxTotal } from '@/services/inboxCount';
import { useChat } from '@/features/home/aiChatStore';

const LEFT: { to: string; icon: IconName; label: string }[] = [
  { to: '/accounts', icon: 'wallet', label: '帳戶' },
  { to: '/plan', icon: 'folder', label: '專案' },
];
const RIGHT: { to: string; icon: IconName; label: string }[] = [
  { to: '/reports', icon: 'chart', label: '報表' },
  { to: '/settings', icon: 'sliders', label: '設定' },
];

/** 屬於「記帳」區的路徑（中央按鈕顯示＋） */
export function isLedgerPath(pathname: string) {
  return pathname === '/' || pathname === '/add' || pathname.startsWith('/ledger');
}

const HOLD_MS = 350;
const SWIPE_UP_PX = 34; // 往上滑超過這個距離＝叫出 AI
const HOME = '/'; // 滑動選取時，中間首頁按鈕的代號

export function TabBar({ hidden = false }: { hidden?: boolean } = {}) {
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const openAdd = useUI((s) => s.openAdd);
  const plusMode = isLedgerPath(pathname);
  const [pressing, setPressing] = useState(false);
  const [aiHold, setAiHold] = useState(false);
  const timer = useRef(0);
  const held = useRef(false);
  /** 這次長按觸發的是語音還是 AI（放開時只有語音需要收尾） */
  const heldKind = useRef<'voice' | 'ai'>('voice');
  const startY = useRef(0);

  // ── 分頁幾何量測（供滑動切換 scrub 使用） ──
  const capRef = useRef<HTMLDivElement>(null);
  const tabEls = useRef(new Map<string, HTMLElement>());
  const activeTo = [...LEFT, ...RIGHT].find((t) => pathname === t.to || pathname.startsWith(`${t.to}/`))?.to ?? null;
  const [scrubTo, setScrubTo] = useState<string | null>(null);
  const [pendingTo, setPendingTo] = useState<string | null>(null);
  const pendingTimer = useRef(0);
  const [resumeKey, setResumeKey] = useState(0);
  const effectiveActiveTo = pendingTo ? (pendingTo === HOME ? null : pendingTo) : activeTo;
  const shownTo = scrubTo === HOME ? null : (scrubTo ?? effectiveActiveTo);

  useEffect(() => {
    if (!pendingTo) return;
    if ((pendingTo === HOME && isLedgerPath(pathname)) || activeTo === pendingTo) {
      window.clearTimeout(pendingTimer.current);
      setPendingTo(null);
    }
  }, [pathname, activeTo, pendingTo]);

  const metricsRef = useRef<{
    capLeft: number;
    rects: Map<string, { x: number; w: number; cx: number }>;
    minCx: number;
    maxCx: number;
  } | null>(null);

  /** 一次量測並快取導覽列與所有分頁幾何位置，避免切頁／手勢期間反覆觸發同步重排 */
  const measureMetrics = () => {
    const cap = capRef.current;
    if (!cap) return null;
    const capRect = cap.getBoundingClientRect();
    const rects = new Map<string, { x: number; w: number; cx: number }>();
    let minCx = Infinity;
    let maxCx = -Infinity;
    for (const [to, el] of tabEls.current) {
      const r = el.getBoundingClientRect();
      const item = { x: r.left - capRect.left, w: r.width, cx: r.left + r.width / 2 };
      rects.set(to, item);
      if (item.cx < minCx) minCx = item.cx;
      if (item.cx > maxCx) maxCx = item.cx;
    }
    const m = { capLeft: capRect.left, rects, minCx, maxCx };
    metricsRef.current = m;
    return m;
  };
  const rectOf = (to: string) => {
    const m = metricsRef.current ?? measureMetrics();
    return m?.rects.get(to) ?? null;
  };
  useEffect(() => () => {
    window.clearTimeout(pendingTimer.current);
  }, []);

  // ── iOS 背景閒置過久或喚醒時的自動重校準 ──
  // 解決 WebKit 在背景休眠後，固定圖層（position: fixed）偶爾脫離視窗底端、位移至螢幕中央的 Bug
  const navRef = useRef<HTMLElement>(null);
  const hiddenAtRef = useRef(0);
  const resumeTimers = useRef<number[]>([]);
  useEffect(() => {
    const clearResumeTimers = () => {
      while (resumeTimers.current.length) window.clearTimeout(resumeTimers.current.pop());
    };
    const reanchorNav = () => {
      const el = navRef.current;
      if (!el || hidden || document.documentElement.classList.contains('kb-open')) return;
      // 強制 WebKit 卸除並重建 fixed 合成圖層（ScrollingTreeFixedNode）
      el.style.display = 'none';
      void el.offsetHeight;
      el.style.display = '';
      measureMetrics();
    };
    const resetGestures = () => {
      scrub.current = null;
      held.current = false;
      setPressing(false);
      setAiHold(false);
      window.clearTimeout(timer.current);
    };
    const onHide = () => {
      hiddenAtRef.current = Date.now();
      clearResumeTimers();
      resetGestures();
    };
    const onResume = () => {
      if (document.visibilityState === 'hidden') {
        onHide();
        return;
      }

      clearResumeTimers();
      resetGestures();

      if (hiddenAtRef.current > 0) {
        hiddenAtRef.current = 0;
        setResumeKey((k) => k + 1);
        reanchorNav();
        resumeTimers.current.push(
          window.setTimeout(reanchorNav, 120),
          window.setTimeout(reanchorNav, 360),
        );
      }
    };
    const onViewportResize = () => {
      if (hidden || document.documentElement.classList.contains('kb-open')) return;
      measureMetrics();
    };

    const vv = window.visualViewport;
    document.addEventListener('visibilitychange', onResume);
    window.addEventListener('pagehide', onHide);
    window.addEventListener('pageshow', onResume);
    window.addEventListener('focus', onResume);
    window.addEventListener('orientationchange', onViewportResize);
    window.addEventListener('resize', onViewportResize);
    vv?.addEventListener('resize', onViewportResize);
    return () => {
      clearResumeTimers();
      document.removeEventListener('visibilitychange', onResume);
      window.removeEventListener('pagehide', onHide);
      window.removeEventListener('pageshow', onResume);
      window.removeEventListener('focus', onResume);
      window.removeEventListener('orientationchange', onViewportResize);
      window.removeEventListener('resize', onViewportResize);
      vv?.removeEventListener('resize', onViewportResize);
    };
  }, [shownTo, hidden]);

  // ── 手指在導覽列上：按住左右滑動可預選分頁，放開後前往 ──
  const scrub = useRef<{ x: number; moved: boolean; id: number; lastX: number; lastT: number; v: number; to: string } | null>(null);
  const swallowClick = useRef(false);
  const allTargets = () => [...tabEls.current.keys()];
  const nearestTo = (clientX: number) => {
    let best: string | null = null;
    let dist = Infinity;
    for (const to of allTargets()) {
      const r = rectOf(to);
      if (r && Math.abs(clientX - r.cx) < dist) { dist = Math.abs(clientX - r.cx); best = to; }
    }
    return best;
  };
  const onCapDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const t = e.target as HTMLElement;
    const tabEl = t.closest('.tab') as HTMLElement | null;
    if (t.closest('.tab-center') || !tabEl?.dataset.to) return;
    const to = tabEl.dataset.to;
    prefetchTab(to);
    scrub.current = { x: e.clientX, moved: false, id: e.pointerId, lastX: e.clientX, lastT: performance.now(), v: 0, to };
    if (to !== shownTo) haptic('selection');
    setScrubTo(to);
  };
  const onCapMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const st = scrub.current;
    if (!st || st.id !== e.pointerId) return;
    const now = performance.now();
    const dt = now - st.lastT;
    if (dt > 0) st.v = 0.75 * st.v + 0.25 * (((e.clientX - st.lastX) / dt) * 1000);
    st.lastX = e.clientX; st.lastT = now;
    if (!st.moved && Math.abs(e.clientX - st.x) > 8) {
      st.moved = true;
      try { capRef.current?.setPointerCapture(e.pointerId); } catch { /* 忽略 */ }
    }
    if (!st.moved) return;
    const near = nearestTo(e.clientX);
    if (near && near !== scrubTo) {
      haptic('selection');
      prefetchTab(near);
      setScrubTo(near);
    }
  };
  const finishScrub = (e: React.PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const st = scrub.current;
    scrub.current = null;
    if (!st || st.id !== e.pointerId) return;
    const to = cancelled ? activeTo : st.moved ? nearestTo(projectEnd(e.clientX, st.v)) : st.to;
    swallowClick.current = !cancelled;
    window.setTimeout(() => { swallowClick.current = false; }, 80);
    if (!cancelled && to && (to === HOME ? (pathname !== HOME || Boolean(search)) : (pathname !== to || Boolean(search)))) {
      window.clearTimeout(pendingTimer.current);
      setPendingTo(to);
      pendingTimer.current = window.setTimeout(() => setPendingTo(null), 450);
    }
    setScrubTo(null);
    if (!to || cancelled) return;
    if (to === HOME) {
      if (pathname !== HOME || search) startTransition(() => { markDockNav(); navigate(HOME); });
      return;
    }
    if (pathname !== to || search) startTransition(() => { markDockNav(); navigate(to); });
  };
  const onCapUp = (e: React.PointerEvent<HTMLDivElement>) => finishScrub(e, false);
  const onCapCancel = (e: React.PointerEvent<HTMLDivElement>) => finishScrub(e, true);

  // 智慧情境感知：未讀提醒筆數＋待處理收件匣（如發票匯入）
  const unreadCount = useUnreadCount();
  const inboxCount = useInboxTotal();
  const hasAlert = unreadCount > 0 || inboxCount > 0;

  /** 叫出 AI 對話（僅限中央按鈕往上滑觸發） */
  const openAi = () => {
    haptic('medium');
    setAiHold(true);
    window.setTimeout(() => setAiHold(false), 500);
    useChat.getState().setOpen(true);
  };

  // 長按：僅記帳區在手勢內同步開始語音辨識（iOS 需在使用者手勢內啟動）；往上滑在任何頁面叫出 AI。短按維持原本功能
  const onDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button > 0) return;
    held.current = false;
    startY.current = e.clientY;
    setPressing(true);
    holdGuard(true);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* 忽略 */
    }
    if (plusMode) {
      timer.current = window.setTimeout(() => {
        held.current = true;
        heldKind.current = 'voice';
        haptic('medium');
        openVoice(true);
      }, HOLD_MS);
    }
  };

  const onMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (held.current || !pressing) return;
    const up = startY.current - e.clientY;
    // 手指已經開始往上滑：不要再讓「長按語音」在滑到一半時搶先跳出來（慢慢滑的人會誤開語音彈窗）
    if (up > 10 && plusMode) window.clearTimeout(timer.current);
    if (up > SWIPE_UP_PX) {
      window.clearTimeout(timer.current);
      held.current = true;
      heldKind.current = 'ai';
      openAi();
    }
  };

  const onUp = () => {
    window.clearTimeout(timer.current);
    setPressing(false);
    if (held.current && heldKind.current === 'voice') void releaseVoice();
    holdGuard(false);
  };
  const onCancel = () => {
    window.clearTimeout(timer.current);
    setPressing(false);
    if (held.current && heldKind.current === 'voice') closeVoice();
    held.current = false;
    holdGuard(false);
  };

  const tab = (t: { to: string; icon: IconName; label: string }) => (
    <NavLink key={t.to} to={t.to} data-to={t.to} className={`tab${scrubTo === t.to ? ' scrub-target' : ''}`} aria-label={t.label}
      ref={(el) => { if (el) tabEls.current.set(t.to, el); else tabEls.current.delete(t.to); }}
      onClick={(e) => { if (swallowClick.current) e.preventDefault(); else markDockNav(); }}>
      <Icon name={t.icon} size={20} stroke={2.1} />
      <span className="tab-label">{t.label}</span>
    </NavLink>
  );

  return (
    <nav key={resumeKey} ref={navRef} className={`tabbar${hidden ? ' tabbar-off' : ''}`} aria-label="主要導覽" aria-hidden={hidden || undefined}>
      <div className="tabbar-capsule" ref={capRef} onPointerDown={onCapDown} onPointerMove={onCapMove} onPointerUp={onCapUp} onPointerCancel={onCapCancel}>
        <div className="tabbar-inner">
          {/* 左側導覽組 */}
          <div className="tab-group left">{LEFT.map(tab)}</div>

          {/* 中央按鈕 */}
          <div className="tab-center" ref={(el) => { if (el) tabEls.current.set(HOME, el); else tabEls.current.delete(HOME); }}>
            <button
              className={`dynamic-fab${plusMode ? ' mode-plus' : ' mode-logo'}${pressing ? ' pressing' : ''}${aiHold ? ' ai-hold' : ''}${scrubTo === HOME ? ' scrub-target' : ''}${hasAlert ? ' has-alert' : ''}`}
              aria-label={plusMode ? '新增記帳（長按語音記帳、上滑開啟 Cilo）' : '回到記帳主頁（上滑開啟 Cilo）'}
              onPointerDown={onDown}
              onPointerMove={onMove}
              onPointerUp={onUp}
              onPointerCancel={onCancel}
              onContextMenu={(e) => e.preventDefault()}
              onClick={() => {
                if (held.current) {
                  held.current = false;
                  return;
                }
                haptic('light');
                if (plusMode) openAdd();
                else { markDockNav(); navigate('/'); }
              }}
            >
              {/* 加號圖層 */}
              <span className={`fab-layer${plusMode ? '' : ' off'}`} aria-hidden="true">
                <Icon name="plus" size={27} stroke={2.4} />
              </span>

              {/* 品牌標記圖層：金色折疊緞帶 A ＋成長柱狀，與全 App 圖示同一線條語言 */}
              <span className={`fab-layer${plusMode ? ' off' : ''}`} aria-hidden="true">
                <Icon name="brand" size={31} stroke={2} className="brand" />
              </span>

              {/* 未讀提醒＋待確認發票靜態紅點 */}
              {hasAlert && (
                <span
                  className="fab-orbit-dot"
                  aria-hidden="true"
                  title={`${unreadCount + inboxCount} 則待處理事項`}
                />
              )}
            </button>
          </div>

          {/* 右側導覽組 */}
          <div className="tab-group right">{RIGHT.map(tab)}</div>
        </div>
      </div>
    </nav>
  );
}
