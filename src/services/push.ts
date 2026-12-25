/**
 * 背景推播（Web Push）：App 關閉時也能收到提醒。
 *
 * 伺服器不知道你的帳目內容（可能已端對端加密），因此由 App 在每次開啟時算好「接下來 14 天」的提醒時間
 * （每日記帳、信用卡繳款、訂閱續約、心願冷靜期、備份、週報／月報），整批交給伺服器排程；伺服器到點只負責送出。
 * 啟用端對端加密時，推播文字不含金額與名稱。
 * 限制：iPhone 需 iOS 16.4 以上、加入主畫面，且網站需 HTTPS。
 */
import { Capacitor } from '@capacitor/core';
import { PushNotifications } from '@capacitor/push-notifications';
import { db } from '@/db/schema';
import { creditCardStatement } from '@/db/repo/accounts';
import { creditAvailability } from '@/domain/creditcard';
import { addDays, toDateKey, todayKey, weekRange } from '@/domain/period';
import { occurrences } from '@/domain/recurrence';
import { formatMoney } from '@/domain/money';
import { AUTH_ENABLED } from '@/stores/auth';
import { useSettings } from '@/stores/settings';
import { api } from './api';
import { deviceId, useSync } from './sync';
import { hasLoggedOn, notificationSupport, requestPermission } from './notifications';

export interface PushItem { id: string; at: number; title: string; body: string; url: string }

export function pushSupported(): boolean {
  if (Capacitor.isNativePlatform()) return AUTH_ENABLED;
  return AUTH_ENABLED && 'serviceWorker' in navigator && 'PushManager' in window && notificationSupport() !== 'needs-install' && notificationSupport() !== 'unsupported';
}

let cachedNativeToken: string | null = null;

async function registerNativePushToken(timeoutMs = 10_000): Promise<string> {
  let perm = await PushNotifications.checkPermissions();
  if (perm.receive === 'prompt' || perm.receive === 'prompt-with-rationale') {
    perm = await PushNotifications.requestPermissions();
  }
  if (perm.receive !== 'granted') throw new Error('請先允許通知');

  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const handles: Array<{ remove: () => Promise<void> }> = [];
    const timer = setTimeout(() => done(() => reject(new Error('取得推播憑證逾時'))), timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      for (const h of handles) void h.remove().catch(() => undefined);
    };
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };
    void Promise.all([
      PushNotifications.addListener('registration', (token) => done(() => resolve(token.value))),
      PushNotifications.addListener('registrationError', (err) => done(() => reject(new Error(err.error || '推播註冊失敗')))),
    ]).then((list) => {
      handles.push(...list);
      if (!settled) void PushNotifications.register().catch((e) => done(() => reject(e)));
    }).catch((e) => done(() => reject(e)));
  });
}

const fromB64Url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
const toB64Url = (b: ArrayBuffer | null) => (b ? btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') : '');

export interface PushStatus { public_key: string; subscribed: boolean; scheduled: number; devices: number; last_error: string }

export const fetchPushStatus = async (): Promise<PushStatus> => api<PushStatus>('/push/status', { query: { device_id: await deviceId() } });

/**
 * 確認這台裝置在瀏覽器與伺服器兩邊都有有效訂閱，缺的就補上。
 * 設定（含「背景推播」開關）會跟著帳號同步，但訂閱是每台裝置各自的；伺服器收到 410 也會刪掉訂閱。
 * 只要有任何一邊遺失，開關看起來是開的卻永遠收不到通知——所以每次開啟 App 都檢查。
 */
export async function ensurePushSubscription(): Promise<boolean> {
  if (Capacitor.isNativePlatform()) {
    if (!AUTH_ENABLED) return false;
    const device = await deviceId();
    const st = await api<PushStatus>('/push/status', { query: { device_id: device } }).catch(() => null);
    if (cachedNativeToken && st?.subscribed) return true;
    const token = cachedNativeToken || await registerNativePushToken();
    cachedNativeToken = token;
    await api('/push/subscribe', {
      method: 'POST',
      body: { device_id: device, endpoint: `apns://${token}`, keys: { p256dh: '', auth: '' }, platform: 'ios', token },
    }).catch(() => undefined);
    return true;
  }
  if (!pushSupported() || notificationSupport() !== 'granted') return false;
  const reg = await navigator.serviceWorker.ready;
  const device = await deviceId();
  const st = await api<PushStatus>('/push/status', { query: { device_id: device } });
  let sub = await reg.pushManager.getSubscription();
  // 伺服器換過 VAPID 金鑰（例如重建資料夾）時，舊訂閱要先取消
  const same = sub?.options.applicationServerKey && toB64Url(sub.options.applicationServerKey) === st.public_key;
  if (sub && !same) { await sub.unsubscribe().catch(() => undefined); sub = null; }
  if (sub && st.subscribed) return true;
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromB64Url(st.public_key) });
  await api('/push/subscribe', { method: 'POST', body: { device_id: device, endpoint: sub.endpoint, keys: { p256dh: toB64Url(sub.getKey('p256dh')), auth: toB64Url(sub.getKey('auth')) } } });
  return true;
}

export async function enablePush(): Promise<void> {
  if (!pushSupported()) throw new Error('這個瀏覽器不支援背景推播（iPhone 需 iOS 16.4 以上並加入主畫面）');
  if ((await requestPermission()) !== 'granted') throw new Error('請先允許通知');
  await ensurePushSubscription();
  const s = useSettings.getState();
  s.set('notify', { ...s.notify, enabled: true, push: true });
  await schedulePush();
}

export async function disablePush(): Promise<void> {
  const s = useSettings.getState();
  s.set('notify', { ...s.notify, push: false });
  try {
    if (Capacitor.isNativePlatform()) {
      cachedNativeToken = null;
      await PushNotifications.unregister().catch(() => undefined);
    } else {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub) {
        await api('/push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } }).catch(() => undefined);
        await sub.unsubscribe();
      }
    }
    // 排程以帳號為單位：還有開著的對外通道（Discord／Telegram／LINE）時要重排，不能整批清空
    if (await import('./outgoing').then((m) => m.hasActiveChannels())) await schedulePush();
    else await api('/push/schedule', { method: 'POST', body: { device_id: await deviceId(), items: [] } }).catch(() => undefined);
  } catch { /* 已取消 */ }
}

export async function sendTestPush(): Promise<string> {
  const r = await api<{ message: string }>('/push/test', { method: 'POST' });
  return r.message;
}

const at = (date: string, time: string) => new Date(`${date}T${time}:00`).getTime();

/** 算出接下來 days 天的提醒（純資料，方便測試） */
export async function upcomingPushItems(days = 14, now = Date.now()): Promise<PushItem[]> {
  const s = useSettings.getState();
  const cfg = s.notify;
  const priv = !!useSync.getState().e2ee?.enabled;
  const today = todayKey();
  const items: PushItem[] = [];
  const add = (it: PushItem) => { if (it.at > now && it.at <= now + days * 86400_000) items.push(it); };

  if (cfg.daily) {
    const loggedToday = await hasLoggedOn(today);
    for (let i = loggedToday ? 1 : 0; i < days; i++) {
      const d = addDays(today, i);
      add({ id: `daily:${d}`, at: at(d, cfg.dailyTime), title: '今天還沒記帳喔 ✍️', body: '花 10 秒記下今天的花費吧', url: '/add' });
    }
  }
  for (const acc of await db.accounts.where('type').equals('credit').toArray()) {
    if (acc.archived || acc.deletedAt || !acc.credit) continue;
    const st = await creditCardStatement(acc);
    if (!st) continue;
    const due = creditAvailability(acc.credit.limitMinor, acc.balanceMinor, st.unbilledMinor, 0).billedUnpaidMinor;
    if (due <= 0) continue;
    const d = addDays(st.cycle.dueDate, -cfg.cardDueDays);
    if (acc.credit.autoPayAccountId) {
      const payAcc = await db.accounts.get(acc.credit.autoPayAccountId);
      if (payAcc && !payAcc.deletedAt && !payAcc.archived && payAcc.currency === acc.currency && payAcc.balanceMinor < due) {
        const shortfall = due - payAcc.balanceMinor;
        add({
          id: `card-shortfall:${acc.id}:${st.cycle.dueDate}`,
          at: at(d < today ? today : d, '09:00'),
          title: priv ? '⚠️ 自動扣繳餘額不足' : `⚠️ ${acc.name} 自動扣繳餘額不足`,
          body: priv
            ? `扣繳日 ${st.cycle.dueDate}，請確認扣款帳戶餘額`
            : `${st.cycle.dueDate} 需扣 ${formatMoney(due, acc.currency)}，${payAcc.name}尚缺 ${formatMoney(shortfall, acc.currency)}`,
          url: `/accounts/${payAcc.id}`,
        });
      }
      continue;
    }
    add({
      id: `card:${acc.id}:${st.cycle.dueDate}`, at: at(d < today ? today : d, '09:00'), title: priv ? '💳 信用卡繳款提醒' : `💳 ${acc.name} 繳款提醒`,
      body: priv ? `繳款截止日 ${st.cycle.dueDate}` : `本期應繳 ${formatMoney(due, acc.currency)}，截止日 ${st.cycle.dueDate}`, url: `/accounts/${acc.id}`,
    });
  }
  // 單次排程：到那天那個時間由伺服器送出（App 沒開也會響）；金額在隱私模式下不放進通知
  // （當天早上開過 App 時規則已經結束、但還沒確認的那一筆仍在 pendingDates，所以兩邊都要看，不然會被取消排程）
  for (const r of await db.recurring_rules.toArray()) {
    if (r.rule.count !== 1) continue;
    for (const d of new Set([...(r.active ? [r.nextDue] : []), ...r.pendingDates])) {
      add({
        id: `once:${r.id}:${d}`, at: at(d, r.at ?? '09:00'), title: priv ? '⏰ 排程記帳時間到' : `⏰ 排程記帳：${r.name}`,
        body: (priv ? '' : `${formatMoney(r.template.amountMinor ?? 0, r.template.currency ?? s.baseCurrency)}，`) + (r.mode === 'auto' ? '開啟 Aster 就會自動記下' : '到收件匣按一下確認入帳'), url: r.mode === 'auto' ? '/ledger' : '/inbox',
      });
    }
  }
  for (const r of await db.recurring_rules.where('active').equals(1).toArray()) {
    if (r.kind !== 'subscription') continue;
    const d = addDays(r.nextDue, -r.remindDaysBefore);
    add({
      id: `sub:${r.id}:${r.nextDue}`, at: at(d, '09:00'), title: priv ? '📅 訂閱即將續約' : `📅 ${r.name} 即將續約`,
      body: priv ? `${r.nextDue} 將扣款` : `${r.nextDue} 將扣款 ${formatMoney(r.template.amountMinor ?? 0, r.template.currency ?? s.baseCurrency)}`, url: '/plan?tab=recurring',
    });
  }
  // 一般週期帳目（排除單次排程）：展開未來 days 天內到期日，App 關閉時也會由伺服器送出
  for (const r of await db.recurring_rules.where('active').equals(1).toArray()) {
    if (r.rule.count === 1) continue;
    const dueDates = occurrences(r.rule, r.startDate, r.nextDue, addDays(today, days), 20);
    const amt = formatMoney(r.template.amountMinor ?? 0, r.template.currency ?? s.baseCurrency);
    for (const d of dueDates) {
      add({
        id: `recurring:${r.id}:${d}`,
        at: at(d, r.at ?? '09:00'),
        title: r.mode === 'auto'
          ? (priv ? '🔄 週期自動記帳到期' : `🔄 週期自動記帳：${r.name}`)
          : (priv ? '🔁 週期帳目待確認' : `🔁 ${r.name} 待確認`),
        body: (priv ? '' : `${amt}，`) + (r.mode === 'auto' ? '開啟 Aster 同步入帳' : '到週期與分期按一下確認入帳'),
        url: r.mode === 'auto' ? '/ledger' : '/plan?tab=recurring',
      });
    }
  }
  // 進行中分期付款：排定未來 days 天內尚未入帳的各期扣款通知
  const horizon = addDays(today, days);
  for (const inst of await db.installments.where('status').equals('active').toArray()) {
    for (const item of inst.schedule) {
      if (item.transactionId || item.date < today || item.date > horizon) continue;
      const totalMinor = item.principalMinor + item.interestMinor + item.feeMinor;
      const amt = formatMoney(totalMinor, inst.currency);
      add({
        id: `installment:${inst.id}:${item.no}`,
        at: at(item.date, '09:00'),
        title: priv ? '💳 分期自動記帳到期' : `💳 分期扣款：${inst.name}（第 ${item.no}/${inst.periods} 期）`,
        body: (priv ? '' : `${amt}，`) + '開啟 Aster 同步入帳',
        url: '/plan?tab=recurring',
      });
    }
  }
  // 週報／月報：伺服器只負責送出，內容不含金額（推播排好時那一週還沒結束）；點開後在 App 內看完整摘要
  if (cfg.weekly || cfg.monthly) {
    const { periodStartsWithin } = await import('./summary');
    if (cfg.weekly) {
      for (const d of periodStartsWithin('week', today, days)) {
        add({ id: `weekly:${d}`, at: at(d, '09:00'), title: '📊 上週摘要出爐', body: '花了多少、和前一週比、哪一類變多了？點開看看', url: '/reports/summary?unit=week' });
      }
    }
    if (cfg.monthly) {
      for (const d of periodStartsWithin('month', today, days)) {
        add({ id: `monthly:${d}`, at: at(d, '09:00'), title: '📅 上個月的月報出爐', body: '收支、儲蓄率、分類變化一次看', url: '/reports/summary?unit=month' });
      }
    }
  }
  {
    const { computeBudgets } = await import('@/db/repo/plan');
    const views = await computeBudgets(today).catch(() => []);
    for (const v of views) {
      const overNow = v.status.pct >= 100;
      const warnNow = v.status.pct >= 80;
      const projOver = v.projection.projected > v.status.limit && v.status.limit > 0;
      if (!warnNow && !projOver) continue;
      const lvl = overNow ? 'over' : warnNow ? 'warn' : 'proj';
      add({
        id: `budget-pace:${v.budget.id}:${v.period.start}:${lvl}`,
        at: now + 60_000,
        title: priv ? '📊 預算進度提醒' : overNow ? `⚠️ 「${v.budget.name}」已超支` : warnNow ? `「${v.budget.name}」已用 ${Math.round(v.status.pct)}%` : `📉 「${v.budget.name}」預估月底超支`,
        body: priv ? '打開 Aster 查看本月預算進度' : `已用 ${formatMoney(v.status.spent, v.budget.currency)}／預估 ${formatMoney(v.projection.projected, v.budget.currency)}`,
        url: '/plan?tab=budget',
      });
    }
  }
  {
    const threshold = cfg.debtRemindDays ?? 30;
    const [allDebts, allPeople] = await Promise.all([
      db.debts.toArray().catch(() => []),
      db.people.toArray().catch(() => []),
    ]);
    const pmap = new Map(allPeople.map((p) => [p.id, p.name]));
    for (const d of allDebts) {
      if (d.deletedAt || d.settled || d.direction !== 'they_owe_me') continue;
      const dueDay = addDays(d.date, threshold);
      const fireAt = dueDay <= today ? now + 60_000 : at(dueDay, '10:00');
      const ageDays = Math.max(threshold, Math.round((fireAt - new Date(d.date).getTime()) / 86_400_000));
      const who = pmap.get(d.personId) ?? '朋友';
      add({
        id: `debt-remind:${d.id}:${threshold}`,
        at: fireAt,
        title: priv ? '🤝 應收帳款催收提醒' : `🤝 ${who} 那筆已經放了 ${ageDays} 天`,
        body: priv ? '有一筆應收帳款已超過設定天數，點開查看' : `${formatMoney(d.amountMinor, d.currency)}（${d.note || '分帳／借出'}），要不要問一下？`,
        url: '/plan?tab=debts',
      });
    }
  }
  {
    const BACKUP_REMIND_DAYS = 14;
    const last = (await db.meta.get('lastBackupAt'))?.value as number | undefined;
    const due = last ? last + BACKUP_REMIND_DAYS * 86400_000 : now + 60_000;
    const d = new Date(Math.max(due, now + 60_000));
    const dayKey = toDateKey(d);
    const weekKey = weekRange(dayKey, s.weekStart).start;
    add({ id: `backup:${weekKey}`, at: Math.max(at(dayKey, '20:00'), now + 60_000), title: '💾 該備份囉', body: last ? `距離上次備份已 ${BACKUP_REMIND_DAYS} 天` : '你還沒有備份過資料', url: '/settings/backup' });
  }
  return items.sort((a, b) => a.at - b.at).slice(0, 200);
}

/** 把接下來 14 天的提醒交給伺服器排程（開啟 App、變更提醒設定時呼叫） */
export async function schedulePush(): Promise<number> {
  const s = useSettings.getState();
  // 網頁推播或對外通道（Discord／Telegram／LINE）任一個開著就要排程：到點由伺服器同時送出
  const external = await import('./outgoing').then((m) => m.hasActiveChannels());
  if (!AUTH_ENABLED || (!s.notify.push && !external)) return 0;
  if (s.notify.push) await ensurePushSubscription().catch(() => undefined); // 訂閱遺失時自動補上；補不上也照樣排程
  const items = await upcomingPushItems();
  await api('/push/schedule', { method: 'POST', body: { device_id: await deviceId(), items } });
  return items.length;
}

const watched = new WeakSet<object>();

/**
 * 帳目、轉帳、心願、週期帳目有任何變動（含從別台裝置同步下來的）就在 3 秒後重新排程。
 * 排程是「開啟 App 時」算好交給伺服器的：沒有這一步，使用者排程後才記帳，伺服器還是會在設定時間送出
 * 「今天還沒記帳」；刪掉今天唯一的帳目也不會補排。連續變動合併成一次。
 */
export function installPushRefresh(): void {
  if (watched.has(db)) return;
  watched.add(db);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const kick = () => { clearTimeout(timer); timer = setTimeout(() => { void schedulePush().catch(() => undefined); }, 3000); };
  for (const t of [db.transactions, db.transfers, db.recurring_rules, db.installments, db.budgets, db.debts]) {
    t.hook('creating', () => { kick(); });
    t.hook('updating', () => { kick(); });
    t.hook('deleting', () => { kick(); });
  }
  // 提醒設定（開關、每日提醒時間、週報月報…）一改就重排：不然關掉每日提醒或改了時間，伺服器上舊的排程照樣到點送出。
  // 設定表每個鍵一列；只在會影響排程內容的鍵變動時才重排，避免每次改個外觀偏好都打伺服器
  const relevant = new Set(['notify', 'weekStart', 'baseCurrency', 'monthStartDay']);
  db.settings.hook('creating', (key) => { if (relevant.has(String(key))) kick(); });
  db.settings.hook('updating', (_mods, key) => { if (relevant.has(String(key))) kick(); });
  db.settings.hook('deleting', (key) => { if (relevant.has(String(key))) kick(); });
}
