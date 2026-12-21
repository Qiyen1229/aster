import type { RefObject } from 'react';
import { inboxExpiresAt, inboxExpiresSoon, type ChannelHealthAlert, type InboxEntry } from '@/services/inbox';
import { Icon } from '@/ui/Icon';
import type { PendingInboxPair } from './inboxPageHelpers';

export interface InboxStatusBannersProps {
  expiringCount: number;
  expiredCount: number;
  now: number;
  entries: InboxEntry[] | null;
  pairs: Map<number, PendingInboxPair>;
  listRef: RefObject<HTMLElement | null>;
  healthAlerts: ChannelHealthAlert[];
  readyCount: number;
  batchBusy: boolean;
  onNavigateShortcuts: (hash?: string) => void;
  onBookReady: () => void;
}

export function InboxStatusBanners({
  expiringCount,
  expiredCount,
  now,
  entries,
  pairs,
  listRef,
  healthAlerts,
  readyCount,
  batchBusy,
  onNavigateShortcuts,
  onBookReady,
}: InboxStatusBannersProps) {
  return (
    <>
      {(expiringCount > 0 || expiredCount > 0) && (
        <div className={`inbox-note-bar inbox-expiry-summary${expiringCount ? ' warning' : ''}`} role="status">
          {expiringCount > 0 && <button type="button" className="touch-action-text" onClick={() => {
            const expiring = entries?.find(({ item }) => inboxExpiresSoon(now, inboxExpiresAt(item)));
            if (!expiring) return;
            const id = [...pairs.entries()].find(([, pair]) => pair.first.item.id === expiring.item.id || pair.second.item.id === expiring.item.id)?.[0] ?? expiring.item.id;
            const target = listRef.current?.querySelector<HTMLElement>(`[data-notice-id="${id}"]`);
            target?.scrollIntoView?.({ block: 'center', behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
            target?.focus({ preventScroll: true });
          }}>24 小時內到期 {expiringCount} 則 <Icon name="chevronR" size={14} /></button>}
          {expiredCount > 0 && <div>近 7 天已到期清除 {expiredCount} 則</div>}
        </div>
      )}
      {healthAlerts.length > 0 && (
        <div className="list" role="note" aria-label="通道健康提醒" style={{ marginBottom: 12 }}>
          {healthAlerts.map((a) => {
            const isEmail = a.source === 'email';
            return (
              <button
                key={`${a.source}-${a.kind}`}
                type="button"
                className="row"
                onClick={() => onNavigateShortcuts(isEmail ? '#email' : undefined)}
              >
                <span className="row-main">
                  <span className="row-title" style={{ color: 'var(--warning)' }}>{a.message}</span>
                  <span className="row-sub">{isEmail ? '點此檢查 Email 自動轉寄設定' : '點此檢查捷徑設定'}</span>
                </span>
                <Icon name="chevronR" className="row-chev" />
              </button>
            );
          })}
        </div>
      )}
      {readyCount > 1 && (
        <div className="inbox-sticky-bar">
          <span className="inbox-sticky-text">共 {readyCount} 筆可直接入帳</span>
          <button type="button" className="btn-primary" disabled={batchBusy} onClick={onBookReady}>
            全部入帳（{readyCount} 筆）
          </button>
        </div>
      )}
    </>
  );
}
