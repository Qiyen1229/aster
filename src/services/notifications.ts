/**
 * 提醒與通知。
 * 提醒在「開啟 App 時」與「App 在前景時」檢查，並透過 Service Worker 的 showNotification 顯示系統通知
 * （iOS 16.4+ 需先「加入主畫面」並允許通知）。不支援或未授權時，提醒會顯示在 App 內的提醒中心（鈴鐺）。
 * 啟用帳號系統時，另可開啟背景推播（services/push.ts）：由自架伺服器在 App 關閉時送出預先排好的提醒。
 */
import Dexie from 'dexie';
import { Capacitor } from '@capacitor/core';
import { LocalNotifications } from '@capacitor/local-notifications';
import { db } from '@/db/schema';
import type { Reminder } from '@/db/types';
import { useSettings } from '@/stores/settings';
import { computeBudgets } from '@/db/repo/plan';
import { creditCardStatement } from '@/db/repo/accounts';
import { creditAvailability } from '@/domain/creditcard';
import { addDays, todayKey, weekRange } from '@/domain/period';
import { formatMoney } from '@/domain/money';
import type { OutgoingMeta } from './outgoing';

export type NotifyKind = Reminder['kind'];

export function isStandalone(): boolean {
  return window.matchMedia('(display-mode: standalone)').matches || (navigator as any).standalone === true;
}
export function isIOS(): boolean {
  return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

export type PermissionState = 'granted' | 'denied' | 'default' | 'unsupported' | 'needs-install';

let nativePermCache: PermissionState = 'default';

function mapNativePermission(display?: string): PermissionState {
  if (display === 'granted') return 'granted';
  if (display === 'denied') return 'denied';
  return 'default';
}

function hashNotificationId(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0;
  return (Math.abs(h) % 2_000_000_000) + 1;
}

export function notificationSupport(): PermissionState {
  if (Capacitor.isNativePlatform()) return nativePermCache;
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return 'unsupported';
  if (isIOS() && !isStandalone()) return 'needs-install';
  if (!('Notification' in window) || !('serviceWorker' in navigator)) return 'unsupported';
  return Notification.permission as PermissionState;
}

export async function checkNotificationSupport(): Promise<PermissionState> {
  if (Capacitor.isNativePlatform()) {
    try {
      const { display } = await LocalNotifications.checkPermissions();
      nativePermCache = mapNativePermission(display);
      return nativePermCache;
    } catch {
      return nativePermCache;
    }
  }
  return notificationSupport();
}

export async function requestPermission(): Promise<PermissionState> {
  if (Capacitor.isNativePlatform()) {
    const { display } = await LocalNotifications.requestPermissions();
    nativePermCache = mapNativePermission(display);
    return nativePermCache;
  }
  const s = notificationSupport();
  if (s === 'needs-install' || s === 'unsupported') return s;
  const r = await Notification.requestPermission();
  return r as PermissionState;
}

const outgoingSentKey = (id: string) => `outgoing_summary_sent:${id}`;

/** 原子領取「對外富卡片已送出」標記，與 db.reminders 脫鉤（避免背景推播先寫入 reminders 後永遠擋掉週報／月報富卡片） */
async function claimOutgoingSent(id: string): Promise<boolean> {
  const key = outgoingSentKey(id);
  return Dexie.ignoreTransaction(() =>
    db.transaction('rw', db.meta, async () => {
      if (await db.meta.get(key)) return false;
      await db.meta.put({ key, value: Date.now() });
      return true;
    }),
  );
}

/**
 * 顯示通知（系統通知 + 寫入提醒中心）；同一個 id 只會通知一次。
 * system=false：只寫入提醒中心（背景推播已經送過系統通知時，避免重複跳出）；
 * 若 outgoing.always 為 true，即使 db.reminders 已存在（例如由背景推播寫入），仍會獨立去重並將完整摘要卡送往對外通道（LINE／Discord／Telegram）。
 */
export async function notify(title: string, body: string, url = '/', kind: NotifyKind = 'daily_log', dedupeId?: string, opts: { system?: boolean; outgoing?: OutgoingMeta } = {}) {
  const id = dedupeId ?? `${kind}:${title}:${todayKey()}`;
  const existing = await db.reminders.get(id);
  if (existing) {
    if (opts.outgoing?.always && await claimOutgoingSent(id)) {
      void import('./outgoing').then((m) => m.emitFromReminder(kind, title, body, url, id, opts.outgoing));
    }
    return;
  }
  const row: Reminder = { id, kind, refId: url, dueAt: Date.now(), done: 0, notifiedAt: Date.now(), title, body };
  await db.reminders.put(row);
  // 同時轉送到對外通道（Discord／Telegram／LINE／Webhook）
  if (opts.outgoing?.always) {
    if (await claimOutgoingSent(id)) {
      void import('./outgoing').then((m) => m.emitFromReminder(kind, title, body, url, id, opts.outgoing));
    }
  } else if (opts.system !== false) {
    void import('./outgoing').then((m) => m.emitFromReminder(kind, title, body, url, id, opts.outgoing));
  }
  const { notify: cfg } = useSettings.getState();
  if (opts.system === false || !cfg.enabled) return;
  const perm = Capacitor.isNativePlatform() ? await checkNotificationSupport() : notificationSupport();
  if (perm !== 'granted') return;
  if (Capacitor.isNativePlatform()) {
    try {
      await LocalNotifications.schedule({
        notifications: [{
          id: hashNotificationId(id),
          title,
          body,
          schedule: { at: new Date(Date.now() + 200) },
          extra: { url },
        }],
      });
    } catch { /* 忽略 */ }
    return;
  }
  try {
    const reg = await navigator.serviceWorker.ready;
    await reg.showNotification(title, { body, icon: '/icons/icon-192.png', badge: '/icons/favicon-32.png', tag: id, data: { url } });
  } catch {
    try { new Notification(title, { body, icon: '/icons/icon-192.png' }); } catch { /* 忽略 */ }
  }
}

/**
 * 這一天使用者有沒有「自己記帳」：手動記的帳目或轉帳才算。
 * 週期帳目、分期、股票買賣、股利、範例資料是系統自動產生的，不能因為它們就當作使用者今天記過帳。
 */
export async function hasLoggedOn(date: string): Promise<boolean> {
  const txs = await db.transactions.where('date').equals(date).toArray();
  if (txs.some((t) => !t.deletedAt && !t.isSample && !t.transferId && !t.recurringRuleId && !t.installmentId && !t.stockTradeId && !t.dividendId)) return true;
  return (await db.transfers.where('date').equals(date).filter((t) => !t.deletedAt).count()) > 0;
}

/** 開啟 App／回到前景時檢查所有提醒條件 */
export async function runReminderChecks(now = new Date()) {
  const s = useSettings.getState();
  const cfg = s.notify;
  const today = todayKey();

  // 每日記帳提醒：超過設定時間且今天尚未記帳
  if (cfg.daily) {
    const [h, m] = cfg.dailyTime.split(':').map(Number);
    if (now.getHours() * 60 + now.getMinutes() >= h * 60 + m) {
      if (!(await hasLoggedOn(today))) await notify('今天還沒記帳喔 ✍️', '花 10 秒記下今天的花費吧', '/add', 'daily_log', `daily:${today}`);
    }
  }

  // 信用卡繳款提醒（固定開啟；已設自動扣繳者只在扣款帳戶餘額不足時預警）
  for (const acc of await db.accounts.where('type').equals('credit').toArray()) {
    if (acc.archived || acc.deletedAt || !acc.credit) continue;
    const st = await creditCardStatement(acc);
    if (!st) continue;
    const due = creditAvailability(acc.credit.limitMinor, acc.balanceMinor, st.unbilledMinor, 0).billedUnpaidMinor;
    if (due <= 0) continue;
    if (st.cycle.dueDate < today || st.cycle.dueDate > addDays(today, cfg.cardDueDays)) continue;
    if (acc.credit.autoPayAccountId) {
      const payAcc = await db.accounts.get(acc.credit.autoPayAccountId);
      if (payAcc && !payAcc.deletedAt && !payAcc.archived && payAcc.currency === acc.currency && payAcc.balanceMinor < due) {
        const shortfall = due - payAcc.balanceMinor;
        await notify(
          `⚠️ ${acc.name} 自動扣繳餘額不足`,
          `${st.cycle.dueDate} 將從「${payAcc.name}」扣繳 ${formatMoney(due, acc.currency)}，目前餘額 ${formatMoney(payAcc.balanceMinor, payAcc.currency)}（尚缺 ${formatMoney(shortfall, acc.currency)}）`,
          `/accounts/${payAcc.id}`,
          'card_due',
          `card-shortfall:${acc.id}:${st.cycle.dueDate}`,
        );
      }
      continue;
    }
    await notify(`💳 ${acc.name} 繳款提醒`, `本期應繳 ${formatMoney(due, acc.currency)}，截止日 ${st.cycle.dueDate}`,
      `/accounts/${acc.id}`, 'card_due', `card:${acc.id}:${st.cycle.dueDate}`);
  }

  // 預算警示（固定開啟）
  for (const v of await computeBudgets(today)) {
    if (v.status.level === 'ok') continue;
    const over = v.status.level === 'over';
    const pct = Math.max(0, Math.round(v.status.pct));
    const spentFmt = formatMoney(v.status.spent, v.budget.currency, { decimals: 0 });
    const limitFmt = formatMoney(v.status.limit, v.budget.currency, { decimals: 0 });
    const remFmt = formatMoney(v.status.remaining, v.budget.currency, { decimals: 0 });
    await notify(
      over ? `⚠️ 「${v.budget.name}」已超支` : `「${v.budget.name}」已用 ${pct}%`,
      `本期剩餘 ${formatMoney(v.status.remaining, v.budget.currency)}`,
      '/plan?tab=budget',
      'budget',
      `budget:${v.budget.id}:${v.period.start}:${v.status.level}`,
      {
        outgoing: {
          event: 'budget',
          level: over ? 'alert' : 'warn',
          subtitle: `${v.period.start} ～ ${v.period.end}`,
          fields: [['已花', spentFmt], ['預算上限', limitFmt], ['剩餘', remFmt]],
          bars: [{ label: v.budget.name, value: spentFmt, pct: Math.min(100, pct), color: over ? '#FF453A' : '#FF9F0A' }],
        },
      },
    );
  }

  // 單次排程（對話框「下週二 15:30 記一筆午餐 200」）：到那天、那個時間主動通知；在收件匣按一下才入帳
  {
    const nowHm = new Date().toTimeString().slice(0, 5);
    for (const r of await db.recurring_rules.toArray()) {
      if (r.rule.count !== 1 || !r.pendingDates.length) continue;
      for (const d of r.pendingDates) {
        if (d > today || (d === today && r.at && nowHm < r.at)) continue;
        const amt = formatMoney(r.template.amountMinor ?? 0, r.template.currency ?? s.baseCurrency);
        await notify(`⏰ 該記一筆了：${r.name}`, `${amt}，到收件匣按一下確認入帳`, '/inbox', 'subscription', `once:${r.id}:${d}`);
      }
    }
  }

  // 訂閱續約與週期待確認（固定開啟）
  for (const r of await db.recurring_rules.where('active').equals(1).toArray()) {
    if (r.pendingDates.length && r.rule.count !== 1) {
      await notify(`🔁 ${r.name} 待確認`, `有 ${r.pendingDates.length} 筆週期帳目等待確認入帳`, '/plan?tab=recurring', 'subscription', `pending:${r.id}:${r.pendingDates.join(',')}`);
    }
    if (r.kind === 'subscription' && r.nextDue >= today && r.nextDue <= addDays(today, r.remindDaysBefore)) {
      await notify(`📅 ${r.name} 即將續約`, `${r.nextDue} 將扣款 ${formatMoney(r.template.amountMinor ?? 0, r.template.currency ?? s.baseCurrency)}`,
        '/plan?tab=recurring', 'subscription', `sub:${r.id}:${r.nextDue}`);
    }
  }

  // 週報／月報：新的一週（月）開始那天 9 點後，摘要上一週（月）；
  // 有開背景推播時系統通知不再重複跳出，但仍以 weekly/monthly 事件把完整金額與分類小圖表送往 LINE／Discord／Telegram。
  for (const unit of ['week', 'month'] as const) {
    if (!(unit === 'week' ? cfg.weekly : cfg.monthly)) continue;
    const { summaryRange, summaryTitle, loadSummary } = await import('./summary');
    const curStart = summaryRange(unit, today).range.start;
    if (now.getTime() < new Date(`${curStart}T09:00:00`).getTime()) continue;
    const id = `${unit === 'week' ? 'weekly' : 'monthly'}:${curStart}`;
    const hasReminder = !!(await db.reminders.get(id));
    const hasOutgoingSent = !!(await Dexie.ignoreTransaction(() => db.meta.get(outgoingSentKey(id))));
    if (hasReminder && hasOutgoingSent) continue;
    const sum = await loadSummary(unit, addDays(curStart, -1));
    if (!sum.count) continue;
    const label = unit === 'week' ? '上週' : `${Number(sum.range.start.slice(5, 7))} 月`;
    const fmt0 = (m: number) => formatMoney(m, s.baseCurrency, { decimals: 0 });
    const cats = await db.categories.toArray();
    const catMap = new Map(cats.map((c) => [c.id, c]));
    const net = sum.income - sum.expense;
    const diffText = sum.changePct === null
      ? '—'
      : Math.abs(sum.changePct) < 1
        ? '持平'
        : `${sum.changePct > 0 ? '▲' : '▼'} ${Math.abs(Math.round(sum.changePct))}%`;
    const bars = sum.expense > 0
      ? sum.categories
          .filter((c) => c.amount > 0)
          .slice(0, 5)
          .map((c) => {
            const cat = catMap.get(c.id);
            return {
              label: cat?.name ?? '其他',
              value: fmt0(c.amount),
              pct: Math.round((c.amount / sum.expense) * 100),
              color: cat?.color,
            };
          })
      : [];
    const subtitle = `${summaryTitle(unit, sum.range)}・共 ${sum.count} 筆`;
    const fields: [string, string][] = [
      ['支出', fmt0(sum.expense)],
      ['收入', fmt0(sum.income)],
      ['結餘', `${net >= 0 ? '+' : ''}${fmt0(net)}`],
      ['較上期支出', diffText],
    ];
    await notify(
      `${unit === 'week' ? '📊' : '📅'} ${label}花了 ${fmt0(sum.expense)}`,
      sum.insights.slice(0, 2).join(' '),
      `/reports/summary?unit=${unit}&date=${sum.range.start}`,
      'insight',
      id,
      {
        system: !cfg.push,
        outgoing: {
          event: unit === 'week' ? 'weekly' : 'monthly',
          always: true,
          level: 'info',
          subtitle,
          fields,
          bars,
        },
      },
    );
  }

  // 備份提醒（固定開啟，預設每 14 天檢查一次）：同一週最多通知一次
  {
    const BACKUP_REMIND_DAYS = 14;
    const last = (await db.meta.get('lastBackupAt'))?.value as number | undefined;
    const txCount = await db.transactions.count();
    const weekKey = weekRange(today, s.weekStart).start;
    if (txCount > 20 && (!last || Date.now() - last > BACKUP_REMIND_DAYS * 86400000)) {
      await notify('💾 該備份囉', last ? `距離上次備份已 ${Math.floor((Date.now() - last) / 86400000)} 天` : '你還沒有備份過資料', '/settings/backup', 'backup', `backup:${weekKey}`);
    }
  }
}

export async function markAllRead() {
  await db.reminders.where('done').equals(0).modify({ done: 1 });
}

/** 清除通知：全部從提醒中心隱藏（保留資料列避免同一天重複通知） */
export async function clearAllReminders() {
  await db.reminders.toCollection().modify({ done: 1, cleared: 1 });
}

/** 刪除單則通知：從提醒中心隱藏（保留資料列避免同一天重複通知） */
export async function clearReminder(id: string) {
  await db.reminders.update(id, { done: 1, cleared: 1 });
}
