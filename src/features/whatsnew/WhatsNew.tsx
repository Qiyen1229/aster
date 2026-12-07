/**
 * 更新後的新功能說明視窗：更新後第一次開啟 App，主動跳出「從你上次用的版本到現在新增了什麼」。
 * 範圍是「上次看過的版本 → 目前版本」中間所有版本的功能（不是只有最新一版）。
 * 每一項最上面是功能標題與「哪一版更新的」，下面是一段介紹與如何使用。看完按「知道了」就記下目前版本，下次更新才會再跳出。
 * 全新安裝（還沒做完首次引導）不跳；更新沒有新功能（只有小修正）就靜默記下版本。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import { saveSetting } from '@/db/repo/settings';
import { useSettings } from '@/stores/settings';
import { haptic } from '@/services/haptics';
import { Icon } from '@/ui/Icon';
import { activateModalFocus } from '@/ui/focusTrap';
import { RELEASE_NOTES, cmpVersion, condenseHighlights, featuresBetween, type ReleaseNote, type WhatsNewItem } from './releaseNotes';

const KEY = 'aster.seenVersion';
/** 這個機制重整後的起算基準：尚未有紀錄、或從舊 4.x 升級上來的使用者，視為從這一版更新上來 */
export const LEGACY_BASELINE = '0.0.0';

interface WhatsNewStore {
  manualSeq: number;
  manualItems: WhatsNewItem[] | null;
  open: (items?: WhatsNewItem[]) => void;
  close: () => void;
}

export const useWhatsNewStore = create<WhatsNewStore>((set) => ({
  manualSeq: 0,
  manualItems: null,
  open: (items) => set((s) => ({ manualSeq: s.manualSeq + 1, manualItems: items ?? null })),
  close: () => set({ manualItems: null }),
}));

/** 主動叫出新功能介紹彈窗 */
export function openWhatsNew(items?: WhatsNewItem[]) {
  useWhatsNewStore.getState().open(items);
}

/** 取得最近版本重點新功能（若主動開啟時無未讀新功能，則展示最近版本的項目供瀏覽，由舊到新排序） */
export function getRecentFeatures(notes: readonly ReleaseNote[] = RELEASE_NOTES): WhatsNewItem[] {
  const picked: ReleaseNote[] = [];
  let count = 0;
  for (const n of notes) {
    if (!n.features.length) continue;
    picked.push(n);
    count += n.features.length;
    if (count >= 3) break;
  }
  return picked
    .reverse()
    .flatMap((n) => n.features.map((f) => ({ ...f, version: n.version, date: n.date })));
}

/** 決定要不要跳出視窗，並記下目前版本（純邏輯，方便測試）。storage 讀寫失敗就當作沒有紀錄 */
export function planWhatsNew(opts: { current: string; onboarded: boolean; read: () => string | null; write: (v: string) => void }): { seen: string; items: WhatsNewItem[] } | null {
  const { current, onboarded, read, write } = opts;
  if (!onboarded) { write(current); return null; } // 全新安裝：引導裡已經介紹過，不跳
  const stored = read();
  // 版本號重整（例如從 4.x 切換至 0.1.309）：舊裝置紀錄 >= 1.0.0 而目前版本 < 1.0.0 時，重設為起算基準以展示新版更新重點
  const seen = stored && !(cmpVersion(stored, current) > 0 && cmpVersion(stored, '1.0.0') >= 0 && cmpVersion(current, '1.0.0') < 0)
    ? stored
    : LEGACY_BASELINE;
  if (seen === current) return null;
  const raw = featuresBetween(seen, current);
  if (!raw.length) { write(current); return null; } // 只有小修正：靜默記下
  return { seen, items: condenseHighlights(raw) };
}

export function WhatsNewHost() {
  const onboarded = useSettings((s) => s.onboarded);
  const seenWhatsNew = useSettings((s) => s.seenWhatsNew);
  const [state, setState] = useState<{ seen: string; items: WhatsNewItem[] } | null>(null);
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState(0);
  const [showAll, setShowAll] = useState(false);

  const manualSeq = useWhatsNewStore((s) => s.manualSeq);
  const manualItems = useWhatsNewStore((s) => s.manualItems);

  const wrapRef = useRef<HTMLDivElement | null>(null);
  const sliderRef = useRef<HTMLDivElement | null>(null);
  const prevFocus = useRef<HTMLElement | null>(null);
  const isNavigatingRef = useRef(false);
  const navTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (navTimerRef.current) clearTimeout(navTimerRef.current);
    };
  }, []);

  // 主動開啟新功能介紹（例如從「設定 → 關於 Aster」）
  useEffect(() => {
    if (manualSeq === 0) return;
    const items = manualItems && manualItems.length > 0 ? manualItems : getRecentFeatures();
    if (!items.length) return;
    setState({ seen: '', items });
    setPage(0);
    setShowAll(false);
    setOpen(true);
    requestAnimationFrame(() => {
      sliderRef.current?.scrollTo?.({ left: 0, behavior: 'instant' });
    });
  }, [manualSeq, manualItems]);

  const persistSeen = useCallback((v: string) => {
    try { localStorage.setItem(KEY, v); } catch { /* 忽略 */ }
    if (useSettings.getState().seenWhatsNew !== v) {
      useSettings.getState().set('seenWhatsNew', v);
      void saveSetting('seenWhatsNew', v);
    }
  }, []);

  useEffect(() => {
    if (!onboarded) {
      persistSeen(__APP_VERSION__);
      return;
    }
    const plan = planWhatsNew({
      current: __APP_VERSION__, onboarded,
      read: () => {
        try {
          return localStorage.getItem(KEY) ?? (seenWhatsNew || null);
        } catch {
          return seenWhatsNew || null;
        }
      },
      write: persistSeen,
    });
    if (plan) {
      setState(plan);
      setPage(0);
      setShowAll(false);
      const t = setTimeout(() => setOpen(true), 900);
      return () => clearTimeout(t);
    } // 等主畫面出來再跳，不搶開啟的瞬間
  }, [onboarded, seenWhatsNew, persistSeen]);

  // 開啟前保留原本焦點，關閉時歸還；同時鎖定 body 捲動，防止背景內容被滑動
  useEffect(() => {
    if (!open) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const releaseFocus = activateModalFocus(wrapRef.current);
    prevFocus.current = document.activeElement as HTMLElement | null;
    requestAnimationFrame(() => {
      wrapRef.current?.querySelector<HTMLElement>('button:not([disabled])')?.focus({ preventScroll: true });
    });

    return () => {
      releaseFocus();
      document.body.style.overflow = prevOverflow;
      const el = prevFocus.current;
      prevFocus.current = null;
      setTimeout(() => el?.isConnected && el.focus?.({ preventScroll: true }), 0);
    };
  }, [open]);

  // 阻擋觸控事件穿透至背景：點擊在遮罩上時阻止捲動穿透，彈窗內保持 1:1 跟手原生捲動
  useEffect(() => {
    const el = wrapRef.current;
    if (!open || !el) return;
    const onTouchMove = (e: TouchEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('.whatsnew-modal')) return;
      e.preventDefault();
    };
    el.addEventListener('touchmove', onTouchMove, { passive: false });
    return () => el.removeEventListener('touchmove', onTouchMove);
  }, [open]);

  const allItems = state?.items ?? [];
  const visibleItems = showAll || allItems.length <= 3 ? allItems : allItems.slice(-3);
  const hasMoreUpdates = !showAll && allItems.length > 3;
  const n = visibleItems.length;
  const isLast = page >= n - 1;

  const goToPage = useCallback((idx: number) => {
    const target = Math.max(0, Math.min(n - 1, idx));
    if (target === page) return;
    haptic('selection');
    setPage(target);
    const el = sliderRef.current;
    if (el) {
      isNavigatingRef.current = true;
      if (navTimerRef.current) clearTimeout(navTimerRef.current);
      el.style.scrollSnapType = 'none';
      el.scrollTo({ left: target * el.clientWidth, behavior: 'smooth' });
      navTimerRef.current = window.setTimeout(() => {
        if (el) el.style.scrollSnapType = '';
        isNavigatingRef.current = false;
      }, 350);
    }
  }, [n, page]);

  const onScroll = () => {
    if (isNavigatingRef.current) return;
    const el = sliderRef.current;
    if (!el || el.clientWidth === 0) return;
    const p = Math.round(el.scrollLeft / el.clientWidth);
    if (p !== page && p >= 0 && p < n) {
      haptic('selection');
      setPage(p);
    }
  };

  const close = useCallback(() => {
    setOpen(false);
    useWhatsNewStore.getState().close();
    persistSeen(__APP_VERSION__);
  }, [persistSeen]);

  // 鍵盤 Esc 關閉、左右箭頭換頁與 Tab 焦點鎖定
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { close(); return; }
      if (e.key === 'Tab' && wrapRef.current) {
        const list = [...wrapRef.current.querySelectorAll<HTMLElement>('button:not([disabled]), [tabindex]:not([tabindex="-1"])')];
        if (list.length) {
          const first = list[0], last = list[list.length - 1];
          if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
          else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
        }
        return;
      }
      if (n <= 1) return;
      if (e.key === 'ArrowRight') {
        goToPage(page + 1);
      } else if (e.key === 'ArrowLeft') {
        goToPage(page - 1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, n, page, goToPage, close]);

  if (!state || !open || n === 0) return null;

  return (
    <div
      ref={wrapRef}
      className="whatsnew-wrap"
      role="dialog"
      aria-modal="true"
      aria-labelledby="whatsnew-modal-title"
    >
      <div className="whatsnew-backdrop" aria-hidden="true" onClick={close} />
      <div className="whatsnew-modal">
        <header className="whatsnew-header">
          <h2 id="whatsnew-modal-title" className="whatsnew-title">版本更新重點</h2>
          <div className="whatsnew-header-end">
            <span className="whatsnew-count">{page + 1} / {n}</span>
            <button
              type="button"
              className="whatsnew-close-btn"
              aria-label="關閉版本更新重點"
              title="關閉"
              onClick={close}
            >
              <Icon name="close" size={16} stroke={2.2} />
            </button>
          </div>
        </header>

        <div
          ref={sliderRef}
          className="whatsnew-slider"
          onScroll={onScroll}
        >
          <div className="whatsnew-slides">
            {visibleItems.map((f, i) => (
              <article key={`${f.version}-${f.title}-${i}`} className="whatsnew-slide">
                <div className="whatsnew-card">
                  <header>
                    <h3>{f.title}</h3>
                    <span className="whatsnew-ver" title={`${f.date} 更新`}>v{f.version}</span>
                  </header>
                  <p className="whatsnew-intro">{f.intro}</p>
                  <div className="whatsnew-how">
                    <b>如何使用</b>
                    <span>{f.howto}</span>
                  </div>
                </div>
              </article>
            ))}
          </div>
        </div>

        {n > 1 && (
          <div className="whatsnew-dots" role="tablist" aria-label="切換功能">
            {visibleItems.map((f, i) => (
              <button
                key={`${f.title}-${i}`}
                role="tab"
                aria-selected={i === page}
                aria-label={`${i + 1} / ${n}：${f.title}`}
                className={i === page ? 'on' : ''}
                onClick={() => goToPage(i)}
              />
            ))}
          </div>
        )}

        {hasMoreUpdates && (
          <button
            type="button"
            className="whatsnew-all-btn"
            onClick={() => {
              setShowAll(true);
              setPage(0);
              requestAnimationFrame(() => {
                sliderRef.current?.scrollTo?.({ left: 0, behavior: 'instant' });
              });
            }}
          >
            查看全部更新（共 {allItems.length} 項）
          </button>
        )}

        <div className={`whatsnew-actions${n <= 1 ? ' single' : ''}`}>
          {n > 1 && (
            <button
              type="button"
              className="btn secondary"
              disabled={page === 0}
              onClick={() => goToPage(page - 1)}
              aria-label="上一頁"
            >
              上一頁
            </button>
          )}
          {isLast ? (
            <button
              type="button"
              className="btn"
              onClick={close}
            >
              知道了
            </button>
          ) : (
            <button
              type="button"
              className="btn"
              onClick={() => goToPage(page + 1)}
            >
              下一頁
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
