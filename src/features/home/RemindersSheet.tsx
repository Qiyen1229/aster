/**
 * 通知中心（獨立頁面 /reminders）：集中處理待處理事項（單筆左滑核實）、收件匣待確認（單列直達）與各類財務提醒。
 */
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '@/db/schema';
import { AttentionCard } from './AttentionCard';
import { clearAllReminders, clearReminder, markAllRead, notificationSupport, runReminderChecks } from '@/services/notifications';
import { Sheet } from '@/ui/Sheet';
import { EmptyState } from '@/ui/controls';
import { SwipeRow } from '@/ui/SwipeRow';
import { Icon } from '@/ui/Icon';
import { snackUndo } from '@/stores/ui';

const ICON: Record<string, string> = { daily_log: '✍️', card_due: '💳', budget: '🎯', subscription: '🔁', price_alert: '📈', backup: '💾', sync: '☁️', insight: '💡', invoice: '🧾', inbox: '📥' };

export function useUnreadCount() {
  return useLiveQuery(() => db.reminders.where('done').equals(0).count(), []) ?? 0;
}

function RemindersContent({ onGo }: { onGo?: () => void }) {
  const navigate = useNavigate();
  const list = useLiveQuery(() => db.reminders.orderBy('dueAt').reverse().filter((r) => !r.cleared).limit(60).toArray(), []) ?? [];
  const support = notificationSupport();
  const inboxList = list.filter((r) => r.kind === 'inbox');
  const otherList = list.filter((r) => r.kind !== 'inbox');

  const goInbox = () => {
    void Promise.all(inboxList.map((r) => db.reminders.update(r.id, { done: 1 })));
    onGo?.();
    navigate('/inbox');
  };

  const clearInboxGroup = () => {
    const ids = inboxList.map((r) => r.id);
    void Promise.all(ids.map((id) => clearReminder(id))).then(() =>
      snackUndo(`已清除 ${ids.length} 則收件匣通知`, async () => {
        await Promise.all(ids.map((id) => db.reminders.update(id, { cleared: undefined })));
      }),
    );
  };

  return (
    <div className="rem-stack">
      {support !== 'granted' && (
        <button type="button" className="rem-notice-banner" onClick={() => { onGo?.(); navigate('/settings/notifications'); }}>
          <span aria-hidden="true">🔔</span>
          <span className="row-main">
            {support === 'needs-install'
              ? '把 App 加入主畫面後即可開啟系統通知（iOS 16.4+）'
              : support === 'unsupported'
                ? '此瀏覽器不支援系統通知，提醒會顯示在這裡'
                : '開啟系統通知，帳單與預算提醒不漏接'}
          </span>
          <Icon name="chevronR" size={16} className="row-chev" />
        </button>
      )}
      <AttentionCard onGo={onGo} hideInbox={inboxList.length > 0} />
      {list.length === 0 ? (
        <EmptyState emoji="🔕" title="目前沒有通知" text="帳單到期、預算警示、訂閱續約與到價提醒都會出現在這裡。" />
      ) : (
        <section aria-label="通知紀錄">
          <div className="rem-section-title">通知紀錄</div>
          <div className="list">
            {inboxList.length > 0 && (
              <SwipeRow flat collapse onDelete={clearInboxGroup} onTap={goInbox}>
                <div className="row">
                  <span aria-hidden="true" style={{ fontSize: 22 }}>📥</span>
                  <div className="row-main">
                    <div className="row-title" style={{ fontWeight: inboxList.some((r) => !r.done) ? 600 : 400 }}>
                      收件匣有新項目（{inboxList.length} 則）
                    </div>
                    <div className="row-sub">點擊前往收件匣確認</div>
                  </div>
                  <Icon name="chevronR" size={16} className="row-chev" />
                </div>
              </SwipeRow>
            )}
            {otherList.map((r) => (
              <SwipeRow
                key={r.id}
                flat
                collapse
                onDelete={() => void clearReminder(r.id).then(() => snackUndo(`已清除「${r.title}」`, async () => { await db.reminders.update(r.id, { cleared: undefined }); }))}
                onTap={() => {
                  void db.reminders.update(r.id, { done: 1 });
                  onGo?.();
                  if (r.refId.startsWith('/')) navigate(r.refId);
                }}
              >
                <div className="row">
                  <span aria-hidden="true" style={{ fontSize: 22 }}>{ICON[r.kind] ?? '🔔'}</span>
                  <div className="row-main">
                    <div className="row-title" style={{ fontWeight: r.done ? 400 : 600 }}>{r.title}</div>
                    <div className="row-sub" style={{ whiteSpace: 'normal' }}>{r.body}</div>
                  </div>
                  <span className="row-sub">{new Date(r.dueAt).toLocaleDateString('zh-TW', { month: 'numeric', day: 'numeric' })}</span>
                </div>
              </SwipeRow>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

export function RemindersPage() {
  const navigate = useNavigate();
  const list = useLiveQuery(() => db.reminders.orderBy('dueAt').reverse().filter((r) => !r.cleared).limit(60).toArray(), []) ?? [];
  const [check, setCheck] = useState<{ phase: 'idle' | 'busy' | 'done'; found: number }>({ phase: 'idle', found: 0 });
  const timer = useRef<number>();

  useEffect(() => {
    return () => {
      window.clearTimeout(timer.current);
      void markAllRead();
    };
  }, []);

  const recheck = async () => {
    if (check.phase === 'busy') return;
    window.clearTimeout(timer.current);
    setCheck({ phase: 'busy', found: 0 });
    navigator.vibrate?.(8);
    const before = await db.reminders.count();
    await Promise.all([runReminderChecks().catch(() => undefined), new Promise((r) => setTimeout(r, 700))]);
    const found = Math.max(0, (await db.reminders.count()) - before);
    setCheck({ phase: 'done', found });
    timer.current = window.setTimeout(() => setCheck({ phase: 'idle', found: 0 }), 2200);
  };

  return (
    <main className="page">
      <header className="topbar">
        <button type="button" className="icon-btn" aria-label="返回" onClick={() => navigate(-1)}>
          <Icon name="chevronL" />
        </button>
        <h1>通知中心</h1>
        <div className="rem-topbar-actions">
          {list.length > 0 && (
            <button type="button" className="btn-secondary" onClick={() => void clearAllReminders()}>
              清除
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            aria-label={check.phase === 'idle' ? '重新檢查' : check.phase === 'busy' ? '檢查中…' : check.found ? `新增 ${check.found} 則` : '沒有新提醒'}
            title="重新檢查"
            disabled={check.phase === 'busy'}
            onClick={() => void recheck()}
          >
            {check.phase === 'idle' ? <Icon name="repeat" /> : check.phase === 'busy' ? <Icon name="repeat" className="spin" /> : <Icon name="check" className="recheck-ok" />}
          </button>
        </div>
      </header>
      <RemindersContent />
    </main>
  );
}

export default RemindersPage;

export function RemindersSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Sheet open={open} onClose={() => { void markAllRead(); onClose(); }} title="通知中心">
      <RemindersContent onGo={onClose} />
    </Sheet>
  );
}
