/**
 * 自動記帳來源去重：Apple Pay、銀行簡訊、電子發票、手動記帳常常是同一次消費。
 * - 日期容差：±3 天（涵蓋週末延遲入帳），gap <= 1 才可能判為 strong
 * - 金額容差：同金額為主；若店名相近，允許 ≤ 2% 海外刷卡手續費／微幅匯差（判為 weak 提醒）
 * - 店名比對：內建中英雙語別名 + 使用者學習的 merchant_aliases + Bigram Dice 模糊相似度
 * - 同日多杯保護：時間間隔 > 30 分鐘或具有同日多筆消費習慣者，不判為 strong 封鎖
 */
import { fromDateKey } from './period';
import { normalizeMerchantAlias } from './merchantAlias';

export interface DupCandidate {
  id: string;
  date: string;
  amountMinor: number;
  currency: string;
  accountId?: string;
  /** 商家、備註（比對店名用） */
  text: string;
  source?: string;
  eventAt?: number;
  sourceEventId?: string;
}

export interface DupProbe {
  date: string;
  amountMinor: number;
  currency: string;
  accountId?: string;
  text: string;
  source?: string;
  eventAt?: number;
  sourceEventId?: string;
}

export interface FindDupOptions {
  /** 使用者已學習的商家別名（raw/alias -> canonical） */
  aliases?: Record<string, string>;
  /** 具備「同日多筆消費習慣」的標準化商家集合（命中時不判為 strong 封鎖） */
  habitShops?: Set<string>;
  /** 最大日期容差（天）；預設 1，收件匣比對傳入 3 以涵蓋週末延遲入帳 */
  maxDayGap?: number;
  /** 是否允許 ≤ 2% 海外手續費／微幅匯差容差；收件匣比對傳入 true */
  allowOverseasFee?: boolean;
}

const RETRY_WINDOW_MS = 120_000;
const DISTINCT_TX_GAP_MS = 30 * 60_000;
const OVERSEAS_FEE_MAX_RATIO = 0.02;

export interface DupHit { id: string; level: 'strong' | 'weak' }

export function dayGap(a: string, b: string): number {
  return Math.abs(Math.round((fromDateKey(a).getTime() - fromDateKey(b).getTime()) / 86_400_000));
}

const NOISE = /[\s\d.,，。:：;；()（）[\]「」\-_/\\#*＊·・]|nt\$|twd|台幣|新台幣|元|刷卡|消費|交易|付款|支付|行動支付|apple\s*pay/gi;

const CHAIN_ALIASES: [RegExp, string][] = [
  [/familymart/gi, '全家'],
  [/7[\s-]*eleven|7[\s-]*11|統一超商/gi, '統一超商'],
  [/starbucks/gi, '星巴克'],
  [/mcdonald'?s?/gi, '麥當勞'],
  [/pxmart|全聯福利中心|全聯pxpay/gi, '全聯'],
  [/carrefour/gi, '家樂福'],
  [/costco/gi, '好市多'],
  [/uniqlo/gi, '優衣庫'],
  [/ikea/gi, '宜家'],
  [/hilife/gi, '萊爾富'],
  [/okmart|ok超商/gi, 'ok超商'],
  [/watsons/gi, '屈臣氏'],
  [/cosmed/gi, '康是美'],
  [/uber\s*\*?\s*eats|優食/gi, 'ubereats'],
  [/foodpanda|空腹熊貓/gi, 'foodpanda'],
  [/agoda|安可達/gi, 'agoda'],
  [/booking\.com/gi, 'booking'],
  [/netflix|網飛/gi, 'netflix'],
  [/台灣大車隊|55688|taiwan\s*taxi/gi, '台灣大車隊'],
  [/中華電信|chunghwa/gi, '中華電信'],
  [/蝦皮|shopee/gi, '蝦皮'],
  [/momo購物|富邦momo/gi, 'momo'],
];

/** 比對用的店名：先經 merchantAlias 剝除金流前綴與門市尾碼，再套用中英文別名並去掉空白、數字、標點與通用字 */
export function normalizeShop(s: string): string {
  const { alias } = normalizeMerchantAlias(s);
  let out = (alias || s).toLowerCase();
  for (const [re, canonical] of CHAIN_ALIASES) out = out.replace(re, canonical);
  return out.replace(NOISE, '');
}

/** 套用使用者自訂商家別名後再做店名標準化 */
export function normalizeShopWithAliases(s: string, aliases?: Record<string, string>): string {
  if (!aliases) return normalizeShop(s);
  let out = s.toLowerCase();
  for (const [k, v] of Object.entries(aliases)) {
    if (k && v && out.includes(k.toLowerCase())) {
      out = out.replaceAll(k.toLowerCase(), v.toLowerCase());
    }
  }
  return normalizeShop(out);
}

function bigramDice(a: string, b: string): number {
  if (a.length < 3 || b.length < 3) return 0;
  const map = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2);
    map.set(bg, (map.get(bg) ?? 0) + 1);
  }
  let hits = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2);
    const c = map.get(bg) ?? 0;
    if (c > 0) {
      hits++;
      map.set(bg, c - 1);
    }
  }
  return (2 * hits) / (a.length - 1 + (b.length - 1));
}

/** 兩段文字的店名相近：包含關係、共用同一連鎖品牌，或 Bigram Dice 相似度 >= 0.58 */
export function shopSimilar(a: string, b: string, aliases?: Record<string, string>): boolean {
  const x = normalizeShopWithAliases(a, aliases);
  const y = normalizeShopWithAliases(b, aliases);
  if (x.length < 2 || y.length < 2) return false;
  if (x.includes(y) || y.includes(x)) return true;
  for (const [, canonical] of CHAIN_ALIASES) {
    const c = canonical.toLowerCase();
    if (x.includes(c) && y.includes(c)) return true;
  }
  return bigramDice(x, y) >= 0.58;
}

/** 兩筆同帳戶通知在 5 秒內送達（跨管道如 LINE／銀行 App／簡訊同時推播）視為同一筆交易 */
export const INSTANT_SAME_ACCOUNT_MS = 5_000;

/** 在已有的帳目裡找最像的一筆；沒有就回傳 null */
export function findDuplicate(probe: DupProbe, existing: DupCandidate[], opts?: FindDupOptions): DupHit | null {
  let best: { hit: DupHit; rank: number } | null = null;
  const probeShopNorm = normalizeShopWithAliases(probe.text, opts?.aliases);
  const isHabitShop = Boolean(probeShopNorm && opts?.habitShops?.has(probeShopNorm));
  const maxGap = opts?.maxDayGap ?? 1;
  const allowFee = opts?.allowOverseasFee ?? false;

  for (const c of existing) {
    if (c.currency !== probe.currency) continue;
    const exactEvent = Boolean(probe.sourceEventId && c.sourceEventId && probe.sourceEventId === c.sourceEventId);
    const gap = dayGap(c.date, probe.date);
    if (!exactEvent && gap > maxGap) continue;

    const sameSource = Boolean(probe.source && c.source && probe.source === c.source);
    const sameAcc = !!probe.accountId && c.accountId === probe.accountId;
    const timeDiff = probe.eventAt !== undefined && c.eventAt !== undefined
      ? Math.abs(probe.eventAt - c.eventAt)
      : null;

    const exactAmt = c.amountMinor === probe.amountMinor;
    const diffRatio = c.amountMinor > 0 ? Math.abs(c.amountMinor - probe.amountMinor) / c.amountMinor : 1;
    const nearAmt = allowFee && !exactAmt && diffRatio <= OVERSEAS_FEE_MAX_RATIO;
    if (!exactAmt && !nearAmt) continue;

    const genericBankNotice = (s: string) => {
      const cleaned = normalizeShopWithAliases(s, opts?.aliases)
        .replace(/(?:linepay|line錢包|街口支付|街口|全支付|applepay|國泰世華|國泰|中國信託|中信|玉山銀行|玉山|台新銀行|台新|台北富邦|富邦銀行|富邦|永豐銀行|永豐|聯邦銀行|簽帳金融卡|金融卡|信用卡|刷卡|消費|付款|通知)/gi, '');
      return cleaned.length < 2;
    };
    const sameShop = shopSimilar(c.text, probe.text, opts?.aliases);
    const instantSameAccount = sameAcc
      && !sameSource
      && exactAmt
      && gap === 0
      && timeDiff !== null
      && timeDiff <= INSTANT_SAME_ACCOUNT_MS
      && (sameShop || genericBankNotice(probe.text) || genericBankNotice(c.text));
    if (nearAmt && !sameShop) continue; // 有差額（如海外手續費）必須店名相近才比對，避免誤判

    const withinRetry = timeDiff !== null && timeDiff <= RETRY_WINDOW_MS;
    // 僅當兩筆事件時間落於同一天（相差 30 分鐘～24 小時）才視為同日兩筆獨立消費
    const farApartInTime = timeDiff !== null && timeDiff > DISTINCT_TX_GAP_MS && timeDiff < 86_400_000;
    const sameSourceOutsideRetry = sameSource && !exactEvent && !withinRetry;

    const withinCrossChannel = timeDiff !== null && timeDiff <= 5 * 60_000;
    const crossChannelGenericMatch = !sameSource && withinCrossChannel && sameAcc && (genericBankNotice(probe.text) || genericBankNotice(c.text));

    const strong =
      exactEvent ||
      instantSameAccount ||
      (exactAmt &&
        !sameSourceOutsideRetry &&
        !farApartInTime &&
        !isHabitShop &&
        gap === 0 &&
        (sameShop || crossChannelGenericMatch) &&
        (!c.accountId || !probe.accountId || sameAcc));

    const rank =
      (exactEvent ? 8 : 0) +
      (instantSameAccount ? 6 : 0) +
      (strong ? 4 : 0) +
      (exactAmt ? 2 : 0) +
      (sameShop ? 2 : 0) +
      (sameAcc ? 1 : 0) +
      Math.max(0, 1 - gap * 0.25);
    if (!best || rank > best.rank) best = { hit: { id: c.id, level: strong ? 'strong' : 'weak' }, rank };
  }
  return best?.hit ?? null;
}
