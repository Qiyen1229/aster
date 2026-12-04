/**
 * 可滑動的列：左滑 → 顯示或執行列動作、右滑 → 編輯；長按 → 快捷選單。
 * 用 Pointer Events + transform 實作，只動 GPU 合成層，維持 60fps。
 * 垂直捲動優先：移動前 10px 若垂直位移較大，交還給瀏覽器捲動。
 */
import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { haptic } from '@/services/haptics';
import { Icon, type IconName } from './Icon';

const THRESHOLD = 88;
const LONG_PRESS_MS = 480;
interface SwipePointer {
  pointer: number; x0: number; y0: number; dx: number;
  mode: 'idle' | 'h' | 'v'; timer?: number; long: boolean; armed: boolean;
}

interface Props {
  children: ReactNode;
  onTap?: () => void;
  onEdit?: () => void;
  onDelete?: () => void;
  onLongPress?: () => void;
  disabled?: boolean;
  revealDelete?: boolean;
  more?: { label: string; onClick: () => void };
  /** 放在 .list 裡面：不要自己的圓角與下方間距 */
  flat?: boolean;
  /** 左滑超過門檻後，不是原地消失，而是整列「縮起來」（高度、間距、透明度一起收到 0）再呼叫 onDelete；用在「隱藏」這類動作 */
  collapse?: boolean;
  /** 左滑時露出的動作文字與圖示（預設是紅色的「刪除」＋垃圾桶）；可指定 tone */
  action?: { label: string; icon: IconName; tone?: 'neutral' | 'accent' | 'danger' };
  /** 右滑時露出的動作文字與圖示（預設是主題色的「編輯」） */
  leftAction?: { label: string; icon: IconName; tone?: 'accent' | 'danger' };
}

export function SwipeRow({ children, onTap, onEdit, onDelete, onLongPress, disabled, flat, collapse, action, leftAction, revealDelete, more }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const st = useRef<SwipePointer | null>(null);
  const [revealed, setRevealed] = useState(false);
  useEffect(() => () => window.clearTimeout(st.current?.timer), []);

  const set = (x: number, animate = false) => {
    const el = ref.current;
    if (!el) return;
    el.classList.toggle('animating', animate);
    el.style.transform = x ? `translate3d(${x}px,0,0)` : '';
    if (wrap.current) {
      if (x !== 0) wrap.current.dataset.dir = x > 0 ? 'r' : 'l';
      else wrap.current.removeAttribute('data-dir');
      // 只有真的在滑動時才顯示底下的編輯／刪除色塊；平常藏起來，不然圓角邊緣會透出紅色
      wrap.current.toggleAttribute('data-active', x !== 0);
      if (x === 0) {
        wrap.current.removeAttribute('data-armed');
        wrap.current.removeAttribute('data-pressing');
      }
    }
  };

  /** 整列縮起來：先固定目前高度，再把高度與上下間距收到 0（連同容器的 gap 一起），收完才通知呼叫端 */
  const collapseThen = (done: () => void) => {
    const w = wrap.current;
    if (!w) { done(); return; }
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduce) { done(); return; }
    const gap = parseFloat(getComputedStyle(w.parentElement ?? w).rowGap) || 0;
    w.style.height = `${w.offsetHeight}px`;
    w.style.transition = 'height 300ms var(--ease), margin 300ms var(--ease), opacity 240ms ease';
    void w.offsetHeight; // 強制重排，讓上面的起始高度生效
    w.style.height = '0px';
    w.style.marginBottom = `${-gap}px`;
    w.style.opacity = '0';
    setTimeout(done, 310);
  };

  const down = (e: PointerEvent<HTMLDivElement>) => {
    if (disabled || e.button !== 0 || st.current || !(e.target instanceof Element)
      || !e.currentTarget.contains(e.target)) return;
    const control = e.target.closest('button, input, select, textarea, a, summary, [contenteditable]');
    if (control && !control.hasAttribute('data-swipe-handle')) return;
    const s: SwipePointer = {
      pointer: e.pointerId, x0: e.clientX, y0: e.clientY, dx: 0, mode: 'idle', long: false, armed: false,
    };
    if (onTap && e.pointerType !== 'mouse' && !revealed) wrap.current?.setAttribute('data-pressing', '1');
    if (onLongPress && !revealed) s.timer = window.setTimeout(() => {
      if (st.current === s && s.mode === 'idle') {
        s.long = true;
        wrap.current?.removeAttribute('data-pressing');
        window.getSelection?.()?.removeAllRanges?.();
        haptic('medium');
        navigator.vibrate?.(10);
        onLongPress();
      }
    }, LONG_PRESS_MS);
    st.current = s;
  };

  const move = (e: PointerEvent<HTMLDivElement>) => {
    const s = st.current;
    if (!s || s.pointer !== e.pointerId || s.long || disabled) return;
    const dx = e.clientX - s.x0;
    const dy = e.clientY - s.y0;
    if (s.mode === 'idle') {
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
      clearTimeout(s.timer);
      wrap.current?.removeAttribute('data-pressing');
      s.mode = Math.abs(dx) > Math.abs(dy) ? 'h' : 'v';
      if (s.mode === 'h') {
        try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* The pointer is no longer active. */ }
      }
    }
    if (s.mode !== 'h') return;
    // 沒有對應動作的方向加阻尼
    let x = dx;
    if ((x > 0 && !onEdit) || (x < 0 && !onDelete)) x = x * 0.15;
    else if (Math.abs(x) > THRESHOLD) x = Math.sign(x) * (THRESHOLD + (Math.abs(x) - THRESHOLD) * 0.35);
    const isArmed = (dx <= -(revealDelete ? 40 : THRESHOLD) && Boolean(onDelete)) || (dx >= THRESHOLD && Boolean(onEdit));
    if (isArmed !== s.armed) {
      s.armed = isArmed;
      wrap.current?.toggleAttribute('data-armed', isArmed);
      haptic(isArmed ? 'medium' : 'light');
    }
    s.dx = x;
    set(x);
  };

  const cancel = () => {
    window.clearTimeout(st.current?.timer);
    st.current = null;
    set(revealed ? -THRESHOLD : 0, true);
  };

  const up = (e: PointerEvent<HTMLDivElement>) => {
    const s = st.current;
    if (!s || s.pointer !== e.pointerId) return;
    if (disabled) { cancel(); return; }
    st.current = null;
    clearTimeout(s.timer);
    wrap.current?.removeAttribute('data-pressing');
    wrap.current?.removeAttribute('data-armed');
    if (s.long) { window.getSelection?.()?.removeAllRanges?.(); return; }
    if (revealed) {
      setRevealed(false);
      set(0, true);
      return;
    }
    if (s.mode === 'idle') { onTap?.(); return; }
    if (s.mode !== 'h') return;
    if (revealDelete && s.dx <= -40 && onDelete) {
      setRevealed(true);
      set(-THRESHOLD, true);
    } else if (s.dx <= -THRESHOLD && onDelete && !revealDelete) {
      if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
        onDelete();
        set(0);
        return;
      }
      set(-(ref.current?.offsetWidth ?? 400), true);
      if (collapse) setTimeout(() => collapseThen(onDelete), 180);
      else setTimeout(() => { onDelete(); set(0); }, 200);
    } else if (s.dx >= THRESHOLD && onEdit) {
      set(0, true);
      onEdit();
    } else {
      set(0, true);
    }
  };

  return (
    <div className={`swipe${flat ? ' flat' : ''}${more ? ' swipe-with-more' : ''}`} ref={wrap}>
      {onEdit && <div className={`swipe-action left${leftAction?.tone === 'danger' ? ' danger' : ''}`} aria-hidden="true"><Icon name={leftAction?.icon ?? 'edit'} />{leftAction?.label ?? '編輯'}</div>}
      {onDelete && <div className={`swipe-action right${action ? (action.tone ? ` ${action.tone}` : ' neutral') : ''}`} aria-hidden={!revealed}>
        {revealed ? <button type="button" className="swipe-reveal-action" disabled={disabled} onClick={() => {
          setRevealed(false); set(0, true); onDelete();
        }}><Icon name={action?.icon ?? 'trash'} />{action?.label ?? '刪除'}</button>
          : <>{action?.label ?? '刪除'}<Icon name={action?.icon ?? 'trash'} /></>}
      </div>}
      <div ref={ref} className="swipe-content" onPointerDown={down} onPointerMove={move} onPointerUp={up}
        onPointerCancel={cancel}
        onPointerLeave={() => { if (st.current?.mode === 'idle') cancel(); }}
        onContextMenu={(e) => {
          if (disabled || !onLongPress || !e.currentTarget.contains(e.target as Node)) return;
          e.preventDefault();
          if (st.current?.long) return;
          if (st.current) {
            clearTimeout(st.current.timer);
            st.current.long = true;
            wrap.current?.removeAttribute('data-pressing');
          }
          onLongPress();
        }}
        onClick={(e) => { if (!disabled && e.detail === 0 && e.currentTarget.contains(e.target as Node) && !(e.target as Element).closest('button, a')) onTap?.(); }}
        role={onTap ? 'button' : undefined} tabIndex={onTap ? 0 : undefined}
        onKeyDown={(e) => {
          if (disabled || e.target !== e.currentTarget) return;
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (!e.repeat) onTap?.(); }
          if ((e.key === 'Delete' || e.key === 'Backspace') && onDelete && !revealDelete) { e.preventDefault(); onDelete(); }
          if (e.key === 'Escape' && revealed) { setRevealed(false); set(0, true); }
        }}>
        {children}
      </div>
      {more && <button type="button" className="swipe-more" aria-label={more.label} disabled={disabled} onClick={more.onClick}>⋯</button>}
    </div>
  );
}
