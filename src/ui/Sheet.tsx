/**
 * 底部抽屜（Bottom Sheet）：視窗任何空白處或把手都能往下滑關閉（1:1 跟手、依速度與距離決定關閉或彈回）、
 * 點背景關閉、Esc 關閉、鎖定背景捲動。內容還能捲動時，捲動優先，不會誤關。
 * 關閉時先播放退出動畫再卸載。
 * 巢狀開啟時（例如記帳面板內再開帳戶選擇），後開的抽屜與其背景會疊在前一層之上，
 * 因此點任何空白處都只會關閉最上層，避免誤觸後無法退出。
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { lockBodyScroll } from '@/app/viewport';
import { Icon } from './Icon';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

interface Props {
  open: boolean;
  onClose: () => void;
  title?: ReactNode;
  left?: ReactNode;
  right?: ReactNode;
  full?: boolean;
  /** half：下拉選單等輕量選擇器使用，高度不超過畫面一半（50dvh） */
  half?: boolean;
  /** rise：對話視窗用——從底部平順升起（淡入＋小幅上移），不用整片滑入的彈窗動畫 */
  variant?: 'rise';
  children: ReactNode;
  /** 有未儲存內容時，下滑／點背景先詢問（可以是非同步的自製確認視窗） */
  confirmClose?: () => boolean | Promise<boolean>;
  labelledBy?: string;
}

const FOCUSABLE_SEL = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

/** 將 Tab / Shift+Tab 鎖在對話框容器內（無障礙 focus trap） */
export function trapTabKey(container: HTMLElement | null, e: KeyboardEvent): void {
  if (e.key !== 'Tab' || !container) return;
  const items = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SEL)).filter((el) => el.offsetParent !== null || el === document.activeElement);
  if (!items.length) {
    e.preventDefault();
    container.focus({ preventScroll: true });
    return;
  }
  const first = items[0];
  const last = items[items.length - 1];
  const active = document.activeElement as HTMLElement | null;
  if (active === container) {
    e.preventDefault();
    (e.shiftKey ? last : first).focus({ preventScroll: true });
    return;
  }
  if (e.shiftKey) {
    if (!active || active === first || !container.contains(active)) {
      e.preventDefault();
      last.focus({ preventScroll: true });
    }
  } else if (!active || active === last || !container.contains(active)) {
    e.preventDefault();
    first.focus({ preventScroll: true });
  }
}

/** 目前開啟中的抽屜堆疊（記錄 id，用來決定層級與 Esc 只關最上層） */
const stack: number[] = [];
let nextId = 1;

export function Sheet({ open, onClose, title, left, right, full, half, variant, children, confirmClose }: Props) {
  const [mounted, setMounted] = useState(open);
  const [closing, setClosing] = useState(false);
  const sheetRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const requestCloseRef = useRef<() => void>(() => {});
  const drag = useRef<{ y0: number; dy: number } | null>(null);
  const idRef = useRef(0);
  const [depth, setDepth] = useState(0);

  useEffect(() => {
    if (open) {
      setMounted(true);
      setClosing(false);
      if (sheetRef.current) {
        sheetRef.current.style.transform = '';
        sheetRef.current.style.transition = '';
        sheetRef.current.style.animation = '';
        sheetRef.current.style.removeProperty('--sink-y');
      }
      if (backdropRef.current) {
        backdropRef.current.style.opacity = '';
        backdropRef.current.style.transition = '';
        backdropRef.current.style.animation = '';
      }
    } else if (mounted) {
      setClosing(true);
      const t = setTimeout(() => { setMounted(false); setClosing(false); }, 230);
      return () => clearTimeout(t);
    }
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  // 拖曳過程中為了跟手把進場動畫設成 none；退出動畫的 class 套上去的同一個畫面，才把動畫還給樣式表（不會有進場動畫閃一格）
  useIsomorphicLayoutEffect(() => {
    if (!closing) return;
    if (sheetRef.current) {
      sheetRef.current.style.animation = '';
      sheetRef.current.style.willChange = '';
    }
    if (backdropRef.current) backdropRef.current.style.animation = '';
  }, [closing]);

  useEffect(() => {
    if (!mounted) return;
    const id = nextId++;
    idRef.current = id;
    stack.push(id);
    setDepth(stack.length);
    const unlockScroll = lockBodyScroll();
    const prevFocus = document.activeElement as HTMLElement | null;
    const clearAnimTimer = window.setTimeout(() => {
      if (sheetRef.current && !closing) {
        sheetRef.current.style.animation = 'none';
        sheetRef.current.style.willChange = 'auto';
      }
    }, 450);
    const onKey = (e: KeyboardEvent) => {
      if (stack[stack.length - 1] !== id) return;
      if (e.key === 'Escape') requestClose();
      else trapTabKey(sheetRef.current, e);
    };
    window.addEventListener('keydown', onKey);
    // 焦點移入抽屜內第一個非輸入控制項（觸控裝置或第一個元件為輸入框時改聚焦容器，避免開啟滑入時誤彈系統鍵盤），關閉時還原原焦點
    const focusTimer = window.setTimeout(() => {
      const root = sheetRef.current;
      if (!root) return;
      if (root.contains(document.activeElement)) return;
      const isCoarse = typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)')?.matches;
      const first = root.querySelector<HTMLElement>(FOCUSABLE_SEL);
      const isFormControl = first instanceof HTMLInputElement || first instanceof HTMLTextAreaElement || first instanceof HTMLSelectElement;
      const target = isCoarse || isFormControl || !first ? root : first;
      target.focus({ preventScroll: true });
    }, 50);
    return () => {
      window.clearTimeout(focusTimer);
      window.clearTimeout(clearAnimTimer);
      const i = stack.indexOf(id);
      if (i >= 0) stack.splice(i, 1);
      unlockScroll();
      window.removeEventListener('keydown', onKey);
      const isCoarse = typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)')?.matches;
      const wasInput = prevFocus instanceof HTMLInputElement || prevFocus instanceof HTMLTextAreaElement || prevFocus instanceof HTMLSelectElement;
      if (!isCoarse && !wasInput) {
        window.setTimeout(() => prevFocus?.isConnected && prevFocus.focus?.({ preventScroll: true }), 0);
      }
    };
  }, [mounted]); // eslint-disable-line react-hooks/exhaustive-deps

  const requestClose = () => {
    if (!confirmClose) { onClose(); return; }
    void Promise.resolve(confirmClose()).then((ok) => { if (ok) onClose(); });
  };
  requestCloseRef.current = requestClose;

  // 空白處下滑關閉：原生 touch 事件（要能 preventDefault 擋掉頁面捲動），位移 1:1 跟著手指
  useEffect(() => {
    const el = sheetRef.current;
    if (!mounted || !el) return;
    const bd = backdropRef.current;
    type Mode = 'idle' | 'ignore' | 'drag';
    let mode: Mode = 'idle';
    let x0 = 0, y0 = 0, yBase = 0, dy = 0;
    let samples: { t: number; y: number }[] = [];

    const blocked = (target: EventTarget | null) => {
      let n = target as HTMLElement | null;
      if (n?.closest?.('.sheet-grab, input, textarea, select, [data-no-sheet-drag]')) return true;
      // 沿途有還沒捲到頂的可捲動區：讓它先捲
      while (n && n !== el) {
        if (n.nodeType === 1) {
          const oy = getComputedStyle(n).overflowY;
          if ((oy === 'auto' || oy === 'scroll') && n.scrollHeight > n.clientHeight + 1 && n.scrollTop > 0) return true;
        }
        n = n.parentElement;
      }
      return false;
    };

    const onStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) { mode = 'ignore'; return; }
      const t = e.touches[0];
      x0 = t.clientX; y0 = t.clientY; dy = 0;
      samples = [{ t: e.timeStamp, y: t.clientY }];
      mode = blocked(e.target) ? 'ignore' : 'idle';
    };
    const onMove = (e: TouchEvent) => {
      if (mode === 'ignore' || e.touches.length !== 1) return;
      const t = e.touches[0];
      if (mode === 'idle') {
        const mx = t.clientX - x0, my = t.clientY - y0;
        if (Math.abs(mx) > Math.abs(my) && Math.abs(mx) > 6) { mode = 'ignore'; return; }
        if (my < -6) { mode = 'ignore'; return; }
        if (my <= 6) return;
        mode = 'drag';
        yBase = t.clientY; // 從啟動點開始算，畫面不會突然跳一格
        el.style.transition = 'none';
        el.style.animation = 'none';
        if (bd) bd.style.animation = 'none';
      }
      e.preventDefault();
      dy = Math.max(0, t.clientY - yBase);
      el.style.transform = `translateY(${dy}px)`;
      if (bd) bd.style.opacity = String(1 - Math.min(1, dy / (el.offsetHeight || 1)) * 0.9);
      samples.push({ t: e.timeStamp, y: t.clientY });
      if (samples.length > 8) samples.shift();
    };
    const onEnd = (e: TouchEvent) => {
      if (mode !== 'drag') { mode = 'idle'; return; }
      mode = 'idle';
      const last = samples[samples.length - 1];
      const ref = samples.find((p) => last.t - p.t <= 100) ?? last;
      const v = last.t > ref.t ? (last.y - ref.y) / (last.t - ref.t) : 0; // px/ms，向下為正
      const h = el.offsetHeight || 1;
      const shouldClose = e.type === 'touchend' && (dy > h * 0.28 || (v > 0.45 && dy > 24));
      if (shouldClose && !confirmClose) {
        // 關閉動畫從目前位置接著往下滑出（keyframe 只有 to，起點取當下的 transform）；動畫在套上退出 class 時才還給樣式表
        el.style.transition = 'none';
        el.style.setProperty('--sink-y', '100%');
        requestCloseRef.current();
        return;
      }
      // 需要確認的彈窗：先彈回原位，再問（確認視窗是非同步的；確認放棄才會走退出動畫）
      if (shouldClose && confirmClose) requestCloseRef.current();
      // 彈回原位：進場動畫維持關閉（不要還給樣式表——那會讓進場動畫從頭重播，看起來像瞬間閃一下或整片重新滑入）；
      // 之後真的要關閉時，上面的 effect 會把動畫還給樣式表播放退出動畫
      el.style.transition = 'transform 320ms cubic-bezier(0.22, 1, 0.36, 1)';
      el.style.transform = '';
      if (bd) { bd.style.transition = 'opacity 320ms ease'; bd.style.opacity = ''; }
      window.setTimeout(() => { el.style.transition = ''; if (bd) bd.style.transition = ''; }, 340);
    };
    el.addEventListener('touchstart', onStart, { passive: true });
    el.addEventListener('touchmove', onMove, { passive: false });
    el.addEventListener('touchend', onEnd);
    el.addEventListener('touchcancel', onEnd);
    return () => {
      el.removeEventListener('touchstart', onStart);
      el.removeEventListener('touchmove', onMove);
      el.removeEventListener('touchend', onEnd);
      el.removeEventListener('touchcancel', onEnd);
    };
  }, [mounted]); // eslint-disable-line react-hooks/exhaustive-deps

  const onPointerDown = (e: React.PointerEvent) => {
    drag.current = { y0: e.clientY, dy: 0 };
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    if (!drag.current || !sheetRef.current) return;
    drag.current.dy = Math.max(0, e.clientY - drag.current.y0);
    sheetRef.current.style.transform = `translateY(${drag.current.dy}px)`;
    sheetRef.current.style.transition = 'none';
  };
  const onPointerUp = () => {
    if (!drag.current || !sheetRef.current) return;
    const { dy } = drag.current;
    drag.current = null;
    if (dy > 110 && !confirmClose) {
      sheetRef.current.style.transition = 'none';
      sheetRef.current.style.setProperty('--sink-y', '100%');
      requestClose();
      return;
    }
    sheetRef.current.style.transition = 'transform 280ms var(--ease)';
    sheetRef.current.style.transform = '';
    if (dy > 110) requestClose();
  };
  const cancelDrag = () => {
    drag.current = null;
    if (!sheetRef.current) return;
    sheetRef.current.style.transition = 'transform 240ms var(--ease)';
    sheetRef.current.style.transform = '';
  };

  if (!mounted) return null;
  // 每多一層 +2：背景蓋住下層抽屜，抽屜本身再高一層
  const z = 60 + Math.max(0, depth - 1) * 2;
  return createPortal(
    <>
      <div ref={backdropRef} className={`sheet-backdrop${closing ? ' closing' : ''}`} style={{ zIndex: z }}
        onClick={requestClose} onPointerDown={(e) => e.stopPropagation()} aria-hidden="true" />
      <div ref={sheetRef} className={`sheet${full ? ' full' : ''}${half ? ' half' : ''}${variant ? ` ${variant}` : ''}${closing ? ' closing' : ''}`} style={{ zIndex: z + 1 }}
        role="dialog" aria-modal="true" tabIndex={-1} aria-label={typeof title === 'string' ? title : undefined}
        onAnimationEnd={(e) => {
          if (e.target === sheetRef.current && !closing && sheetRef.current) {
            sheetRef.current.style.animation = 'none';
            sheetRef.current.style.willChange = 'auto';
          }
        }}>
        <div className="sheet-grab" onPointerDown={onPointerDown} onPointerMove={onPointerMove}
          onPointerUp={onPointerUp} onPointerCancel={cancelDrag} />
        {(title || left || right) && (
          <div className="sheet-head">
            <div style={{ minWidth: 44 }}>{left ?? (
              <button className="icon-btn plain" onClick={requestClose} aria-label="關閉"><Icon name="close" /></button>
            )}</div>
            <h2>{title}</h2>
            <div style={{ minWidth: 44, display: 'flex', justifyContent: 'flex-end' }}>{right}</div>
          </div>
        )}
        <div className="sheet-body">{children}</div>
      </div>
    </>,
    document.body,
  );
}
