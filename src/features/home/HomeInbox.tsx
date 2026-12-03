/**
 * 首頁收件匣入口條：位於 Hero 下方（折線以上），集中顯示待處理筆數與需注意提醒，
 * 點擊直接進入收件匣頁（單一正式處理入口），消除雙重 UI 與行為漂移。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { AUTH_ENABLED } from '@/stores/auth';
import { useInboxCount } from '@/services/inboxCount';
import type { InboxEntry } from '@/services/inbox';
import type { ForecastData } from '@/services/forecast';
import { Icon } from '@/ui/Icon';

export default function HomeInbox() {
  const navigate = useNavigate();
  const count = useInboxCount((s) => s.n);
  const [entries, setEntries] = useState<InboxEntry[] | null>(null);
  const [fc, setFc] = useState<ForecastData | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const reload = useCallback(async () => {
    try {
      const m = await import('@/services/inbox');
      const inboxList = await m.loadInbox();
      if (!mountedRef.current) return;
      setEntries(inboxList);
      setLoadError(null);
      void import('@/services/forecast')
        .then((fm) => fm.loadForecast())
        .then((forecastData) => {
          if (mountedRef.current) setFc(forecastData);
        })
        .catch(() => {
          if (mountedRef.current) setFc({ rules: [], predicted: [] });
        });
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = (err as Error)?.message;
      if (msg) {
        setLoadError(msg);
        return;
      }
      const { getInboxSyncState } = await import('@/services/inbox');
      const state = await getInboxSyncState().catch(() => ({ lastSyncAt: null, lastError: null }));
      if (!mountedRef.current) return;
      setLoadError(state.lastError || '收件匣載入失敗');
    }
  }, []);

  useEffect(() => {
    if (AUTH_ENABLED) void reload();
  }, [reload, count]);

  useEffect(() => {
    if (!AUTH_ENABLED) return;
    const onRefresh = () => {
      if (document.visibilityState === 'hidden') return;
      void reload();
    };
    window.addEventListener('focus', onRefresh);
    document.addEventListener('visibilitychange', onRefresh);
    return () => {
      window.removeEventListener('focus', onRefresh);
      document.removeEventListener('visibilitychange', onRefresh);
    };
  }, [reload]);

  if (!AUTH_ENABLED) return null;

  if (loadError) {
    return (
      <section className="home-inbox" aria-label="收件匣">
        <div className="list">
          <div className="row" role="alert">
            <span className="row-main">
              <span className="row-title">讀取失敗</span>
              <span className="row-sub">收件匣暫時讀不到：{loadError}</span>
            </span>
            <button type="button" className="btn-secondary" onClick={() => void reload()}>重試</button>
          </div>
        </div>
      </section>
    );
  }

  const fcCount = (fc?.rules.length ?? 0) + (fc?.predicted.length ?? 0);
  const pendingTotal = (entries?.length ?? 0) + fcCount;
  if (pendingTotal === 0) return null;

  const attentionCount = (entries ?? []).filter((e) =>
    Boolean(e.review || e.ambiguous || e.dup || !e.drafts.length || e.matchedDebts?.length || e.matchedRefunds?.length),
  ).length;

  return (
    <button
      type="button"
      className={`home-inbox-banner${attentionCount > 0 ? ' has-attention' : ''}`}
      onClick={() => navigate('/inbox')}
      aria-label={`收件匣有 ${pendingTotal} 筆待處理，點擊前往處理`}
    >
      <span className="home-inbox-banner-icon" aria-hidden="true">
        <Icon name="inbox" size={18} />
      </span>
      <span className="home-inbox-banner-main">
        <span className="home-inbox-banner-title">
          收件匣有 {pendingTotal} 筆待處理
        </span>
        <span className="home-inbox-banner-sub">
          {attentionCount > 0
            ? `${attentionCount} 筆需注意 · 點擊前往處理`
            : fcCount > 0 && !(entries?.length ?? 0)
              ? `含 ${fcCount} 筆預計扣款 · 點擊前往處理`
              : '點擊快速核對入帳'}
        </span>
      </span>
      <Icon name="chevronR" size={16} className="row-chev" />
    </button>
  );
}
