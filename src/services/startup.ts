/**
 * 開啟 App 時的補算任務（不阻塞首屏；網路類與本機類並行，較重的偵測排在瀏覽器閒置時一個接一個做）：
 *  ① 週期帳目到期展開 ② 分期期數入帳 ③ 匯率（>12h）④ 股價更新
 *  ⑤ 每日快照補齊 ⑥ 本地提醒（帳單、預算、訂閱、備份、週報／月報）⑦ 電子發票載具 ⑧ 收件匣
 */
import { db } from '@/db/schema';
import { processInstallments, processRecurring } from '@/db/repo/plan';
import { refreshRatesIfStale } from './fx';
import { describeQuoteErrors, refreshQuotes } from './quotes/registry';
import { takeSnapshot } from './snapshots';
import { addTwHolidays, marketState, parseTwseHolidays } from '@/domain/invest/market-hours';
import { todayKey } from '@/domain/period';
import { getJson } from './quotes/http';
import { useSettings } from '@/stores/settings';
import { notifyUser } from './notify';
import { runReminderChecks } from './notifications';

/** 需要更新報價的標的：有持股紀錄者 */
export async function trackedStocks() {
  const trades = await db.stock_trades.toArray();
  const ids = new Set(trades.filter((t) => !t.deletedAt).map((t) => t.stockId));
  return (await db.stocks.bulkGet([...ids])).filter((s): s is NonNullable<typeof s> => !!s);
}

export async function updateAllQuotes(opts: { silent?: boolean } = {}) {
  const stocks = await trackedStocks();
  if (!stocks.length) return null;
  const r = await refreshQuotes(stocks);
  await takeSnapshot().catch(() => undefined);
  if (!opts.silent && r.failed.length) {
    notifyUser({ text: `${r.failed.length} 檔報價更新失敗，顯示最後一次價格（${describeQuoteErrors(r.errors)}）`, duration: 7000 });
  }
  return r;
}

const HOLIDAY_URL = 'https://openapi.twse.com.tw/v1/holidaySchedule/holidaySchedule';

/** 台股休市日：快取在 meta（7 天），過期才向證交所更新；失敗時沿用快取與內建清單 */
export async function loadTwHolidays(): Promise<void> {
  const cached = (await db.meta.get('twHolidays'))?.value as { at: number; dates: string[] } | undefined;
  if (cached?.dates) addTwHolidays(cached.dates);
  if (cached && Date.now() - cached.at < 7 * 86400_000) return;
  const rows = await getJson<{ Name?: string; Date?: string; Description?: string }[]>(HOLIDAY_URL, { retries: 1 });
  const dates = parseTwseHolidays(rows);
  if (!dates.length) return;
  addTwHolidays(dates);
  await db.meta.put({ key: 'twHolidays', value: { at: Date.now(), dates: [...new Set([...(cached?.dates ?? []), ...dates])] } });
}

/** 讓出主執行緒一段時間，避免大量啟動任務同時擠在 iOS WebView 造成卡頓或記憶體尖峰 */
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

let started = false;
export async function runStartupTasks(opts: { prioritizeInbox?: boolean } = {}) {
  if (started) return;
  started = true;
  const step = async (name: string, fn: () => Promise<unknown>) => {
    try { await fn(); } catch (e) { console.warn(`[startup] ${name}`, e); }
  };
  const base = useSettings.getState().baseCurrency;
  let created = 0, pending = 0;
  // 若使用者是從推播／連結直接開進收件匣，先抓收件匣與預計扣款，再執行週期／分期補帳
  if (opts.prioritizeInbox) {
    await Promise.all([
      step('inbox', () => import('./inbox').then((m) => m.refreshInbox())),
      step('forecast', () => import('./forecast').then((m) => m.refreshForecastCount())),
    ]);
  }
  // Stage 1：體感最優先（週期／分期補帳、輕量監聽、收件匣與預計扣款）
  await step('recurring', async () => { const r = await processRecurring(); created += r.created; pending += r.pending; });
  await step('installments', async () => { created += await processInstallments(); });
  if (created || pending) {
    notifyUser({ text: [created ? `已自動入帳 ${created} 筆週期／分期帳目` : '', pending ? `${pending} 筆待確認` : ''].filter(Boolean).join('，') });
  }
  void step('newTxWatcher', () => import('./insights').then((m) => m.installNewTxWatcher()));
  void step('pushRefresh', () => import('./push').then((m) => m.installPushRefresh()));
  if (!opts.prioritizeInbox) {
    await Promise.all([
      step('forecast', () => import('./forecast').then((m) => m.refreshForecastCount())),
      step('inbox', () => import('./inbox').then((m) => m.refreshInbox())),
    ]);
  }

  // Stage 2：先更新對外通道快取，再平行執行本機提醒、即時推播排程與市場網路更新（不再等匯率／假日／股價完成才排程）
  await pause(1200);
  const outgoingAndPush = (async () => {
    await step('outgoing', () => import('./outgoing').then((m) => m.refreshOutgoingActive()));
    await Promise.all([
      step('reminders', () => runReminderChecks()),
      (async () => {
        if (useSettings.getState().notify.push || (await import('./outgoing').then((m) => m.hasActiveChannels()))) {
          await step('push', () => import('./push').then((m) => m.schedulePush()));
        }
      })(),
    ]);
  })();
  const network = (async () => {
    await Promise.all([step('fx', () => refreshRatesIfStale(base)), step('holidays', () => loadTwHolidays())]);
    await step('quotes', () => updateAllQuotes({ silent: true }));
    await step('snapshot', () => takeSnapshot());
  })();
  await Promise.all([network, outgoingAndPush]);

  // Stage 4：較重的本機掃描（發票對獎 → 異常偵測）依序執行並讓出主執行緒，避免與網路任務撞車
  await pause(1500);
  await step('invoicePrize', () => import('./invoicePrize').then((m) => m.checkPrizesOnStartup()));
  await pause(120);
  await step('insights', () => import('./insights').then((m) => m.runInsights({ notifyNew: true })));
  await pause(120);
  await step('aiBackfill', () => import('./aiBackfill').then((m) => m.runAiBackfill()));
  await pause(120);
  await step('health', async () => {
    const last = (await db.meta.get('lastHealthCheckAt'))?.value as number | undefined;
    if (last && Date.now() - last < 86_400_000) return;
    const { runBackgroundHealthMaintenance } = await import('./health');
    const { remaining } = await runBackgroundHealthMaintenance();
    await db.meta.put({ key: 'lastHealthCheckAt', value: Date.now() });
    if (remaining.length > 0) {
      const { notify } = await import('./notifications');
      const alert = buildHealthAlert(remaining);
      await notify(alert.title, alert.body, '/settings/health', 'insight', `health:${todayKey()}`, {
        outgoing: alert.outgoing,
      });
    }
  });
}

/** 將未自動修復的資料異常轉成可讀通知與 LINE 等對外卡片欄位 */
export function buildHealthAlert(remaining: Array<{ title: string; detail: string; count: number }>): {
  title: string;
  body: string;
  outgoing: { event: 'anomaly'; level: 'warn'; subtitle: string; fields: [string, string][] };
} {
  const first = remaining[0];
  const body = remaining.length === 1
    ? `${first.title}（${first.count} 筆）：${first.detail}`
    : `包含「${remaining.slice(0, 2).map((i) => i.title).join('」、「')}」${remaining.length > 2 ? '等' : ''}，請點開確認修復。`;
  return {
    title: '🩺 發現資料異常',
    body,
    outgoing: {
      event: 'anomaly',
      level: 'warn',
      subtitle: `共 ${remaining.length} 項建議修復`,
      fields: remaining.slice(0, 5).map((i) => [i.title, `${i.count} 筆`]),
    },
  };
}

let scheduledLock: Promise<void> | null = null;

/** 前景定時／切回前景補算：檢查到期的週期／分期規則並入帳，避免與啟動或多次觸發並發 */
export function runScheduledAutoBook(): Promise<void> {
  if (scheduledLock) return scheduledLock;
  const exec = async () => {
    const today = todayKey();
    const nowHm = new Date().toTimeString().slice(0, 5);
    const [dueRec, activeInst] = await Promise.all([
      db.recurring_rules.where('nextDue').belowOrEqual(today).toArray(),
      db.installments.where('status').equals('active').toArray(),
    ]);
    const hasDueRec = dueRec.some((r) => r.active && !(r.rule.count === 1 && r.at && r.nextDue >= today && nowHm < r.at));
    const hasDueInst = activeInst.some((inst) => inst.schedule.some((s) => !s.transactionId && s.date <= today));
    if (!hasDueRec && !hasDueInst) {
      await runReminderChecks().catch(() => undefined);
      return;
    }
    const rec = await processRecurring(today).catch(() => ({ created: 0, pending: 0 }));
    const instCreated = await processInstallments(today).catch(() => 0);
    await runReminderChecks().catch(() => undefined);
    const created = rec.created + instCreated;
    if (created || rec.pending) {
      notifyUser({ text: [created ? `已自動入帳 ${created} 筆週期／分期帳目` : '', rec.pending ? `${rec.pending} 筆待確認` : ''].filter(Boolean).join('，') });
    }
  };
  const run: Promise<void> = (async () => {
    if (typeof navigator !== 'undefined' && navigator.locks?.request) {
      await navigator.locks.request('aster-scheduled-autobook', { ifAvailable: true }, async (lock) => {
        if (lock) await exec();
      });
    } else {
      await exec();
    }
  })();
  const p = run.finally(() => { scheduledLock = null; });
  scheduledLock = p;
  return p;
}

/**
 * 背景循環（App 在前景時）：每 60 秒檢查到期排程／分期（離線也執行）；盤中每 N 秒刷新報價；
 * 回到前景時處理收件匣（30 秒節流）與補跑週期帳目、提醒檢查（10 分鐘節流）。
 * 回傳清除函式。
 */
export function startAutoRefresh(): () => void {
  let lastQuote = Date.now();
  let lastScheduled = Date.now();
  let lastChecks = Date.now();
  let lastInbox = Date.now();
  const tick = async () => {
    if (document.visibilityState !== 'visible') return;
    if (Date.now() - lastScheduled >= 60_000) {
      lastScheduled = Date.now();
      await runScheduledAutoBook().catch(() => undefined);
    }
    if (!navigator.onLine) return;
    if (Date.now() - lastQuote >= 60_000) {
      lastQuote = Date.now();
      const stocks = await trackedStocks();
      if (stocks.some((s) => marketState(s.market) === 'open')) await updateAllQuotes({ silent: true }).catch(() => undefined);
    }
  };
  let lastSync = Date.now();
  const onVis = async () => {
    if (document.visibilityState !== 'visible') return;
    if (navigator.onLine && Date.now() - lastSync >= 60_000) {
      lastSync = Date.now();
      void import('./refresh').then((m) => m.refreshAsterData(useSettings.getState().baseCurrency)).catch(() => undefined);
    }
    // 收件匣每次回到前景都處理（5 秒節流），不等 10 分鐘的補算：刷卡通知送進來要盡快看到
    if (Date.now() - lastInbox >= 5_000) {
      lastInbox = Date.now();
      void import('./inbox').then((m) => m.refreshInbox()).catch(() => undefined);
    }
    if (Date.now() - lastChecks < 10 * 60 * 1000) return;
    lastChecks = Date.now();
    lastScheduled = Date.now();
    await runScheduledAutoBook().catch(() => undefined);
    await takeSnapshot().catch(() => undefined);
    void import('./push').then((m) => m.schedulePush()).catch(() => undefined); // 滾動更新接下來 14 天的排程
    await import('./insights').then((m) => m.runInsights({ notifyNew: true })).catch(() => undefined);
    await import('./forecast').then((m) => m.refreshForecastCount()).catch(() => undefined);
  };
  const id = setInterval(() => void tick(), 5000);
  document.addEventListener('visibilitychange', onVis);
  if (typeof window !== 'undefined') window.addEventListener('online', onVis);
  return () => {
    clearInterval(id);
    document.removeEventListener('visibilitychange', onVis);
    if (typeof window !== 'undefined') window.removeEventListener('online', onVis);
  };
}
