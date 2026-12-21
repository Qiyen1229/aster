/**
 * 統一發票自動對獎：
 * - 一般獎號：財政部 RSS（經報價代理），快取在本機 12 小時，離線時沿用快取
 * - 雲端發票專屬獎：由自架伺服器背景建立 100 萬／2,000／800／500 元索引，僅比對未印出紙本之載具發票
 * - 同一張發票同時對中一般獎與雲端專屬獎時取金額最高者
 * - 「記入中獎收入」＝新增一筆收入（分類「中獎」，帶同一個發票號碼）；有這筆收入就視為已記入，跨裝置同步不會重複
 * - 開啟 App 時背景檢查：領獎期間內零稅差小獎自動入帳（可關閉）並事後通知；有稅差或大額獎項則通知預估實領金額供確認
 */
import { db } from '@/db/schema';
import { addTransaction } from '@/db/repo/ledger';
import type { CarrierInvoiceRow, Transaction } from '@/db/types';
import { todayKey } from '@/domain/period';
import {
  calculatePrizeTax, drawSchedule, matchInvoice, parsePrizeRss, periodRange, pickHigherPrize,
  type PrizeDraw, type PrizeHit, type PrizeLevel,
} from '@/domain/invoice-prize';
import { AUTH_ENABLED } from '@/stores/auth';
import { api } from './api';
import { isVoided, normInvoiceNo } from './einvoice';
import { notify } from './notifications';
import { getText } from './quotes/http';
import { useSettings } from '@/stores/settings';

const FEED = 'https://invoice.etax.nat.gov.tw/invoice.xml';
const FRESH_MS = 12 * 3600_000;

interface DrawCache { at: number; draws: PrizeDraw[] }

/** 取得近幾期的中獎號碼；force=true 強制重抓。失敗時沿用快取，連快取都沒有才丟錯 */
export async function loadDraws(opts: { force?: boolean } = {}): Promise<PrizeDraw[]> {
  const cached = (await db.meta.get('invoiceDraws'))?.value as DrawCache | undefined;
  if (cached && !opts.force && Date.now() - cached.at < FRESH_MS) return withExtras(cached.draws);
  try {
    const draws = parsePrizeRss(await getText(FEED, { retries: 1 }));
    if (!draws.length) throw new Error('讀不到中獎號碼（格式可能變了）');
    await db.meta.put({ key: 'invoiceDraws', value: { at: Date.now(), draws } });
    return withExtras(draws);
  } catch (e) {
    if (cached) return withExtras(cached.draws);
    throw e;
  }
}

/** 使用者自己補的增開六獎（財政部有時另行公布）：{ '2026-07': ['123'] } */
async function extras(): Promise<Record<string, string[]>> {
  return ((await db.meta.get('invoiceExtraSixth'))?.value as Record<string, string[]> | undefined) ?? {};
}
export async function setExtraSixth(period: string, list: string[]) {
  const all = await extras();
  await db.meta.put({ key: 'invoiceExtraSixth', value: { ...all, [period]: list } });
}
async function withExtras(draws: PrizeDraw[]): Promise<PrizeDraw[]> {
  const all = await extras();
  return draws.map((d) => ({ ...d, extraSixth: [...new Set([...d.extraSixth, ...(all[d.period] ?? [])])] }));
}

export type CloudPrizeState = 'ready' | 'building' | 'unavailable' | 'none';

export interface PrizeEntry {
  number: string;
  date: string;
  merchant?: string;
  tx?: Transaction;
  carrierInvoice?: CarrierInvoiceRow;
  /** 存在於載具倉儲，才符合雲端發票專屬獎資格 */
  isCloudEligible?: boolean;
  hit: PrizeHit | null;
  /** 已經記過這張發票的中獎收入 */
  claimed: boolean;
}
export interface PeriodResult {
  draw: PrizeDraw;
  checked: number;
  entries: PrizeEntry[];
  /** 中獎的（依獎金大到小） */
  winners: PrizeEntry[];
  totalMinor: number;
  unclaimedMinor: number;
  schedule: ReturnType<typeof drawSchedule>;
  /** 領獎期間：before 還沒開始、open 進行中、over 已過期 */
  claimState: 'before' | 'open' | 'over';
  cloudState: CloudPrizeState;
  cloudMessage?: string;
}

interface CloudCheckResp {
  period: string;
  ready: boolean;
  building: boolean;
  hits: Record<string, { level: string; name: string; amount: number }>;
  message?: string;
}

async function fetchCloudHits(period: string, carrierNos: string[]): Promise<{
  state: CloudPrizeState;
  hits: Map<string, PrizeHit>;
  message?: string;
}> {
  if (!carrierNos.length) return { state: 'none', hits: new Map() };
  if (!AUTH_ENABLED) return { state: 'unavailable', hits: new Map(), message: '需要登入自架伺服器才能比對雲端專屬獎' };
  try {
    const resp = await api<CloudCheckResp>('/einvoice/cloud-prize/check', {
      method: 'POST',
      body: { period, numbers: carrierNos.slice(0, 500) },
      timeoutMs: 15_000,
    });
    if (!resp.ready) {
      return {
        state: resp.building ? 'building' : 'unavailable',
        hits: new Map(),
        message: resp.message,
      };
    }
    const map = new Map<string, PrizeHit>();
    for (const [no, h] of Object.entries(resp.hits ?? {})) {
      map.set(normInvoiceNo(no), {
        level: h.level as PrizeLevel,
        name: h.name,
        amount: h.amount,
        against: normInvoiceNo(no),
      });
    }
    return { state: 'ready', hits: map };
  } catch {
    return { state: 'unavailable', hits: new Map(), message: '暫時無法連線至雲端專屬獎索引' };
  }
}

/** 用某一期的中獎號碼，合併比對該期帳本支出與載具倉儲發票（載具發票另比對雲端發票專屬獎） */
export async function checkPeriod(draw: PrizeDraw): Promise<PeriodResult> {
  const { start, end } = periodRange(draw.period);
  const [txRows, carrierRows] = await Promise.all([
    db.transactions.where('date').between(start, end, true, true).toArray(),
    db.carrier_invoices.where('period').equals(draw.period).toArray(),
  ]);
  const rows = txRows.filter((t) => !t.deletedAt && !!t.invoiceNo);
  const activeCarrier = carrierRows.filter((c) => !isVoided(c) && c.amount > 0);
  const carrierNoSet = new Set(activeCarrier.map((c) => normInvoiceNo(c.number)).filter(Boolean));
  const carrierNos = [...carrierNoSet];

  const allNos = [
    ...new Set([
      ...rows.filter((t) => t.type === 'expense').map((t) => normInvoiceNo(t.invoiceNo!)),
      ...carrierNos,
    ]),
  ];
  const [claimedRows, cloud] = await Promise.all([
    allNos.length ? db.transactions.where('invoiceNo').anyOf(allNos).toArray() : Promise.resolve([]),
    fetchCloudHits(draw.period, carrierNos),
  ]);
  // 中獎收入記在「領獎當天」，不在該期的日期範圍內，所以用發票號碼另外查
  const claimedNos = new Set(
    claimedRows
      .filter((t) => !t.deletedAt && t.type === 'income')
      .map((t) => normInvoiceNo(t.invoiceNo!)),
  );

  const seen = new Set<string>();
  const entries: PrizeEntry[] = [];
  for (const tx of rows) {
    const no = normInvoiceNo(tx.invoiceNo!);
    if (tx.type !== 'expense' || !no || seen.has(no)) continue;
    seen.add(no);
    const isCloudEligible = carrierNoSet.has(no);
    const generalHit = matchInvoice(no, draw);
    const cloudHit = isCloudEligible ? (cloud.hits.get(no) ?? null) : null;
    entries.push({
      number: no,
      date: tx.date,
      merchant: tx.merchant || tx.note || undefined,
      tx,
      isCloudEligible,
      hit: pickHigherPrize(generalHit, cloudHit),
      claimed: claimedNos.has(no),
    });
  }
  for (const c of activeCarrier) {
    const no = normInvoiceNo(c.number);
    if (!no || seen.has(no)) continue;
    seen.add(no);
    const generalHit = matchInvoice(no, draw);
    const cloudHit = cloud.hits.get(no) ?? null;
    entries.push({
      number: no,
      date: c.date,
      merchant: c.sellerName || undefined,
      carrierInvoice: c,
      isCloudEligible: true,
      hit: pickHigherPrize(generalHit, cloudHit),
      claimed: claimedNos.has(no),
    });
  }
  const winners = entries.filter((e) => e.hit).sort((a, b) => b.hit!.amount - a.hit!.amount);
  const sum = (list: PrizeEntry[]) => list.reduce((s, e) => s + e.hit!.amount, 0) * 100;
  const schedule = drawSchedule(draw.period);
  const today = todayKey();
  return {
    draw, checked: entries.length, entries, winners,
    totalMinor: sum(winners), unclaimedMinor: sum(winners.filter((w) => !w.claimed)), schedule,
    claimState: today < schedule.claimFrom ? 'before' : today > schedule.claimTo ? 'over' : 'open',
    cloudState: cloud.state,
    cloudMessage: cloud.message,
  };
}

async function prizeCategoryId(): Promise<string> {
  const cats = await db.categories.toArray();
  const inc = cats.filter((c) => c.kind === 'income' && !c.archived && !c.system);
  return (inc.find((c) => c.id === 'inc-lottery') ?? inc.find((c) => c.name.includes('中獎')) ?? inc.find((c) => c.id === 'inc-other_inc') ?? inc[0])?.id ?? '';
}

export interface ClaimPrizeOptions {
  accountId?: string;
  autoDeposit?: boolean;
}

/** 把一張中獎發票記成「中獎」收入（依自動匯款設定試算 0.4% 印花稅與 20% 所得稅） */
export async function claimPrize(entry: PrizeEntry, opts: ClaimPrizeOptions = {}): Promise<Transaction> {
  if (!entry.hit) throw new Error('這張發票沒有中獎');
  const hit = entry.hit;
  if (entry.claimed) throw new Error('這張發票已經記過中獎收入');
  const ei = useSettings.getState().einvoice;
  const autoDeposit = opts.autoDeposit ?? Boolean(ei.prizeAutoDeposit);
  const tax = calculatePrizeTax(hit.amount, autoDeposit);
  const accId = opts.accountId || ei.prizeAccountId || ei.defaultAccountId || entry.tx?.accountId || '';
  const allAccounts = await db.accounts.toArray();
  const activeAccounts = allAccounts.filter((a) => !a.archived && !a.deletedAt);
  const acc = (accId ? activeAccounts.find((a) => a.id === accId) : undefined)
    ?? (entry.tx?.accountId ? activeAccounts.find((a) => a.id === entry.tx!.accountId) : undefined)
    ?? activeAccounts.find((a) => !a.isLiability && a.type !== 'loan' && a.type !== 'brokerage')
    ?? activeAccounts[0];
  if (!acc) throw new Error('找不到可以入帳的帳戶，請先設定獎金入帳帳戶');
  const categoryId = await prizeCategoryId();
  if (!categoryId) throw new Error('找不到收入分類');

  const totalTax = tax.incomeTax + tax.stampDuty;
  const noteParts = [`統一發票中獎（${hit.name}）${entry.number}`];
  if (totalTax > 0) {
    const details = [
      tax.incomeTax > 0 ? `所得稅 $${tax.incomeTax.toLocaleString()}` : '',
      tax.stampDuty > 0 ? `印花稅 $${tax.stampDuty.toLocaleString()}` : '',
    ].filter(Boolean).join('、');
    noteParts.push(`（實領 $${tax.net.toLocaleString()}，扣除${details}）`);
  }

  const txId = `prize-${entry.number}`;
  return db.transaction('rw', [db.transactions, db.accounts, db.attachments, db.settings, db.exchange_rates], async () => {
    const byId = await db.transactions.get(txId);
    if (byId && !byId.deletedAt) {
      entry.claimed = true;
      throw new Error('這張發票已經記過中獎收入');
    }
    const existing = await db.transactions.where('invoiceNo').equals(entry.number).toArray();
    if (existing.some((t) => !t.deletedAt && t.type === 'income')) {
      entry.claimed = true;
      throw new Error('這張發票已經記過中獎收入');
    }
    // 使用確定性主鍵 prize-<發票號碼>，兩台裝置同時領獎時同步會自然收斂為同一筆，避免重複入帳
    const tx = await addTransaction({
      id: txId, type: 'income', accountId: acc.id, categoryId, amountMinor: tax.net * 100, currency: 'TWD',
      date: todayKey(), ts: Date.now(), invoiceNo: entry.number,
      note: noteParts.join(''),
    });
    entry.claimed = true;
    return tx;
  });
}

/** 手動輸入發票號碼對獎（紙本發票沒記帳時）：只回傳結果，不寫入 */
export function checkNumber(number: string, draw: PrizeDraw): PrizeHit | null {
  return matchInvoice(number, draw);
}

/** 開啟 App 時：領獎期間內零稅差小獎自動入帳（預設開啟）並通知；其餘中獎發票發提醒供確認 */
export async function checkPrizesOnStartup(): Promise<number> {
  const draws = await loadDraws();
  const ei = useSettings.getState().einvoice;
  const autoClaim = ei.autoClaimPrize !== false;
  const autoDeposit = Boolean(ei.prizeAutoDeposit);
  let winners = 0;
  for (const draw of draws.slice(0, 3)) {
    const r = await checkPeriod(draw);
    if (r.claimState !== 'open' || !r.unclaimedMinor) continue;
    const unclaimed = r.winners.filter((w) => !w.claimed);
    winners += unclaimed.length;

    const autoBooked: PrizeEntry[] = [];
    const needConfirm: PrizeEntry[] = [];
    for (const w of unclaimed) {
      const tax = calculatePrizeTax(w.hit!.amount, autoDeposit);
      if (autoClaim && tax.canAutoClaim) {
        try {
          await claimPrize(w, { autoDeposit });
          autoBooked.push(w);
        } catch {
          needConfirm.push(w);
        }
      } else {
        needConfirm.push(w);
      }
    }

    if (autoBooked.length > 0) {
      const sum = autoBooked.reduce((s, w) => s + w.hit!.amount, 0);
      await notify(
        '🎉 統一發票獎金已自動入帳',
        `${draw.label}有 ${autoBooked.length} 張小獎（共 $${sum.toLocaleString()}）已自動記入中獎收入，點此查看明細。`,
        '/settings/invoice/prize',
        'invoice',
        `invoice-prize-auto:${draw.period}:${autoBooked.map((w) => w.number).sort().join(',')}`,
      );
    }
    if (needConfirm.length > 0) {
      const netSum = needConfirm.reduce((s, w) => s + calculatePrizeTax(w.hit!.amount, autoDeposit).net, 0);
      await notify(
        '🎉 統一發票中獎了！',
        `${draw.label}有 ${needConfirm.length} 張發票待確認入帳（預估實領 $${netSum.toLocaleString()}）；領獎到 ${r.schedule.claimTo}`,
        '/settings/invoice/prize',
        'invoice',
        `invoice-prize:${draw.period}`,
      );
    }
  }
  return winners;
}
