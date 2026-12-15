import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';

const HIGHLIGHT_CLS = 'setting-focus-highlight';

/**
 * 監聽 URL 的 ?focus=<settingId>（跨設定頁與子頁）：
 * 1. 廣播 `aster:setting-focus` 事件讓進階折疊區自動展開
 * 2. 短暫輪詢目標 `[data-setting-id="..."]`（等待 lazy route 與 Sheet 動畫掛載）
 * 3. 捲動至畫面中央並短暫高亮 1.8 秒
 */
export function SettingFocusWatcher() {
  const { pathname, search } = useLocation();

  useEffect(() => {
    const params = new URLSearchParams(search);
    const focus = params.get('focus');
    if (!focus) return;

    window.dispatchEvent(new CustomEvent('aster:setting-focus', { detail: { id: focus } }));

    const prefersReduced = typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    let cancelled = false;
    let clearHighlightTimer = 0;
    let pollTimer = 0;
    const deadline = Date.now() + 900;

    const locate = () => {
      if (cancelled) return;
      const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(focus)
        : focus.replace(/"/g, '\\"');
      const el = document.querySelector<HTMLElement>(`[data-setting-id="${escaped}"]`);
      if (el) {
        el.scrollIntoView?.({ behavior: prefersReduced ? 'auto' : 'smooth', block: 'center' });
        el.classList.add(HIGHLIGHT_CLS);
        clearHighlightTimer = window.setTimeout(() => {
          el.classList.remove(HIGHLIGHT_CLS);
        }, 1800);
        return;
      }
      if (Date.now() < deadline) {
        pollTimer = window.setTimeout(locate, 60);
      }
    };

    pollTimer = window.setTimeout(locate, 80);
    return () => {
      cancelled = true;
      window.clearTimeout(pollTimer);
      window.clearTimeout(clearHighlightTimer);
    };
  }, [pathname, search]);

  return null;
}
