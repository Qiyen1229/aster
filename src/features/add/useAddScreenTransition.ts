/**
 * 記帳畫布全螢幕展開／收合動畫、捲動鎖定與焦點陷阱（Focus Trap）管理。
 */
import { useEffect, useLayoutEffect, useState, type MutableRefObject, type RefObject } from 'react';
import { lockBodyScroll } from '@/app/viewport';
import { activateModalFocus } from '@/ui/focusTrap';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export function useAddScreenTransition(
  open: boolean,
  screenRef: RefObject<HTMLDivElement>,
  requestCloseRef: MutableRefObject<() => void>,
  onClosed: () => void,
) {
  const [mounted, setMounted] = useState(open);
  const [phase, setPhase] = useState<'entering' | 'open' | 'closing'>(open ? 'entering' : 'closing');
  const [origin, setOrigin] = useState<{ x: string; y: string } | null>(null);

  useIsomorphicLayoutEffect(() => {
    if (!open) return;
    const fab = document.querySelector<HTMLElement>('.dynamic-fab');
    if (fab) {
      const r = fab.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        setOrigin({ x: `${Math.round(r.left + r.width / 2)}px`, y: `${Math.round(r.top + r.height / 2)}px` });
        return;
      }
    }
    setOrigin(null);
  }, [open]);

  useEffect(() => {
    if (open) {
      setMounted(true);
      setPhase('entering');
      let raf2 = 0;
      const raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => setPhase('open'));
      });
      return () => { cancelAnimationFrame(raf1); cancelAnimationFrame(raf2); };
    } else if (mounted) {
      setPhase('closing');
      const t = window.setTimeout(() => {
        onClosed();
        setMounted(false);
      }, 185);
      return () => window.clearTimeout(t);
    }
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!mounted || !open) return;
    const unlockScroll = lockBodyScroll();
    let releaseFocus = () => {};
    // 等開啟滑入動畫結束後再將 #root 設為 inert，避免首幀重算整個背景 DOM 造成卡頓
    const focusTrapTimer = window.setTimeout(() => {
      releaseFocus = activateModalFocus(screenRef.current);
    }, 230);
    const prevFocus = document.activeElement as HTMLElement | null;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('.sheet, .dlg-wrap')) {
        e.preventDefault();
        requestCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    const t = window.setTimeout(() => screenRef.current?.focus({ preventScroll: true }), 260);
    return () => {
      window.clearTimeout(focusTrapTimer);
      unlockScroll();
      releaseFocus();
      window.removeEventListener('keydown', onKeyDown);
      window.clearTimeout(t);
      if (prevFocus?.isConnected) prevFocus.focus({ preventScroll: true });
    };
  }, [mounted, open, screenRef, requestCloseRef]);

  return { mounted, phase, origin };
}
