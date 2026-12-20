/**
 * 首頁收件匣入口條：位於 Hero 下方（折線以上），集中顯示待處理筆數與需注意提醒，
 * 點擊直接進入收件匣頁（單一正式處理入口），消除雙重 UI 與行為漂移。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { db } from '@/db/schema';
import { AUTH_ENABLED } from '@/stores/auth';
import { INBOX_PENDING_SNAPSHOT, useInboxCount, type InboxPendingSnapshot } from '@/services/inboxCount';
import type { InboxEntry } from '@/services/inbox';
import type { ForecastData } from '@/services/forecast';
import { Icon } from '@/ui/Icon';

export default function HomeInbox() {
  const navigate = useNavigate();
  const count = useInboxCount((s) => s.n);
  const [entries, setEntries] = useState<InboxEntry[] | null>(null);
  const [snapshot, setSnapshot] = useState<{ count: number; attentionCount: number } | null>(null);
  const [fc, setFc] = useState<ForecastData | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const reloadingRef = useRef(false);
  const prevCountRef = useRef(count);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  // SWR 秒開：掛載瞬間先讀本機快照，讓橫幅在數毫秒內出現，不必等待網路與完整解析
  useEffect(() => {
    if (!AUTH_ENABLED) return;
    let alive = true;
    void db.meta.get(INBOX_PENDING_SNAPSHOT).then((row) => {
      if (!alive || !mountedRef.current) return;
      const val = row?.value as InboxPendingSnapshot | undefined;
      const cnt = Array.isArray(val?.ids) ? val.ids.length : 0;
      if (cnt > 0) {
        setSnapshot({ count: cnt, attentionCount: typeof val?.attentionCount === 'number' ? val.attentionCount : 0 });
      }
    }).catch(() => undefined);
    return () => { alive = false; };
  }, []);

  const reload = useCallback(async () => {
    reloadingRef.current = true;
    try {
      const m = await import('@/services/inbox');
      const inboxList = await m.loadInbox();
      if (!mountedRef.current) return;
      prevCountRef.current = useInboxCount.getState().n;
      setEntries(inboxList);
      setSnapshot(null);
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
      setSnapshot(null);
      const msg = (err as Error)?.message;
      if (msg) {
        setLoadError(msg);
        return;
      }
      const { getInboxSyncState } = await import('@/services/inbox');
      const state = await getInboxSyncState().catch(() => ({ lastSyncAt: null, lastError: null }));
      if (!mountedRef.current) return;
      setLoadError(state.lastError || '收件匣載入失敗');
    } finally {
      reloadingRef.current = false;
    }
  }, []);

  useEffect(() => {
    if (AUTH_ENABLED) void reload();
  }, [reload]);

  useEffect(() => {
    if (!AUTH_ENABLED) return;
    if (!reloadingRef.current && count > prevCountRef.current) void reload();
    prevCountRef.current = count;
  }, [count, reload]);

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
  const inboxCount = entries !== null ? entries.length : (snapshot?.count ?? 0);
  const pendingTotal = inboxCount + fcCount;
  if (pendingTotal === 0) return null;

  const attentionCount = entries !== null
    ? entries.filter((e) =>
        Boolean(e.review || e.ambiguous || e.dup || !e.drafts.length || e.matchedDebts?.length || e.matchedRefunds?.length),
      ).length
    : (snapshot?.attentionCount ?? 0);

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
            : fcCount > 0 && inboxCount === 0
              ? `含 ${fcCount} 筆預計扣款 · 點擊前往處理`
              : '點擊快速核對入帳'}
        </span>
      </span>
      <Icon name="chevronR" size={16} className="row-chev" />
    </button>
  );
}
