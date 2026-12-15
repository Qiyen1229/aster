import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { Icon } from './Icon';

const COLLAPSE_MS = 260;

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * 共用高度展開／收合動畫容器（grid-template-rows: 0fr -> 1fr + 淡入）。
 * 收合時先播完動畫再卸載子樹，避免內容在關閉瞬間消失。
 */
export function Collapse({
  open,
  id,
  className,
  unmountOnExit = true,
  children,
}: {
  open: boolean;
  id?: string;
  className?: string;
  unmountOnExit?: boolean;
  children: ReactNode;
}) {
  const [rendered, setRendered] = useState(open);
  const [shown, setShown] = useState(open);

  useEffect(() => {
    if (open) {
      setRendered(true);
      if (prefersReducedMotion() || typeof requestAnimationFrame !== 'function') {
        setShown(true);
        return;
      }
      let raf2 = 0;
      const raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => setShown(true));
      });
      return () => {
        cancelAnimationFrame(raf1);
        if (raf2) cancelAnimationFrame(raf2);
      };
    }

    setShown(false);
    if (!unmountOnExit) return;
    if (prefersReducedMotion()) {
      setRendered(false);
      return;
    }
    const timer = window.setTimeout(() => setRendered(false), COLLAPSE_MS);
    return () => window.clearTimeout(timer);
  }, [open, unmountOnExit]);

  const shouldRender = unmountOnExit ? open || rendered : true;

  return (
    <div
      id={id}
      hidden={unmountOnExit ? !shouldRender : false}
      aria-hidden={!open}
      className={`collapse${shown ? ' is-open' : ''}${className ? ` ${className}` : ''}`}
    >
      <div className="collapse-inner">{shouldRender ? children : null}</div>
    </div>
  );
}

/**
 * 取代原生 <details>/<summary>，提供平滑高度動畫與箭頭旋轉。
 */
export function Disclosure({
  summary,
  className,
  summaryClassName,
  style,
  defaultOpen = false,
  focusIds,
  children,
}: {
  summary: ReactNode;
  className?: string;
  summaryClassName?: string;
  style?: CSSProperties;
  defaultOpen?: boolean;
  focusIds?: string[];
  children: ReactNode;
}) {
  const [open, setOpen] = useState(() => {
    if (defaultOpen) return true;
    if (!focusIds?.length || typeof window === 'undefined') return false;
    const focus = new URLSearchParams(window.location.search).get('focus');
    return !!focus && focusIds.includes(focus);
  });

  useEffect(() => {
    if (!focusIds?.length) return;
    const onFocus = (ev: Event) => {
      const id = (ev as CustomEvent<{ id?: string }>).detail?.id;
      if (id && focusIds.includes(id)) setOpen(true);
    };
    window.addEventListener('aster:setting-focus', onFocus);
    return () => window.removeEventListener('aster:setting-focus', onFocus);
  }, [focusIds]);

  return (
    <div className={`disclosure${open ? ' is-open' : ''}${className ? ` ${className}` : ''}`} style={style}>
      <button
        type="button"
        className={`disclosure-summary${summaryClassName ? ` ${summaryClassName}` : ''}`}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="disclosure-summary-text">{summary}</span>
        <Icon name="chevronR" size={16} className="disclosure-chev" />
      </button>
      <Collapse open={open}>
        <div className="disclosure-body">{children}</div>
      </Collapse>
    </div>
  );
}
