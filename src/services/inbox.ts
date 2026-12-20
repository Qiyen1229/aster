/**
 * 自動記帳收件匣（App 端）。
 *
 * 流程：iPhone 捷徑（Apple Pay 交易、銀行簡訊、Siri 一句話）→ POST /api/hook/inbox（捷徑專用權杖）
 * → 伺服器暫存 → App 開啟時取回、解析成帳目草稿 → 使用者確認（或開啟「自動入帳」）→ 記帳並從伺服器刪除。
 *
 * - 入帳成功後才清除通知；固定來源 ID 與本機收據讓失敗重試不重複扣款
 * - 帳戶：學到的卡片對應 → 文字裡的帳戶名稱 → 規則／商家記憶 → 收件匣預設帳戶 → 上次使用的帳戶
 * - 暫存在伺服器上的內容沒有端對端加密（捷徑沒有你的加密密碼）；處理後立即刪除，7 天未處理自動清除
 */
import { api } from './api';
import { INBOX_ENTRIES_CACHE, INBOX_PENDING_SNAPSHOT, useInboxCount, type InboxPendingSnapshot } from './inboxCount';
import { extractDate, findAccounts, findAmounts, matchCategory, parseEntries, shortDate, toHalfWidth, type DraftEntry } from '@/domain/nlp';
import { detectCurrency } from '@/domain/nlp-amount';
import { findDuplicate, normalizeShopWithAliases, type DupCandidate, type FindDupOptions } from '@/domain/dedupe';
import { normalizeMerchantAlias } from '@/domain/merchantAlias';
import { formatMoney, toMinor } from '@/domain/money';
import { cleanDisplayNote } from '@/domain/displayNote';
import { needsAiTitleSimplify, simplifyAutoTitle } from '@/domain/titleSimplify';
import { addDays, toDateKey, todayKey } from '@/domain/period';
import { detectTemplateDrift, isFutureScheduledIncome, isNonCompletedRefund, parseSourceTemplate, SOURCE_TEMPLATES, TEMPLATE_VERSION, type ParsedSourceTx, type SourceId, type TemplateParseRecord } from '@/domain/sourceTemplates';
import { db } from '@/db/schema';
import type { AutoDecision, AutoDecisionCandidate, ConfidenceLevel, FeedbackField, InboxDisposition, RuleField, Transaction } from '@/db/types';
import type { InboxSettings } from '@/db/repo/settings';
import { useSettings } from '@/stores/settings';
import { notifyUser } from './notify';
import { AUTH_ENABLED, useAuth } from '@/stores/auth';
import { evaluateDraftContext, learnImplicitMapping } from './autocat';
import { completeInboxDecision, inboxLedgerRefs, pruneDecisions, recordDecision, recordFeedback, recordRuleExposure } from './decisionLog';
import { getRate } from './fx';
import { addTransaction, resolveAmounts } from '@/db/repo/ledger';
import { settleDebt } from '@/db/repo/plan';
import { bookDrafts, fallbackAccount, parseContext, resolveDraft, travelDraftDefaults, type ResolvedDraft } from './quickentry';

import { SOURCE_LABEL, type ChannelHealthAlert, type ChannelHealthSummaryItem, type EmailForwardBinding, type InboxEntry, type InboxRaw, type MatchedDebtCandidate, type MatchedRefundCandidate } from './inbox/types';
import { isBlockedInboxNotice, isLineChat, isPaymentRelayCard, judgeNotice, matchesWhitelist, TXN_WORDS } from './inbox/blocklist';
export * from './inbox/types';
export * from './inbox/blocklist';
export * from './inbox/links';

/** 手動指定的收件匣預設帳戶是明確授權，沿用一般記帳的帳戶則需要確認。 */
export function needsInboxAccountConfirmation(
  drafts: readonly Pick<ResolvedDraft, 'accountId' | 'accountSource'>[], defaultAccountId = useSettings.getState().inbox.defaultAccountId,
): boolean {
  return drafts.some((d) => !d.accountId || (d.accountSource === 'default' && d.accountId !== defaultAccountId));
}

function withDraftAccount(
  draft: ResolvedDraft, accountId: string, accountSource: ResolvedDraft['accountSource'], ruleId?: string,
): ResolvedDraft {
  const appliedRuleIds = { ...draft.appliedRuleIds };
  if (ruleId) appliedRuleIds.account = ruleId;
  else delete appliedRuleIds.account;
  return { ...draft, accountId, accountSource, appliedRuleIds };
}


/** 首頁提示用的待確認數 */
export { useInboxCount };


const SYNC_AT_KEY = 'inbox.lastSyncAt';
const SYNC_ERR_KEY = 'inbox.lastError';
let entriesCacheEpoch = 0;

export interface InboxAiPatch {
  itemId: number;
  draftIdx: number;
  categoryId?: string;
  categorySource?: ResolvedDraft['categorySource'];
  note?: string;
  aiPending?: ResolvedDraft['aiPending'];
  clearAiCategoryPending?: boolean;
  clearAiTitlePending?: boolean;
  review?: string;
  unifiedOpinion?: InboxEntry['unifiedOpinion'];
}

function isAttentionSnapshotEntry(e: InboxEntry): boolean {
  return Boolean(e.review || e.ambiguous || e.dup || !e.drafts.length || e.matchedDebts?.length || e.matchedRefunds?.length);
}

/** 讀取本機快取的收件匣清單（供 SWR 秒開顯示；僅存於本機 db.meta，不同步） */
export async function readCachedInboxEntries(): Promise<InboxEntry[] | null> {
  const row = await db.meta.get(INBOX_ENTRIES_CACHE).catch(() => undefined);
  return Array.isArray(row?.value) ? (row.value as InboxEntry[]) : null;
}

export async function getInboxSyncState(): Promise<{ lastSyncAt: number | null; lastError: string | null; expiredCount: number | null }> {
  const [at, err, snapshot] = await Promise.all([
    db.meta.get(SYNC_AT_KEY).catch(() => undefined),
    db.meta.get(SYNC_ERR_KEY).catch(() => undefined),
    db.meta.get(INBOX_PENDING_SNAPSHOT).catch(() => undefined),
  ]);
  return {
    lastSyncAt: typeof at?.value === 'number' ? at.value : null,
    lastError: typeof err?.value === 'string' && err.value ? err.value : null,
    expiredCount: (snapshot?.value as InboxPendingSnapshot | undefined)?.expiredCount ?? null,
  };
}

export async function fetchInbox(): Promise<InboxRaw[]> {
  const database = db;
  try {
    let expiredCount: number | null = null;
    const list = await api<InboxRaw[]>('/inbox/items', {
      onResponseHeaders: (headers) => {
        const raw = headers.get('X-Inbox-Expired-Count');
        if (raw !== null && /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw))) expiredCount = Number(raw);
      },
    });
    if (database !== db) return [];
    useInboxCount.getState().set(list.length);
    const checkedAt = Date.now();
    const snapshot: InboxPendingSnapshot = {
      ids: list.map((item) => item.id),
      expiredCount,
      checkedAt,
      ...(list.length === 0 ? { attentionCount: 0 } : {}),
    };
    if (list.length === 0) {
      entriesCacheEpoch += 1;
      void database.meta.delete(INBOX_ENTRIES_CACHE).catch(() => undefined);
    }
    await database.meta.bulkPut([
      { key: SYNC_AT_KEY, value: checkedAt }, { key: INBOX_PENDING_SNAPSHOT, value: snapshot },
    ]).catch(() => undefined);
    await database.meta.delete(SYNC_ERR_KEY).catch(() => undefined);
    return list;
  } catch (err) {
    const msg = (err as Error)?.message || '收件匣載入失敗';
    if (database === db) await database.meta.put({ key: SYNC_ERR_KEY, value: msg }).catch(() => undefined);
    throw err;
  }
}

/** 從伺服器移除；回傳實際移除的 id（別台裝置已處理的不會出現）。依伺服器上限每批最多 200 筆 */
export async function ackInbox(ids: number[]): Promise<number[]> {
  const uniqueIds = [...new Set(ids)];
  if (!uniqueIds.length) return [];
  const ackedIds: number[] = [];
  const database = db;
  for (let i = 0; i < uniqueIds.length; i += 200) {
    const chunk = uniqueIds.slice(i, i + 200);
    try {
      const r = await api<{ ids: number[] }>('/inbox/items/ack', { method: 'POST', body: { ids: chunk } });
      ackedIds.push(...r.ids);
      if (db === database) {
        entriesCacheEpoch += 1;
        const confirmed = new Set(chunk);
        let remainingAttention: number | undefined;
        await database.meta.where('key').equals(INBOX_ENTRIES_CACHE).modify((row) => {
          if (!Array.isArray(row.value)) return;
          const next = (row.value as InboxEntry[]).filter((e) => !confirmed.has(e.item.id));
          row.value = next;
          remainingAttention = next.filter(isAttentionSnapshotEntry).length;
        }).catch(() => undefined);
        await database.meta.where('key').equals(INBOX_PENDING_SNAPSHOT).modify((row) => {
          const snapshot = row.value as InboxPendingSnapshot;
          const nextIds = snapshot.ids.filter((id) => !confirmed.has(id));
          row.value = {
            ...snapshot,
            ids: nextIds,
            ...(remainingAttention !== undefined
              ? { attentionCount: remainingAttention }
              : nextIds.length === 0
                ? { attentionCount: 0 }
                : {}),
          };
        }).catch(() => undefined);
        const s = useInboxCount.getState();
        s.set(Math.max(0, s.n - r.ids.length));
      }
    } catch (err) {
      if (ackedIds.length) invalidateInboxReadOnly();
      const e = new Error((err as Error)?.message || '清除通知失敗') as Error & { ackedIds?: number[] };
      e.ackedIds = ackedIds;
      throw e;
    }
  }
  invalidateInboxReadOnly();
  return ackedIds;
}

const HOUR_MS = 3_600_000;

export function inboxExpiresAt(item: Pick<InboxRaw, 'created_at' | 'expires_at'>): number | undefined {
  const raw = item.expires_at || item.created_at;
  const ms = Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(raw) ? raw : `${raw}Z`);
  if (!Number.isFinite(ms)) return;
  return item.expires_at ? ms : ms + 7 * 24 * HOUR_MS;
}

export function inboxExpiresSoon(now: number, expiry?: number): boolean {
  return expiry !== undefined && expiry >= now && expiry - now <= 24 * HOUR_MS;
}

/** 通知／簡訊／Email 裡的商店名稱：「商店:全聯」「特店名稱：Uber」「於 全家 消費」「在 7-ELEVEN 付款」 */
export function noticeMerchant(text: string): string {
  const s = toHalfWidth(text);
  const prefixMatch = s.match(/(?:商店|特店|商家|店家|消費地點|交易商店|交易店家|商戶|門市)(?:名稱)?\s*[:：]\s*([^\n,，。;；)）]+)/);
  if (prefixMatch) {
    let m = prefixMatch[1].trim();
    m = m.replace(/\s*(?:NT\$|NTD|TWD|\$|金額|消費|\d{1,2}\/\d{1,2}).*$/i, '').trim();
    if (m) return m;
  }
  const m = s.match(/(?:商店|特店|商家|店家|消費地點|交易商店|交易店家|商戶|門市)\s*[:：]?\s*([^\s\n,，。;；)）]+)/)
    ?? s.match(/(?:於|在)\s*([^\n,，。;；()（）]{2,25}?)\s*(?:消費|刷卡|交易|付款|扣款|支付|成功)/);
  return m?.[1]?.trim() ?? '';
}

/** 捷徑傳來的交易時間：2026/10/28 12:30、2026年10月28日、ISO、英文日期；看不懂就用收到的時間 */
export function itemDate(it: Pick<InboxRaw, 'occurred' | 'created_at'>, today = todayKey()): string {
  if (it.occurred) {
    const d = extractDate(it.occurred, today).date;
    if (d) return d;
    const t = new Date(it.occurred);
    if (!Number.isNaN(t.getTime())) return toDateKey(t);
  }
  // 伺服器時間是 UTC（沒有時區字尾）
  const c = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(it.created_at) ? it.created_at : `${it.created_at}Z`);
  return Number.isNaN(c.getTime()) ? today : toDateKey(c);
}

type Ctx = Awaited<ReturnType<typeof parseContext>>;

/** 卡片名稱 → 帳戶：學過的對應優先，其次是名稱比對（「玉山 Pi 卡」→ 玉山銀行）；LINE 聊天與支付轉發渠道（LINE錢包／LINE Pay 等）不綁死卡片對應 */
export function cardAccount(card: string, ctx: Ctx, cardMap: Record<string, string>): string | undefined {
  if (!card || isLineChat(card) || isPaymentRelayCard(card)) return undefined;
  const learned = cardMap[card];
  if (learned && ctx.accounts.some((a) => a.id === learned)) return learned;
  return findAccounts(card, ctx.accounts)[0]?.id;
}

/**
 * 多金額／點數折抵／雙幣別的規則優先抽取：
 * 1. 先抓明確的「實付／實際付款／折抵後／扣點後」金額
 * 2. 若同時出現外幣與「約／折合新台幣 X 元」，優先取台幣實付金額
 * 3. 若有多個金額或外幣卻沒有明確實付字眼，標記 ambiguous=true 交由 AI 結構化抽取
 */
function extractPreferredNoticeAmountInternal(
  text: string,
  hintCurrency?: string,
): { amount?: number; currency?: string; ambiguous: boolean; explicitNet?: boolean } {
  const norm = toHalfWidth(text.normalize('NFKC'));
  const hint = hintCurrency?.trim().toUpperCase();
  const detectedAll = detectCurrency(norm);
  const hasForeignCtx = Boolean(detectedAll && detectedAll !== 'TWD')
    || /\b(?:USD|JPY|EUR|HKD|KRW|GBP|SGD|CNY|RMB|THB|AUD)\b/i.test(norm)
    || Boolean(hint && hint !== 'TWD');
  const netKw = norm.match(/(?:實付|實際付款|實際扣款|實際支付|折抵後|扣點後|應付金額)\s*[:：]?/i);
  if (netKw) {
    const tail = norm.slice(netKw.index! + netKw[0].length);
    if (/^\s*(?:[-－負]\s*)?(?:NT\$|NTD|TWD|US\$|USD|HK\$|JPY|EUR|GBP|CNY|RMB|KRW|THB|SGD|AUD|新?[台臺]幣|美[金元]|日[幣圓元]|港[幣元]|歐元|人民幣|韓[元幣]|英鎊|泰銖|新加坡幣|新幣|澳幣|\$)?\s*[\d,]/i.test(tail)) {
      const hit = findAmounts(tail)[0];
      if (hit && hit.value > 0) {
        const beforeHit = tail.slice(0, hit.index);
        const afterHit = tail.slice(hit.index + hit.length, hit.index + hit.length + 12);
        const rawSlice = tail.slice(hit.index, hit.index + hit.length);
        let currency = hit.currency ?? detectCurrency(afterHit) ?? detectCurrency(beforeHit);
        if (!currency) {
          if (/NT\$|NTD|TWD|新?[台臺]幣/i.test(rawSlice) || (!hasForeignCtx && /(?:元|塊|圓|\$)/.test(rawSlice))) {
            currency = 'TWD';
          } else if (hasForeignCtx && /\$/.test(rawSlice)) {
            currency = (detectedAll && detectedAll !== 'TWD' ? detectedAll : undefined) ?? (hint && hint !== 'TWD' ? hint : undefined);
          }
        }
        return { amount: hit.value, ...(currency ? { currency } : {}), ambiguous: false, explicitNet: true };
      }
    }
  }
  if (hasForeignCtx) {
    const twdMatch = norm.match(/(?:約|折合|換算|計)\s*(?:NT\$|NTD|TWD|(?:新)?[台臺]幣)\s*([\d,]+(?:\.\d+)?)/i);
    if (twdMatch) {
      const val = Number(twdMatch[1].replace(/,/g, ''));
      if (val > 0) return { amount: val, currency: 'TWD', ambiguous: false, explicitNet: true };
    }
    return { ambiguous: true };
  }
  const hasDiscountWords = /折抵|點數|紅利|折扣|抵用|coupon|點/i.test(norm);
  const nums = norm.match(/\d+(?:,\d{3})*(?:\.\d+)?/g) ?? [];
  if (hasDiscountWords && nums.length >= 2) return { ambiguous: true };
  return { ambiguous: false };
}

export function extractPreferredNoticeAmount(
  text: string,
  hintCurrency?: string,
): { amount?: number; currency?: string; ambiguous: boolean } {
  const { explicitNet: _ignored, ...rest } = extractPreferredNoticeAmountInternal(text, hintCurrency);
  return rest;
}

function matchAccountByLast4(text: string, accounts: { id: string; name: string; last4?: string; archived?: number; deletedAt?: number }[], excludeId?: string) {
  const norm = toHalfWidth(text.normalize('NFKC'));
  for (const m of norm.matchAll(/(?:帳號|帳戶|尾數|末碼|後四碼|末四碼|轉出至|轉入)\s*[:：]?\s*[*＊Xx]*(\d{4,5})|[*＊Xx]+(\d{4,5})/g)) {
    const digits = m[1] || m[2];
    if (!digits) continue;
    const hit = accounts.find((a) => !a.archived && !a.deletedAt && a.id !== excludeId && (
      (a.last4 && (a.last4 === digits || digits.endsWith(a.last4) || a.last4.endsWith(digits)))
      || a.name.includes(digits)
    ));
    if (hit) return hit;
  }
  return undefined;
}

function detectTopologyTransfer(
  text: string,
  accounts: { id: string; name: string; type: string; last4?: string; archived?: number; deletedAt?: number; credit?: { autoPayAccountId?: string } }[],
  sourceAccId?: string,
): { fromId?: string; toId: string } | null {
  const live = accounts.filter((a) => !a.archived && !a.deletedAt);
  // 1. 自動加值／儲值：銀行／信用卡 → 儲值卡／電子票證
  if (/(?:悠遊卡|一卡通|icash|愛金卡|電子票證)?自動加值|自動儲值|儲值成功/i.test(text) && !/儲值金不足/.test(text)) {
    const stored = live.find((a) => (a.type === 'stored' || a.type === 'epay') && /悠遊|一卡通|icash|愛金/i.test(a.name) && text.includes(a.name.slice(0, 2)))
      ?? live.find((a) => a.type === 'stored');
    if (stored && stored.id !== sourceAccId) return { fromId: sourceAccId, toId: stored.id };
  }
  // 2. 扣繳卡費／繳信用卡費：銀行 → 信用卡
  if (/(?:扣繳|繳納|自動扣款|代扣).{0,10}(?:卡費|信用卡)|信用卡.{0,8}(?:繳款|扣繳|入帳)成功/i.test(text)) {
    const card = live.find((a) => a.type === 'credit' && (text.includes(a.name) || a.credit?.autoPayAccountId === sourceAccId))
      ?? live.find((a) => a.type === 'credit');
    if (card && card.id !== sourceAccId) {
      const bankId = sourceAccId && live.find((a) => a.id === sourceAccId)?.type !== 'credit'
        ? sourceAccId
        : card.credit?.autoPayAccountId ?? live.find((a) => a.type === 'bank')?.id;
      if (bankId && bankId !== card.id) return { fromId: bankId, toId: card.id };
    }
  }
  // 3. 轉出至自己其他帳號末四碼
  if (/轉出|匯出|轉帳/.test(text)) {
    const dest = matchAccountByLast4(text, live, sourceAccId);
    if (dest) return { fromId: sourceAccId, toId: dest.id };
  }
  return null;
}

function inferHintSource(item: Pick<InboxRaw, 'source' | 'card'>): SourceId | undefined {
  if (item.source === 'applepay') return 'applepay';
  if (item.card) {
    const hit = SOURCE_TEMPLATES.find((t) => t.detectRe.test(item.card));
    if (hit) return hit.id;
  }
  return undefined;
}

/** 去除通知尾部的行銷回饋、活動說明與免責條款，避免關鍵字規則／排除詞被 footer 雜訊劫持 */
export function stripNoticeFooter(text: string): string {
  return (text ?? '')
    .replace(/回饋\s*[:：][\s\S]*$/i, '')
    .replace(/(?:活動詳情|謹慎理財|循環利率|免管理費|退款須知|退貨須知|注意事項|指定商店加碼|最高享)[\s\S]*$/i, '')
    .trim();
}

/** 去除通知中「刷XX卡享優惠」等促銷提及（保留 LINE錢包「回饋：中信LINE Pay卡」供轉發渠道辨識實際卡片） */
function stripPromoBankMentions(text: string): string {
  return (text ?? '')
    .replace(/刷[^\n。]{1,12}享[^\n。]*/g, ' ')
    .replace(/(?:活動詳情|謹慎理財|循環利率|注意事項)[\s\S]*$/i, ' ')
    .trim();
}

function buildInboxEvalInput(
  it: InboxRaw,
  tpl: ParsedSourceTx | undefined,
  draft?: Pick<DraftEntry, 'note' | 'kind' | 'amount' | 'currency'> & { projectId?: string },
) {
  const effectiveCard = (it.source === 'email' && tpl?.card && (!it.card || /@/.test(it.card) || /^email$/i.test(it.card.trim())))
    ? tpl.card
    : (it.card || tpl?.card || '');
  const cleanMerchant = (it.merchant || tpl?.merchant || draft?.note || '').trim();
  const cleanedBody = stripNoticeFooter(it.text ?? '');
  const rawText = [draft?.note, it.merchant, tpl?.merchant, cleanedBody].filter(Boolean).join('\n');
  const source = tpl && tpl.templateId !== 'unknown' ? tpl.templateId : it.source;
  const projectId = draft?.projectId || useSettings.getState().travelModeProjectId || undefined;
  return {
    effectiveCard,
    cleanMerchant,
    rawText,
    source,
    projectId,
  };
}

/** 把一則收件匣項目解析成帳目草稿 */
export async function draftsFromItem(it: InboxRaw, ctx: Ctx, fallback: string, opts?: { deferAi?: boolean }): Promise<ResolvedDraft[]> {
  const { cardMap, defaultAccountId } = useSettings.getState().inbox;
  const date = itemDate(it, ctx.today);
  const refYear = Number(date.slice(0, 4)) || undefined;
  const refMonth = Number(date.slice(5, 7)) || undefined;
  const tpl = !it.amount && it.text
    ? parseSourceTemplate(it.text, {
        hintSource: inferHintSource(it),
        referenceYear: refYear,
        referenceMonth: refMonth,
      })
    : undefined;
  if (tpl?.matched && (tpl.refundStatus === 'pending' || tpl.refundStatus === 'cancelled')) {
    return [];
  }
  if (it.text && isNonCompletedRefund(it.text)) {
    return [];
  }
  const effectiveCard = (it.source === 'email' && tpl?.card && (!it.card || /@/.test(it.card) || /^email$/i.test(it.card.trim())))
    ? tpl.card
    : (it.card || tpl?.card || '');
  const base = defaultAccountId && ctx.accounts.some((a) => a.id === defaultAccountId) ? defaultAccountId : fallback;
  const byCard = cardAccount(effectiveCard, ctx, cardMap);
  const itemCurrency = it.currency ? it.currency.trim().toUpperCase() : undefined;
  let drafts: DraftEntry[];
  if (it.amount) {
    // Apple Pay：金額、商家、卡片都是分開的欄位
    const hit = findAmounts(it.amount)[0] ?? findAmounts(`${it.amount}元`)[0];
    if (!hit) return [];
    const text = [it.merchant, it.text].filter(Boolean).join(' ');
    const parsed = parseEntries(`${text} ${it.amount}`, { ...ctx, today: date });
    const inferred = parsed.find((d) => d.amount === Math.abs(hit.value)) ?? parsed[0];
    const refund = /退款|退貨|refund/i.test(`${it.text} ${it.amount}`.replace(/(?:退款|退貨)(?:須知|說明|規定|辦法|政策)/g, '')) || hit.value < 0;
    drafts = [{
      ...inferred, kind: refund ? 'income' : inferred?.kind ?? 'expense', amount: Math.abs(hit.value), currency: hit.currency ?? itemCurrency ?? inferred?.currency, date, dateGiven: true,
      note: it.merchant || inferred?.note || it.text, raw: text,
    }];
  } else {
    drafts = parseEntries(it.text, { ...ctx, today: date });
    if (!drafts.length && !(tpl?.matched && tpl.txAmount && tpl.txAmount > 0)) return [];
    // 通知／簡訊／Email：優先採信第一波來源模板，其次取真實交易金額（避開餘額、額度、手續費），並保留轉出／拓樸轉帳優先於入帳
    if (it.source === 'notify' || it.source === 'sms' || it.source === 'email' || (tpl?.matched && tpl.txAmount && tpl.txAmount > 0)) {
      const merchant = it.merchant || tpl?.merchant || noticeMerchant(it.text);
      const isBalanceOrFee = (d: DraftEntry) => /(?:餘額|結餘|可用額度|信用額度|手續費|(?:帳號|卡號)?(?:後|末)四碼)/.test(d.raw);
      const prefAmt = extractPreferredNoticeAmountInternal(it.text, itemCurrency);
      const primary = drafts.find((d) => !isBalanceOrFee(d) && d.amount > 0)
        ?? drafts.find((d) => d.amount > 0)
        ?? drafts[0];
      const chosenAmount = (prefAmt.explicitNet && prefAmt.amount ? prefAmt.amount : undefined)
        ?? (tpl?.matched && tpl.txAmount && tpl.txAmount > 0 ? tpl.txAmount : undefined)
        ?? prefAmt.amount
        ?? primary?.amount
        ?? 0;
      if (!(chosenAmount > 0)) return [];
      const chosenCurrency = (tpl?.matched ? tpl.txCurrency : undefined)
        ?? prefAmt.currency
        ?? primary?.currency
        ?? itemCurrency;
      const chosenDate = (tpl?.matched && tpl.txDate ? tpl.txDate : undefined) ?? primary?.date ?? date;
      // 排除「回饋將於次月入帳」「退款須知」等行銷／說明文字，避免把消費通知誤判為收入
      const strippedForIncome = it.text
        .replace(/(?:點數|回饋|紅利|LINE\s*POINTS)[^。\n]{0,16}入帳/gi, '')
        .replace(/(?:退款|退貨)(?:須知|說明|規定|辦法|政策)/g, '');
      // 優先排除出金語意（「您的轉帳已入帳至對方帳戶」「轉出」「扣款」「自動加值」）避免被「入帳」字眼反判為收入
      const isOutflow = /轉出|匯出|扣款|扣繳|自動加值|儲值|提款|提領|刷卡|消費|付款|已入帳至對方|入帳至對方|轉入他行/.test(strippedForIncome);
      const isExplicitIncome = /退款|退貨|退刷|跨行轉入|薪資|薪水|發薪|股利|配息|利息/.test(strippedForIncome)
        || (!isOutflow && (/入帳|進帳|存入|轉入/.test(strippedForIncome) || primary?.kind === 'income'));
      const fallbackNote = (primary?.note ?? it.text)
        .replace(/【[^】]{1,24}】/g, ' ')
        .replace(/(?:消費|刷卡|交易|付款|扣款|支付)通知\s*[:：]?/g, ' ')
        .replace(/(?:實際款項|交易明細).*$/g, ' ')
        .replace(/(?:入帳|交易)時間\s*[:：]?.{0,24}/g, ' ')
        .replace(/(?:入帳)?(?:帳號|卡號)?(?:後|末)四碼\s*[:：]?\s*\d*/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 40);
      const topo = detectTopologyTransfer(it.text, ctx.accounts, byCard ?? primary?.accountId);
      let resolvedKind: DraftEntry['kind'];
      if ((primary?.kind === 'transfer' && primary.toAccountId) || topo) {
        resolvedKind = 'transfer';
      } else if (tpl?.matched && tpl.refundStatus === 'success') {
        resolvedKind = 'income';
      } else if (tpl?.refundStatus === 'pending' || tpl?.refundStatus === 'cancelled' || isNonCompletedRefund(it.text)) {
        return [];
      } else if (isOutflow) {
        resolvedKind = 'expense';
      } else if (tpl?.matched && tpl.kind && tpl.kind !== 'transfer') {
        resolvedKind = tpl.kind;
      } else {
        resolvedKind = isExplicitIncome ? 'income' : 'expense';
      }
      drafts = [{
        ...(primary ?? { date: chosenDate, dateGiven: true, note: fallbackNote, raw: it.text, kind: resolvedKind, amount: chosenAmount }),
        date: chosenDate,
        dateGiven: true,
        amount: chosenAmount,
        currency: chosenCurrency,
        note: merchant || fallbackNote,
        kind: resolvedKind,
        ...(topo ? { accountId: topo.fromId ?? primary?.accountId, toAccountId: topo.toId } : {}),
      }];
    }
  }
  const out: ResolvedDraft[] = [];
  const isNotice = it.source === 'notify' || it.source === 'sms' || it.source === 'email';
  const contextSource = tpl && tpl.templateId !== 'unknown' ? tpl.templateId : it.source;
  const eventMs = itemEventMs(it);
  const eventHour = eventMs !== undefined ? new Date(eventMs).getHours() : new Date().getHours();
  for (const d of drafts) {
    let targetAcc: string | undefined;
    if (it.source === 'notify') {
      // 去除促銷句後再偵測內文銀行；支付轉發渠道（LINE錢包／Apple Pay）優先取內文實際卡片，其餘通知優先採信發送者卡片對應
      const textAccs = findAccounts(stripPromoBankMentions(it.text), ctx.accounts);
      const nonAppAccs = textAccs.filter((a) => {
        const accObj = ctx.accounts.find((acc) => acc.id === a.id);
        return accObj && accObj.name.toLowerCase() !== (effectiveCard || '').toLowerCase();
      });
      const bankAcc = nonAppAccs.find((a) => ctx.accounts.find((acc) => acc.id === a.id)?.type !== 'cash') ?? nonAppAccs[0];
      targetAcc = isPaymentRelayCard(effectiveCard)
        ? (bankAcc?.id ?? byCard ?? d.accountId)
        : (byCard ?? bankAcc?.id ?? d.accountId);
    } else if (it.source === 'email') {
      const emailAccs = findAccounts(`${effectiveCard}\n${stripPromoBankMentions(it.text ?? '')}`, ctx.accounts);
      const bankAcc = emailAccs.find((a) => ctx.accounts.find((acc) => acc.id === a.id)?.type !== 'cash') ?? emailAccs[0];
      targetAcc = byCard ?? bankAcc?.id ?? d.accountId;
    } else {
      targetAcc = byCard ?? d.accountId;
    }
    const evalInput = buildInboxEvalInput(it, tpl, d);
    const cleanMerchant = evalInput.cleanMerchant;
    const matchText = evalInput.rawText;
    const memoryText = cleanMerchant || d.note;
    const autocatCtx = {
      source: contextSource,
      card: effectiveCard || undefined,
      currency: d.currency ?? itemCurrency,
      merchant: cleanMerchant || undefined,
      projectId: evalInput.projectId,
      hour: eventHour,
    };
    // 通知／簡訊／Email 容易夾帶銀行公告或行銷字眼（如「免管理費」、「帳單管理」），分類只採信乾淨商家／備註，不讓內文雜訊劫持
    const dKind = d.kind === 'income' ? 'income' : 'expense';
    const normalizedAlias = cleanMerchant ? normalizeMerchantAlias(cleanMerchant).alias : '';
    const cleanCategoryId = isNotice && d.kind !== 'transfer'
      ? (cleanMerchant
          ? (normalizedAlias ? matchCategory(normalizedAlias, ctx.categories, dKind, eventHour)?.category.id : undefined)
            ?? matchCategory(cleanMerchant, ctx.categories, dKind, eventHour)?.category.id
          : undefined)
      : d.categoryId;
    const r = await resolveDraft({ ...d, currency: d.currency ?? itemCurrency, categoryId: cleanCategoryId, accountId: targetAcc }, base, matchText, memoryText, autocatCtx);
    // 自己帳戶間的轉帳沿用通知已辨識的轉出帳戶。
    if (d.kind === 'transfer' && targetAcc && r.accountSource !== 'memory') {
      out.push(withDraftAccount(r, targetAcc, 'text'));
    } else {
      out.push(r);
    }
  }
  // 規則與商家詞庫都判不出（落入「其他」）時，若已啟用 Cilo 則免費請 AI 依名稱＋餐別時段補上精準分類
  const unresolved = out
    .map((d, idx) => ({ d, idx }))
    .filter(({ d }) => d.kind !== 'transfer' && d.categorySource === 'default' && (d.categoryId === 'exp-other_exp' || d.categoryId === 'inc-other_inc') && d.note.trim().length >= 2);
  if (unresolved.length && useSettings.getState().inbox.aiAutoParse) {
    if (opts?.deferAi) {
      for (const { idx } of unresolved) {
        out[idx] = { ...out[idx], aiPending: { ...out[idx].aiPending, needCategory: true, eventHour } };
      }
    } else {
      const aiMod = await import('./ai');
    if (aiMod.aiEnabledLocally?.() && (aiMod.aiCategorizeNotesWithStatus || aiMod.aiCategorizeNotes)) {
      for (const kind of ['expense', 'income'] as const) {
        const sub = unresolved.filter(({ d }) => (d.kind === 'income' ? 'income' : 'expense') === kind);
        if (!sub.length) continue;
        const candidates = ctx.categories.filter((c) => c.kind === kind && c.name !== '其他');
        if (!candidates.length) continue;
        const res = aiMod.aiCategorizeNotesWithStatus
          ? await aiMod.aiCategorizeNotesWithStatus(sub.map(({ d }) => d.note), candidates.map((c) => c.name), kind, eventHour)
          : { map: await aiMod.aiCategorizeNotes(sub.map(({ d }) => d.note), candidates.map((c) => c.name), kind, eventHour), degraded: false };
        for (const [k, catName] of res.map) {
          const target = sub[k];
          const hit = candidates.find((c) => c.name === catName);
          if (target && hit) out[target.idx] = { ...out[target.idx], categoryId: hit.id, categorySource: 'memory' };
        }
        if (res.degraded) {
          for (const { idx } of sub) {
            if (!res.map.has(sub.findIndex((s) => s.idx === idx))) {
              out[idx] = {
                ...out[idx],
                aiPending: { ...out[idx].aiPending, needCategory: true, eventHour },
              };
            }
          }
        }
      }
      }
    }
  }
  // 自動入帳標題精簡（保留原 item.merchant；若有使用者自訂改名規則則尊重規則）
  const catNameById = new Map(ctx.categories.map((c) => [c.id, c.name]));
  const aiTitleTargets: Array<{ idx: number; note: string; category?: string; kind: 'expense' | 'income' }> = [];
  for (let i = 0; i < out.length; i++) {
    const d = out[i];
    if (d.kind === 'transfer' || d.appliedRuleIds?.note) continue;
    const catName = d.categoryId ? catNameById.get(d.categoryId) : undefined;
    const kind = d.kind === 'income' ? 'income' : 'expense';
    const local = simplifyAutoTitle(d.note, { merchant: it.merchant, categoryName: catName, kind });
    if (local.title && local.title !== d.note) {
      out[i] = { ...d, note: local.title };
    }
    if (needsAiTitleSimplify(out[i].note)) {
      aiTitleTargets.push({ idx: i, note: out[i].note, category: catName, kind });
    }
  }
  if (aiTitleTargets.length && useSettings.getState().inbox.aiAutoParse) {
    if (opts?.deferAi) {
      for (const { idx } of aiTitleTargets) {
        out[idx] = { ...out[idx], aiPending: { ...out[idx].aiPending, needTitle: true, eventHour } };
      }
    } else {
      const aiMod = await import('./ai');
    if (aiMod.aiEnabledLocally?.() && (aiMod.aiSimplifyTitlesWithStatus || aiMod.aiSimplifyTitles)) {
      const res = aiMod.aiSimplifyTitlesWithStatus
        ? await aiMod.aiSimplifyTitlesWithStatus(
            aiTitleTargets.map(({ note, category, kind }) => ({ note, category, kind })),
          )
        : {
            map: await aiMod.aiSimplifyTitles(
              aiTitleTargets.map(({ note, category, kind }) => ({ note, category, kind })),
            ),
            degraded: false,
          };
      for (const [k, nextTitle] of res.map) {
        const target = aiTitleTargets[k];
        if (target && nextTitle) out[target.idx] = { ...out[target.idx], note: nextTitle };
      }
      if (res.degraded) {
        for (let k = 0; k < aiTitleTargets.length; k++) {
          if (!res.map.has(k)) {
            const idx = aiTitleTargets[k].idx;
            out[idx] = {
              ...out[idx],
              aiPending: { ...out[idx].aiPending, needTitle: true, eventHour },
            };
          }
        }
      }
      }
    }
  }
  return out;
}

const RETRY_WINDOW_MS = 120_000;

function explicitEventMs(raw: string | null | undefined): number | undefined {
  if (!raw || !/\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)) return;
  const time = Date.parse(raw);
  return Number.isFinite(time) ? time : undefined;
}

export function itemEventMs(it: Pick<InboxRaw, 'event_at' | 'occurred' | 'created_at'>): number | undefined {
  const raw = (it.event_at && /\d:\d/.test(it.event_at) ? it.event_at : undefined)
    || (it.occurred && /\d:\d/.test(it.occurred) ? it.occurred : undefined)
    || it.created_at
    || it.event_at
    || it.occurred;
  if (!raw) return undefined;
  const normalized = raw.trim().replace(/\//g, '-');
  const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(normalized) || !normalized.includes(':') ? normalized : `${normalized.replace(' ', 'T')}Z`;
  const t = new Date(iso).getTime();
  return Number.isNaN(t) ? undefined : t;
}

/** 保留通知發生的時間，若帳務日期不同則只借用時分秒。 */
function alignedInboxTimestamp(item: InboxRaw, date: string): number | undefined {
  const eventAt = itemEventMs(item);
  if (eventAt === undefined) return;
  const event = new Date(eventAt);
  const eventDate = toDateKey(event);
  if (date === eventDate) return eventAt;
  if (Math.abs(Date.parse(date) - Date.parse(eventDate)) > 86_400_000) return;
  const [year, month, day] = date.split('-').map(Number);
  const aligned = new Date(year, month - 1, day, event.getHours(), event.getMinutes(), event.getSeconds(), event.getMilliseconds()).getTime();
  return Number.isFinite(aligned) ? aligned : undefined;
}

const SHORT_DEDUP_WINDOW_MS = 15_000;
const BANK_MATCH_WINDOW_MS = 60_000;
const AMOUNTLESS_TX_SIGNAL_RE = /消費|刷卡|付款|扣款|扣帳|簽帳|交易|授權|請款|轉帳|轉出|轉入|入帳|存入|匯款|提款|支付|儲值|退款|apple\s*pay|google\s*pay|line\s*pay/i;
const BANK_OR_PAY_KEYWORDS = [
  '中國信託', '中信', '國泰世華', '國泰', '玉山', '台新', 'richart', '富邦', '台北富邦',
  '永豐', '聯邦', '兆豐', '第一銀行', '華南', '合庫', '彰化銀行', '彰銀', '凱基', '元大',
  '新光', '星展', '樂天', '渣打', '匯豐', '滙豐', '王道', '陽信', '遠東', '郵局',
  'line pay', 'line bank', '街口', 'apple pay', 'google pay', '全支付', '悠遊付',
];

function extractBankPayKeywords(text: string): string[] {
  const norm = text.normalize('NFKC').toLowerCase();
  const hits: string[] = [];
  for (const kw of BANK_OR_PAY_KEYWORDS) {
    if (norm.includes(kw)) hits.push(kw);
  }
  if (hits.includes('中國信託') && !hits.includes('中信')) hits.push('中信');
  if (hits.includes('中信') && !hits.includes('中國信託')) hits.push('中國信託');
  if (hits.includes('國泰世華') && !hits.includes('國泰')) hits.push('國泰');
  if (hits.includes('國泰') && !hits.includes('國泰世華')) hits.push('國泰世華');
  return hits;
}

/**
 * 標出可能重複的項目：先和收件匣裡較早的一則比（Apple Pay 與銀行簡訊常常通知同一筆付款），
 * 再和帳本裡前後一天的帳目比（電子發票載具、手動記帳）。只標記，不刪除。
 * 一則只標一個最像的；只處理「一則一筆」的項目（Siri 多筆的不比對），另對無金額通知進行跨管道短時間去重。
 */
export async function markDuplicates(entries: InboxEntry[], today = todayKey()): Promise<void> {
  for (const e of entries) delete e.dup;
  const single = entries.filter((e) => e.drafts.length === 1 && e.drafts[0].kind !== 'transfer');
  const amountless = entries.filter((e) => e.drafts.length === 0 && !e.item.merge_with_id
    && (e.item.source === 'applepay' || AMOUNTLESS_TX_SIGNAL_RE.test(`${e.item.merchant} ${e.item.text}`)));
  const singleTransfers = entries.filter((e) => e.drafts.length === 1 && e.drafts[0].kind === 'transfer');
  if (!single.length && !amountless.length && !singleTransfers.length) return;
  const accounts = new Map((await db.accounts.toArray()).map((a) => [a.id, a]));
  if (single.length) {
    const probeOf = (e: InboxEntry) => {
      const d = e.drafts[0];
      const cur = d.currency ?? accounts.get(d.accountId)?.currency ?? 'TWD';
      return {
        cur,
        p: {
          date: d.date,
          amountMinor: toMinor(d.amount, cur),
          currency: cur,
          accountId: d.accountId,
          text: `${e.item.merchant} ${d.note}`,
          source: effectiveChannelSource(e.item),
          eventAt: itemEventMs(e.item),
          sourceEventId: e.item.source_event_id ?? undefined,
        },
      };
    };
    const ordered = [...single].sort((a, b) => a.item.id - b.item.id);
    const dates = ordered.map((e) => e.drafts[0].date).sort();
    const [rows, aliasRows, habitRows, multiHabitRow] = await Promise.all([
      db.transactions.where('date').between(addDays(dates[0], -3), addDays(dates[dates.length - 1], 3), true, true)
        .filter((t) => !t.deletedAt && !t.categoryId.startsWith('sys-') && (t.type === 'expense' || t.type === 'income')).toArray(),
      db.merchant_aliases.toArray().catch(() => []),
      db.transactions.where('date').between(addDays(today, -60), today, true, true)
        .filter((t) => !t.deletedAt && !t.categoryId.startsWith('sys-') && (t.type === 'expense' || t.type === 'income')).toArray(),
      db.meta.get('inbox.habitMultiShops').catch(() => undefined),
    ]);
    const aliases: Record<string, string> = {};
    for (const a of aliasRows) {
      if (a.rawKey && a.alias) aliases[a.rawKey] = a.alias;
    }
    const dayShopCounts = new Map<string, number>();
    for (const t of habitRows) {
      const shop = normalizeShopWithAliases(t.merchant || t.note, aliases);
      if (shop.length < 2) continue;
      const key = `${t.date}|${shop}`;
      dayShopCounts.set(key, (dayShopCounts.get(key) ?? 0) + 1);
    }
    const habitShops = new Set<string>(Array.isArray(multiHabitRow?.value) ? (multiHabitRow.value as string[]) : []);
    for (const [k, cnt] of dayShopCounts) {
      if (cnt >= 2) habitShops.add(k.split('|')[1]);
    }
    const dupOpts: FindDupOptions = { aliases, habitShops, maxDayGap: 3, allowOverseasFee: true };
    const ledger = new Map(rows.map((t) => [t.id, t]));
    const ledgerCands = (kind: string): DupCandidate[] => rows.filter((t) => t.type === kind)
      .map((t) => ({ id: t.id, date: t.date, amountMinor: t.amountMinor, currency: t.currency, accountId: t.accountId, text: `${t.merchant ?? ''} ${t.note}`, eventAt: t.ts }));
    const exp = ledgerCands('expense');
    const inc = ledgerCands('income');

    for (let i = 0; i < ordered.length; i++) {
      const e = ordered[i];
      const { cur, p } = probeOf(e);
      // 收件匣內：排除同來源且超過短重試視窗的項目（除非 source_event_id 相同）
      const earlier = ordered.slice(0, i).filter((o) => {
        if (o.drafts[0].kind !== e.drafts[0].kind) return false;
        if (effectiveChannelSource(o.item) !== p.source) return true;
        if (e.item.source_event_id && o.item.source_event_id && e.item.source_event_id === o.item.source_event_id) return true;
        const noticeAt = explicitEventMs(e.item.event_at);
        const earlierAt = explicitEventMs(o.item.event_at);
        if (noticeAt !== undefined && earlierAt !== undefined && noticeAt !== earlierAt) return false;
        const oAt = itemEventMs(o.item);
        return p.eventAt !== undefined && oAt !== undefined && Math.abs(p.eventAt - oAt) <= RETRY_WINDOW_MS;
      }).map((o) => {
        const q = probeOf(o);
        return { id: String(o.item.id), ...q.p };
      });
      const inboxHit = findDuplicate(p, earlier, dupOpts);
      const ledgerHit = findDuplicate(p, e.drafts[0].kind === 'income' ? inc : exp, dupOpts);
      const useLedger = Boolean(ledgerHit && (!inboxHit || (ledgerHit.level === 'strong' && inboxHit.level !== 'strong')));
      if (useLedger && ledgerHit) {
        const t = ledger.get(ledgerHit.id)!;
        e.dup = { level: ledgerHit.level, from: 'ledger', txId: t.id, label: `${shortDate(t.date, today)} ${t.merchant || t.note || '已記的帳'} ${formatMoney(t.amountMinor, cur)}` };
      } else if (inboxHit) {
        const other = ordered.find((o) => String(o.item.id) === inboxHit.id)!;
        e.dup = {
          level: inboxHit.level, from: 'inbox', inboxId: other.item.id,
          label: `${SOURCE_LABEL[effectiveChannelSource(other.item)]?.label ?? '另一則'} 那筆`,
        };
      }
    }
  }
  // 單筆轉帳亦比對帳本轉帳紀錄，避免跨通道轉帳通知重複入帳
  if (singleTransfers.length) {
    const tDates = singleTransfers.map((e) => e.drafts[0].date).sort();
    const ledgerTransfers = await db.transfers
      .where('date')
      .between(addDays(tDates[0], -1), addDays(tDates[tDates.length - 1], 1), true, true)
      .filter((tr) => !tr.deletedAt)
      .toArray();
    for (const e of singleTransfers) {
      const d = e.drafts[0];
      const cur = d.currency ?? accounts.get(d.accountId)?.currency ?? 'TWD';
      const amtMinor = toMinor(d.amount, cur);
      const hit = ledgerTransfers.find(
        (tr) =>
          tr.date === d.date &&
          tr.fromAmountMinor === amtMinor &&
          tr.fromAccountId === d.accountId &&
          (!d.toAccountId || tr.toAccountId === d.toAccountId),
      );
      if (hit) {
        e.dup = {
          level: 'strong',
          from: 'ledger',
          txId: hit.id,
          label: `${shortDate(hit.date, today)} ${hit.note || '轉帳'} ${formatMoney(hit.fromAmountMinor, cur)}`,
        };
      }
    }
  }
  // 無金額通知（如 LINE 卡片／銀行推播摘要）若在短時間內有跨管道通知或帳本紀錄，標記為高度可能重複
  if (amountless.length) {
    const aDates = amountless.map((e) => {
      const ms = itemEventMs(e.item);
      return ms !== undefined ? toDateKey(new Date(ms)) : (e.item.occurred?.slice(0, 10) || today);
    }).sort();
    const amountlessLedgerRows = await db.transactions
      .where('date')
      .between(addDays(aDates[0], -1), addDays(aDates[aDates.length - 1], 1), true, true)
      .filter((t) => !t.deletedAt && !t.categoryId.startsWith('sys-') && (t.type === 'expense' || t.type === 'income'))
      .toArray();
    for (const e of amountless) {
      const eMs = itemEventMs(e.item);
      if (eMs === undefined) continue;
      const eKws = extractBankPayKeywords(`${e.item.card ?? ''} ${e.item.merchant} ${e.item.text}`);
      const eSrc = effectiveChannelSource(e.item);

      let bestTx: typeof amountlessLedgerRows[number] | null = null;
      let bestTxDiff = Infinity;
      for (const t of amountlessLedgerRows) {
        const tTime = t.ts || t.createdAt;
        if (!tTime) continue;
        const diff = Math.abs(eMs - tTime);
        const tKws = extractBankPayKeywords(`${accounts.get(t.accountId)?.name ?? ''} ${t.merchant ?? ''} ${t.note}`);
        const kwMatch = eKws.length > 0 && tKws.some((k) => eKws.includes(k));
        if ((diff <= SHORT_DEDUP_WINDOW_MS || (diff <= BANK_MATCH_WINDOW_MS && kwMatch)) && diff < bestTxDiff) {
          bestTx = t;
          bestTxDiff = diff;
        }
      }
      if (bestTx) {
        e.dup = {
          level: 'strong',
          from: 'ledger',
          txId: bestTx.id,
          label: `${shortDate(bestTx.date, today)} ${bestTx.merchant || bestTx.note || '已記的帳'} ${formatMoney(bestTx.amountMinor, bestTx.currency)}`,
        };
        continue;
      }

      let bestOther: InboxEntry | null = null;
      let bestOtherDiff = Infinity;
      for (const o of single) {
        if (o.item.id === e.item.id) continue;
        const oMs = itemEventMs(o.item);
        if (oMs === undefined) continue;
        const diff = Math.abs(eMs - oMs);
        const oSrc = effectiveChannelSource(o.item);
        const oKws = extractBankPayKeywords(`${o.item.card ?? ''} ${o.item.merchant} ${o.item.text} ${accounts.get(o.drafts[0].accountId)?.name ?? ''}`);
        const kwMatch = eKws.length > 0 && oKws.some((k) => eKws.includes(k));
        if (((diff <= SHORT_DEDUP_WINDOW_MS && oSrc !== eSrc) || (diff <= SHORT_DEDUP_WINDOW_MS) || (diff <= BANK_MATCH_WINDOW_MS && kwMatch)) && diff < bestOtherDiff) {
          bestOther = o;
          bestOtherDiff = diff;
        }
      }
      if (bestOther) {
        const otherDraft = bestOther.drafts[0];
        const otherTitle = cleanDisplayNote(
          bestOther.item.merchant || otherDraft?.note || '',
          SOURCE_LABEL[effectiveChannelSource(bestOther.item)]?.label ?? '另一則',
        ).title;
        const otherCur = otherDraft?.currency ?? useSettings.getState().baseCurrency;
        const otherAmt = otherDraft ? ` ${formatMoney(toMinor(otherDraft.amount, otherCur), otherCur, { decimals: 0 })}` : '';
        e.dup = {
          level: 'strong',
          from: 'inbox',
          inboxId: bestOther.item.id,
          label: `${otherTitle}${otherAmt} 那筆（相隔 ${Math.round(bestOtherDiff / 1000)} 秒）`,
        };
      }
    }
  }
}

function isNoticeAmbiguous(item: InboxRaw): boolean {
  if (item.amount) return false;
  if (item.source !== 'notify' && item.source !== 'sms' && item.source !== 'email') return false;
  return extractPreferredNoticeAmount(item.text).ambiguous;
}

async function checkInboxFxRates(entries: InboxEntry[]): Promise<void> {
  const candidates = entries.filter((e) => e.drafts.length > 0 && !e.review);
  if (!candidates.length) return;
  const { baseCurrency, travelModeProjectId } = useSettings.getState();
  const [rows, travel] = await Promise.all([db.accounts.toArray(), travelModeProjectId ? db.projects.get(travelModeProjectId) : undefined]);
  const accounts = new Map(rows.map((a) => [a.id, a]));
  for (const e of candidates) {
    for (const d of e.drafts) {
      const acc = accounts.get(d.accountId);
      if (!acc || acc.archived || acc.deletedAt || acc.type === 'loan') {
        e.review = '找不到可用的付款帳戶，請確認或更改帳戶';
        break;
      }
      if (d.kind === 'transfer') {
        const to = d.toAccountId ? accounts.get(d.toAccountId) : undefined;
        if (!to || to.archived || to.deletedAt || to.type === 'loan' || to.id === acc.id) {
          e.review = '轉帳需要兩個不同且可用的帳戶，請確認';
          break;
        }
        if (to.currency !== acc.currency || (d.currency && d.currency !== acc.currency)) {
          e.review = '跨幣別轉帳需要在記帳面板輸入匯率';
          break;
        }
      }
      const cur = d.kind === 'transfer' ? acc.currency : travelDraftDefaults(d, travel, acc.currency, baseCurrency).currency;
      if (cur !== acc.currency) {
        const rate = await getRate(cur, acc.currency).catch(() => null);
        if (!rate) {
          e.review = `缺 ${cur}→${acc.currency} 匯率，需確認`;
          break;
        }
      }
      if (acc.currency !== baseCurrency) {
        const rate = await getRate(acc.currency, baseCurrency).catch(() => null);
        if (!rate) {
          e.review = `缺 ${acc.currency}→${baseCurrency} 匯率，需確認`;
          break;
        }
      }
    }
  }
}

const TEMPLATE_HISTORY_KEY = 'inbox.templateHistory';
type StoredTemplateRecord = TemplateParseRecord & { itemId?: number };

function analyzeNoticeTemplateAndDrift(
  item: InboxRaw,
  today: string,
  history: StoredTemplateRecord[],
): { driftWarning?: string; refundReview?: string } {
  if (!item.text || (item.source === 'applepay' && item.amount)) return {};
  const date = itemDate(item, today);
  const refYear = Number(date.slice(0, 4)) || undefined;
  const tpl = parseSourceTemplate(item.text, {
    hintSource: inferHintSource(item),
    referenceYear: refYear,
  });

  let refundReview: string | undefined;
  if (
    tpl.refundStatus === 'cancelled' ||
    /退款取消|取消退款|退刷取消|退貨取消|退款失敗|退刷失敗|退款撤銷|撤銷退款|退款撤回/.test(item.text)
  ) {
    refundReview = '退款已取消，請確認是否需要記帳';
  } else if (tpl.refundStatus === 'pending' || isNonCompletedRefund(item.text)) {
    refundReview = '退款處理中，尚未入帳，請確認後再記帳';
  } else if (isFutureScheduledIncome(item.text)) {
    refundReview = '預計入帳通知，尚未實際入帳，請確認後再記帳';
  }

  let driftWarning: string | undefined;
  if (tpl.templateId !== 'unknown') {
    const isOtpOrNonTx = !tpl.matched && (/驗證碼|動態密碼|\bOTP\b/i.test(item.text) || !TXN_WORDS.test(item.text));
    if (!isOtpOrNonTx) {
      if (!history.some((h) => h.itemId === item.id && h.templateId === tpl.templateId)) {
        history.push({ templateId: tpl.templateId, matched: tpl.matched, ts: Date.now(), itemId: item.id });
      }
      const drift = detectTemplateDrift(history.slice(-60), { templateId: tpl.templateId });
      if (drift.drifted) {
        driftWarning = drift.reason;
      }
    }
  }

  return { driftWarning, refundReview };
}

async function attachDecisionContext(
  entries: InboxEntry[],
  ctx: Ctx,
  opts: { persist: boolean },
): Promise<void> {
  const existingMap = new Map<string, AutoDecision>();
  if (opts.persist) {
    const itemIds = [...new Set(entries.filter((e) => e.item.id > 0).map((e) => String(e.item.id)))];
    if (itemIds.length) {
      const existingRows = await db.auto_decisions.where('inboxItemId').anyOf(itemIds).toArray().catch(() => []);
      for (const row of existingRows) {
        if (row.inboxItemId && !existingMap.has(row.inboxItemId)) existingMap.set(row.inboxItemId, row);
      }
    }
  }
  const exposureIds = new Set<string>();
  let wroteNew = 0;
  for (const e of entries) {
    const d = e.drafts[0];
    const tpl = e.item.text
      ? parseSourceTemplate(e.item.text, { hintSource: inferHintSource(e.item) })
      : undefined;
    const evalInput = buildInboxEvalInput(e.item, tpl, d);
    const rawText = evalInput.rawText;
    const evalSource = evalInput.source;
    const evalCard = evalInput.effectiveCard || undefined;
    const evalRes = await evaluateDraftContext({
      rawText,
      merchant: evalInput.cleanMerchant || undefined,
      kind: d?.kind,
      amount: d?.amount,
      source: evalSource,
      card: evalCard,
      currency: d?.currency ?? e.item.currency ?? undefined,
      projectId: evalInput.projectId,
    }).catch(() => null);

    if (evalRes) {
      delete e.secondCandidate;
      delete e.shadowMatch;
      e.confidence = evalRes.confidence;
      e.decisionReasons = evalRes.reasons;
      e.merchantAlias = evalRes.merchantAlias.alias || undefined;
      if (evalRes.secondCandidate) {
        const sc = evalRes.secondCandidate.rule;
        const catName = sc.categoryId ? ctx.categories.find((c) => c.id === sc.categoryId)?.name : undefined;
        const accName = sc.accountId ? ctx.accounts.find((a) => a.id === sc.accountId)?.name : undefined;
        e.secondCandidate = {
          label: sc.noteTemplate || catName || accName || sc.name || sc.rawKeyword || sc.merchantAlias || '備選建議',
          categoryId: sc.categoryId,
          accountId: sc.accountId,
          ruleId: sc.id,
        };
      }
      if (evalRes.shadowPredictions.length > 0) {
        const sp = evalRes.shadowPredictions[0].rule;
        const catName = sp.categoryId ? ctx.categories.find((c) => c.id === sp.categoryId)?.name : undefined;
        const accName = sp.accountId ? ctx.accounts.find((a) => a.id === sp.accountId)?.name : undefined;
        e.shadowMatch = {
          ruleId: sp.id,
          categoryId: sp.categoryId,
          accountId: sp.accountId,
          renameNote: sp.noteTemplate,
          label: sp.noteTemplate || catName || accName || sp.name || sp.rawKeyword || sp.merchantAlias || '觀察期規則',
        };
        if (!evalRes.primary) {
          e.review = e.review || '觀察期規則建議，請確認後入帳';
        }
      }
    }

    if (opts.persist) {
      const candidates: AutoDecisionCandidate[] = [];
      if (evalRes?.primary) {
        candidates.push({
          ruleId: evalRes.primary.rule.id,
          categoryId: evalRes.primary.rule.categoryId,
          accountId: evalRes.primary.rule.accountId,
          score: evalRes.primary.score,
          confidence: evalRes.confidence,
          source: 'primary',
          reason: evalRes.primary.reasons.join(', '),
        });
      }
      if (evalRes?.secondCandidate) {
        candidates.push({
          ruleId: evalRes.secondCandidate.rule.id,
          categoryId: evalRes.secondCandidate.rule.categoryId,
          accountId: evalRes.secondCandidate.rule.accountId,
          score: evalRes.secondCandidate.score,
          source: 'second_candidate',
          reason: evalRes.secondCandidate.reasons.join(', '),
        });
      }
      for (const sp of evalRes?.shadowPredictions ?? []) {
        candidates.push({
          ruleId: sp.rule.id,
          categoryId: sp.rule.categoryId,
          accountId: sp.rule.accountId,
          score: sp.score,
          source: 'shadow',
          reason: sp.reasons.join(', '),
        });
      }

      const existingDec = e.item.id > 0 ? existingMap.get(String(e.item.id)) : undefined;
      if (existingDec?.txId || existingDec?.completedAt) {
        e.decisionId = existingDec.id;
        continue;
      }

      const appliedRuleIds = e.drafts.map((draft) => draft.appliedRuleIds ?? {});
      const matchedAccountRuleId = appliedRuleIds[0]?.account;
      const matchedCategoryRuleId = appliedRuleIds[0]?.category;
      const nextDisposition = evaluateInboxAutoBook(e, useSettings.getState().inbox);
      const nextConfidenceLevel = evalRes?.confidence ?? 'low';
      const nextChosen = d ? {
        type: d.kind === 'transfer' ? undefined : d.kind,
        categoryId: d.categoryId,
        accountId: d.accountId,
        amountMinor: d.amount ? toMinor(d.amount, d.currency ?? 'TWD') : undefined,
        currency: d.currency ?? undefined,
        date: d.date,
        merchant: e.item.merchant || d.note,
      } : undefined;
      if (existingDec) {
        const unchanged =
          existingDec.outcome === 'review'
          && existingDec.matchedRuleId === matchedCategoryRuleId
          && existingDec.matchedAccountRuleId === matchedAccountRuleId
          && existingDec.confidenceLevel === nextConfidenceLevel
          && existingDec.duplicateOfTxId === e.dup?.txId
          && Boolean(existingDec.duplicateSuggested) === (e.dup?.level === 'strong')
          && JSON.stringify(existingDec.inboxDisposition ?? null) === JSON.stringify(nextDisposition)
          && JSON.stringify(existingDec.appliedRuleIds ?? []) === JSON.stringify(appliedRuleIds)
          && JSON.stringify(existingDec.chosen ?? null) === JSON.stringify(nextChosen ?? null);
        if (unchanged) {
          e.decisionId = existingDec.id;
          for (const draft of e.drafts) {
            draft.decisionId = existingDec.id;
          }
          continue;
        }
      }
      const dec = await recordDecision({
        id: existingDec?.id,
        source: evalSource,
        sourceEventId: e.item.source_event_id ?? undefined,
        inboxItemId: String(e.item.id),
        outcome: 'review',
        duplicateSuggested: e.dup?.level === 'strong',
        parserVersion: tpl && tpl.templateId !== 'unknown' ? `${tpl.templateId}@${tpl.templateVersion}` : TEMPLATE_VERSION,
        rawText,
        matchedRuleId: matchedCategoryRuleId,
        matchedAccountRuleId,
        appliedRuleIds,
        inboxDisposition: nextDisposition,
        confidence: evalRes?.primary ? Math.min(1, evalRes.primary.score / 100) : 0.3,
        confidenceLevel: nextConfidenceLevel,
        candidates: candidates.length ? candidates : undefined,
        chosen: nextChosen,
        duplicateOfTxId: e.dup?.txId,
        skipPrune: true,
      }).catch(() => null);

      if (dec) {
        e.decisionId = dec.id;
        for (const draft of e.drafts) {
          draft.decisionId = dec.id;
        }
        if (!existingDec) {
          wroteNew += 1;
          for (const ruleId of appliedRuleIds.flatMap((fields) => Object.values(fields))) {
            if (ruleId) exposureIds.add(ruleId);
          }
        }
      }
    }
  }
  if (opts.persist && exposureIds.size) {
    await Promise.all([...exposureIds].map((ruleId) => recordRuleExposure(ruleId, { shown: true }).catch(() => undefined)));
  }
  if (opts.persist && wroteNew > 0) {
    void pruneDecisions().catch(() => undefined);
  }
}

async function prepareInboxEntries(
  items: InboxRaw[],
  ctx: Ctx,
  fallback: string,
  recordHistory: boolean,
  opts?: { deferAi?: boolean },
): Promise<InboxEntry[]> {
  const config = useSettings.getState().inbox;
  const { whitelist = [], blacklist = [] } = config;
  const stored = await db.meta.get(TEMPLATE_HISTORY_KEY).catch(() => undefined);
  const history: StoredTemplateRecord[] = Array.isArray(stored?.value) ? [...stored.value] : [];
  const historySize = history.length;
  const metaList = items.map((item) => {
    if (!item.merge_with_id && isBlockedInboxNotice(item, config)) {
      return { item, blocked: true as const, driftWarning: undefined, refundReview: undefined };
    }
    const { driftWarning, refundReview } = analyzeNoticeTemplateAndDrift(item, ctx.today, history);
    return { item, blocked: false as const, driftWarning, refundReview };
  });
  const entries = await Promise.all(
    metaList.map(async (m): Promise<InboxEntry> => {
      if (m.blocked) {
        return { item: m.item, drafts: [], noticeVerdict: { trust: 'drop', reason: '通知符合黑名單' } };
      }
      const drafts = await draftsFromItem(m.item, ctx, fallback, { deferAi: opts?.deferAi }).catch(() => []);
      const noticeVerdict = judgeNotice(m.item, drafts.length > 0 || Boolean(m.refundReview), whitelist, blacklist);
      const review = (noticeVerdict.trust === 'review' ? noticeVerdict.reason : undefined) || m.refundReview || m.driftWarning;
      return { item: m.item, drafts, noticeVerdict, review, driftWarning: m.driftWarning, ambiguous: isNoticeAmbiguous(m.item) };
    }),
  );
  if (recordHistory && history.length !== historySize) {
    await db.meta.put({ key: TEMPLATE_HISTORY_KEY, value: history.slice(-60) }).catch(() => undefined);
  }
  const eligible = entries.filter((e) => e.noticeVerdict?.trust !== 'drop' || e.item.merge_with_id);
  await checkInboxReviewContext(eligible, ctx.today);
  return entries;
}

async function checkInboxReviewContext(entries: InboxEntry[], today: string): Promise<void> {
  await checkInboxFxRates(entries).catch(() => undefined);
  await matchInboxDebts(entries).catch(() => undefined);
  await matchInboxRefunds(entries).catch(() => undefined);
  await markDuplicates(entries, today).catch(() => undefined);
}

let inflightLoad: Promise<InboxEntry[]> | null = null;
let lastSyncedBlockFingerprint = '';

/** 將使用者的封鎖規則（blacklist + blockRules）同步至後端，讓捷徑／Email 收件端直接擋掉推播。 */
export async function syncInboxBlockRulesToServer(
  config: Pick<InboxSettings, 'blacklist' | 'blockRules'> = useSettings.getState().inbox,
  force = false,
): Promise<void> {
  if (!AUTH_ENABLED || !useAuth.getState().user) return;
  const payload = {
    blacklist: config.blacklist ?? [],
    block_rules: (config.blockRules ?? []).map((r) => ({ field: r.field, value: r.value })),
  };
  const fp = JSON.stringify(payload);
  if (!force && fp === lastSyncedBlockFingerprint) return;
  try {
    await api('/inbox/block-rules', { method: 'PUT', body: payload });
    lastSyncedBlockFingerprint = fp;
  } catch {
    // 離線或未連線時靜默略過，下次載入收件匣再補同步
  }
}

/** 批次執行收件匣 AI 分類與標題精簡（不阻塞首次渲染；也可供自動入帳前重用同批 in-flight 請求） */
export async function enrichInboxEntriesWithAi(
  entries: InboxEntry[],
  ctx: Ctx,
  opts?: { emit?: boolean; database?: typeof db; cacheEpoch?: number },
): Promise<boolean> {
  if (!entries.length || !useSettings.getState().inbox.aiAutoParse) return false;
  const aiMod = await import('./ai').catch(() => null);
  if (!aiMod?.aiEnabledLocally?.()) return false;
  const catTargets: Array<{ entry: InboxEntry; draftIdx: number; note: string; kind: 'expense' | 'income'; hour: number; mealBand: string }> = [];
  const titleTargets: Array<{ entry: InboxEntry; draftIdx: number; note: string; category?: string; kind: 'expense' | 'income'; hour: number }> = [];
  const opinionTargets: Array<{ entry: InboxEntry; index: number }> = [];
  const catNameById = new Map(ctx.categories.map((c) => [c.id, c.name]));

  for (const entry of entries) {
    if ((entry.review || entry.ambiguous || !entry.drafts.length) && opinionTargets.length < 20) {
      opinionTargets.push({ entry, index: opinionTargets.length });
    }
    const evMs = itemEventMs(entry.item);
    const hour = evMs !== undefined ? new Date(evMs).getHours() : new Date().getHours();
    const mealBand = hour >= 5 && hour < 11 ? 'b' : hour >= 11 && hour < 16 ? 'l' : 'd';
    for (let i = 0; i < entry.drafts.length; i++) {
      const d = entry.drafts[i];
      if (d.kind === 'transfer') continue;
      const kind = d.kind === 'income' ? 'income' : 'expense';
      if (
        d.categorySource === 'default'
        && (d.categoryId === 'exp-other_exp' || d.categoryId === 'inc-other_inc')
        && d.note.trim().length >= 2
      ) {
        catTargets.push({ entry, draftIdx: i, note: d.note, kind, hour, mealBand });
      }
      if (!d.appliedRuleIds?.note && needsAiTitleSimplify(d.note)) {
        titleTargets.push({ entry, draftIdx: i, note: d.note, category: d.categoryId ? catNameById.get(d.categoryId) : undefined, kind, hour });
      }
    }
  }
  if (!catTargets.length && !titleTargets.length && !opinionTargets.length) return false;

  const patchMap = new Map<string, InboxAiPatch>();
  const getPatch = (entry: InboxEntry, draftIdx: number): InboxAiPatch => {
    const k = `${entry.item.id}:${draftIdx}`;
    let p = patchMap.get(k);
    if (!p) {
      p = { itemId: entry.item.id, draftIdx };
      patchMap.set(k, p);
    }
    return p;
  };
  let changed = false;
  const tasks: Promise<void>[] = [];

  if (catTargets.length && (aiMod.aiCategorizeNotesWithStatus || aiMod.aiCategorizeNotes)) {
    const groups = new Map<string, typeof catTargets>();
    for (const t of catTargets) {
      const gk = `${t.kind}:${t.mealBand}`;
      const list = groups.get(gk);
      if (list) list.push(t);
      else groups.set(gk, [t]);
    }
    for (const group of groups.values()) {
      const kind = group[0].kind;
      const candidates = ctx.categories.filter((c) => c.kind === kind && c.name !== '其他');
      if (!candidates.length) continue;
      tasks.push((async () => {
        const res = aiMod.aiCategorizeNotesWithStatus
          ? await aiMod.aiCategorizeNotesWithStatus(group.map((t) => t.note), candidates.map((c) => c.name), kind, group[0].hour)
          : { map: await aiMod.aiCategorizeNotes(group.map((t) => t.note), candidates.map((c) => c.name), kind, group[0].hour), degraded: false };
        for (const [k, catName] of res.map) {
          const target = group[k];
          const hit = candidates.find((c) => c.name === catName);
          if (!target || !hit) continue;
          const d = target.entry.drafts[target.draftIdx];
          const nextPending = d.aiPending ? { ...d.aiPending, needCategory: false } : undefined;
          const cleanedPending = nextPending && (nextPending.needCategory || nextPending.needTitle) ? nextPending : undefined;
          target.entry.drafts[target.draftIdx] = { ...d, categoryId: hit.id, categorySource: 'memory', aiPending: cleanedPending };
          const patch = getPatch(target.entry, target.draftIdx);
          patch.categoryId = hit.id;
          patch.categorySource = 'memory';
          patch.clearAiCategoryPending = true;
          changed = true;
        }
        if (res.degraded) {
          for (let k = 0; k < group.length; k++) {
            if (res.map.has(k)) continue;
            const target = group[k];
            const d = target.entry.drafts[target.draftIdx];
            const nextPending = { ...d.aiPending, needCategory: true, eventHour: target.hour };
            target.entry.drafts[target.draftIdx] = { ...d, aiPending: nextPending };
            getPatch(target.entry, target.draftIdx).aiPending = nextPending;
          }
        }
      })().catch(() => undefined));
    }
  }

  if (titleTargets.length && (aiMod.aiSimplifyTitlesWithStatus || aiMod.aiSimplifyTitles)) {
    tasks.push((async () => {
      const res = aiMod.aiSimplifyTitlesWithStatus
        ? await aiMod.aiSimplifyTitlesWithStatus(titleTargets.map(({ note, category, kind }) => ({ note, category, kind })))
        : { map: await aiMod.aiSimplifyTitles(titleTargets.map(({ note, category, kind }) => ({ note, category, kind }))), degraded: false };
      for (const [k, nextTitle] of res.map) {
        const target = titleTargets[k];
        if (!target || !nextTitle) continue;
        const d = target.entry.drafts[target.draftIdx];
        if (d.note === nextTitle) continue;
        const nextPending = d.aiPending ? { ...d.aiPending, needTitle: false } : undefined;
        const cleanedPending = nextPending && (nextPending.needCategory || nextPending.needTitle) ? nextPending : undefined;
        target.entry.drafts[target.draftIdx] = { ...d, note: nextTitle, aiPending: cleanedPending };
        const patch = getPatch(target.entry, target.draftIdx);
        patch.note = nextTitle;
        patch.clearAiTitlePending = true;
        changed = true;
      }
      if (res.degraded) {
        for (let k = 0; k < titleTargets.length; k++) {
          if (res.map.has(k)) continue;
          const target = titleTargets[k];
          const d = target.entry.drafts[target.draftIdx];
          const nextPending = { ...d.aiPending, needTitle: true, eventHour: target.hour };
          target.entry.drafts[target.draftIdx] = { ...d, aiPending: nextPending };
          getPatch(target.entry, target.draftIdx).aiPending = nextPending;
        }
      }
    })().catch(() => undefined));
  }

  if (opinionTargets.length && opts?.emit && 'aiInboxOpinions' in aiMod && typeof aiMod.aiInboxOpinions === 'function') {
    tasks.push((async () => {
      const opinionMap = await aiMod.aiInboxOpinions(
        opinionTargets.map(({ entry, index }) => ({
          index,
          text: entry.item.text || '',
          merchant: entry.item.merchant || '',
          rule_reason: entry.review || (entry.ambiguous ? '金額或折抵不明確' : '無法辨識金額'),
          rule_amount: entry.drafts[0]?.amount,
          rule_kind: entry.drafts[0]?.kind,
        })),
      );
      for (const { entry, index } of opinionTargets) {
        const op = opinionMap.get(index);
        if (!op || !op.reason) continue;
        // 安全底線：AI 只融合單一第一意見的文字說明，絕不解除硬性 review/ambiguous/dup 鎖
        const unified = { verdict: op.verdict, reason: op.reason, confidence: op.confidence };
        entry.unifiedOpinion = unified;
        const patch = getPatch(entry, 0);
        patch.unifiedOpinion = unified;
        if (op.verdict !== 'book') {
          entry.review = op.reason;
          patch.review = op.reason;
        }
      }
    })().catch(() => undefined));
  }

  await Promise.all(tasks);
  const patches = [...patchMap.values()];
  if (opts?.emit && patches.length) {
    const targetDb = opts.database ?? db;
    if (targetDb === db && (opts.cacheEpoch === undefined || opts.cacheEpoch === entriesCacheEpoch)) {
      const byItem = new Map<number, InboxAiPatch[]>();
      for (const p of patches) {
        const list = byItem.get(p.itemId);
        if (list) list.push(p);
        else byItem.set(p.itemId, [p]);
      }
      void targetDb.meta.where('key').equals(INBOX_ENTRIES_CACHE).modify((row) => {
        if (!Array.isArray(row.value)) return;
        row.value = (row.value as InboxEntry[]).map((entry) => {
          const itemPatches = byItem.get(entry.item.id);
          if (!itemPatches) return entry;
          const drafts = [...entry.drafts];
          let review = entry.review;
          let unifiedOpinion = entry.unifiedOpinion;
          for (const p of itemPatches) {
            if (p.unifiedOpinion) unifiedOpinion = p.unifiedOpinion;
            if (p.review) review = p.review;
            const cur = drafts[p.draftIdx];
            if (!cur) continue;
            let nextPending = p.aiPending ? { ...cur.aiPending, ...p.aiPending } : (cur.aiPending ? { ...cur.aiPending } : undefined);
            if (nextPending && p.clearAiCategoryPending) nextPending.needCategory = false;
            if (nextPending && p.clearAiTitlePending) nextPending.needTitle = false;
            if (nextPending && !nextPending.needCategory && !nextPending.needTitle) nextPending = undefined;
            drafts[p.draftIdx] = {
              ...cur,
              ...(p.categoryId ? { categoryId: p.categoryId, categorySource: p.categorySource ?? 'memory' } : {}),
              ...(p.note ? { note: p.note } : {}),
              aiPending: nextPending,
            };
          }
          return { ...entry, drafts, review, unifiedOpinion };
        });
      }).catch(() => undefined);
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent<InboxAiPatch[]>('aster:inbox-ai-updated', { detail: patches }));
    }
  }
  return changed;
}

export async function loadInbox(): Promise<InboxEntry[]> {
  if (inflightLoad) return inflightLoad;
  inflightLoad = (async () => {
    const database = db;
    const config = useSettings.getState().inbox;
    void syncInboxBlockRulesToServer(config);
    const [items, ctx, fallback] = await Promise.all([fetchInbox(), parseContext(), fallbackAccount()]);
    const out: InboxEntry[] = [];
    const dropped: InboxEntry[] = [];
    for (const entry of await prepareInboxEntries(items, ctx, fallback, true, { deferAi: true })) {
      const decision = evaluateInboxAutoBook(entry, config);
      if (decision.action !== 'skip') {
        out.push(entry);
        continue;
      }
      const { item } = entry;
      dropped.push({ ...entry, drafts: [], review: '已忽略，但通知尚未清除，請重新整理或略過' });
      await recordDecision({
        source: item.source,
        sourceEventId: item.source_event_id ?? undefined,
        inboxItemId: String(item.id),
        outcome: 'skipped_non_tx',
        inboxDisposition: decision,
        parserVersion: TEMPLATE_VERSION,
        rawText: [item.merchant, item.text].filter(Boolean).join('\n'),
        skipPrune: true,
      }).catch(() => undefined);
    }
    if (dropped.length) {
      try { await ackInbox(dropped.map((e) => e.item.id)); }
      catch { out.push(...dropped); }
    }
    const cacheEpoch = entriesCacheEpoch;
    await attachDecisionContext(out.filter((e) => e.noticeVerdict?.trust !== 'drop'), ctx, { persist: true }).catch(() => undefined);
    void updateChannelHealth(out).catch(() => undefined);
    if (db === database && entriesCacheEpoch === cacheEpoch && out.length > 0) {
      const attentionCount = out.filter(isAttentionSnapshotEntry).length;
      void database.meta.put({ key: INBOX_ENTRIES_CACHE, value: out }).catch(() => undefined);
      void database.meta.where('key').equals(INBOX_PENDING_SNAPSHOT).modify((row) => {
        const snapshot = row.value as InboxPendingSnapshot;
        row.value = { ...snapshot, ids: out.map((e) => e.item.id), attentionCount };
      }).catch(() => undefined);
    }
    if (out.length > 0) {
      void enrichInboxEntriesWithAi(structuredClone(out), ctx, { emit: true, database, cacheEpoch }).catch(() => undefined);
    }
    return out;
  })().finally(() => {
    inflightLoad = null;
  });
  return inflightLoad;
}


interface ChannelHealthRecord {
  lastSeenAt: number;
  unparsed: number;
  lastCheckedAt: number;
}

const CHANNEL_SILENT_MS = 14 * 86_400_000;
const MONITORED_SOURCES = new Set(['notify', 'email', 'applepay']);

export async function getChannelHealthSummary(
  opts: {
    hasShortcutTokens?: boolean;
    emailBinding?: EmailForwardBinding | null;
    hasEinvoice?: boolean;
  } = {},
  nowMs = Date.now(),
): Promise<ChannelHealthSummaryItem[]> {
  const [healthRow, tplRow] = await Promise.all([
    db.meta.get('inbox.channelHealth').catch(() => undefined),
    db.meta.get(TEMPLATE_HISTORY_KEY).catch(() => undefined),
  ]);
  const map = (healthRow?.value as Record<string, ChannelHealthRecord> | undefined) ?? {};
  const history: StoredTemplateRecord[] = Array.isArray(tplRow?.value) ? tplRow.value : [];
  const driftedTemplates: string[] = [];
  for (const tid of new Set(history.map((h) => h.templateId))) {
    if (tid === 'unknown') continue;
    if (detectTemplateDrift(history, { templateId: tid }).drifted) {
      driftedTemplates.push(tid);
    }
  }

  const emailLast = opts.emailBinding?.last_received_at
    ? Date.parse(opts.emailBinding.last_received_at)
    : null;

  const specs: Array<{
    source: ChannelHealthSummaryItem['source'];
    label: string;
    configured: boolean;
    lastSeenAt: number | null;
    unparsedCount: number;
    drifted: string[];
  }> = [
    {
      source: 'applepay',
      label: 'Apple Pay 感應',
      configured: Boolean(opts.hasShortcutTokens || map.applepay?.lastSeenAt),
      lastSeenAt: map.applepay?.lastSeenAt || null,
      unparsedCount: map.applepay?.unparsed ?? 0,
      drifted: [],
    },
    {
      source: 'notify',
      label: '銀行／支付通知',
      configured: Boolean(opts.hasShortcutTokens || map.notify?.lastSeenAt),
      lastSeenAt: map.notify?.lastSeenAt || null,
      unparsedCount: map.notify?.unparsed ?? 0,
      drifted: driftedTemplates,
    },
    {
      source: 'email',
      label: 'Email 自動轉寄',
      configured: Boolean(opts.emailBinding?.status === 'verified' || map.email?.lastSeenAt),
      lastSeenAt: Math.max(map.email?.lastSeenAt ?? 0, emailLast && !Number.isNaN(emailLast) ? emailLast : 0) || null,
      unparsedCount: map.email?.unparsed ?? 0,
      drifted: [],
    },
    {
      source: 'einvoice',
      label: '電子發票載具',
      configured: Boolean(opts.hasEinvoice),
      lastSeenAt: map.einvoice?.lastSeenAt || null,
      unparsedCount: map.einvoice?.unparsed ?? 0,
      drifted: [],
    },
  ];

  return specs.map((sp) => {
    const daysSilent = sp.lastSeenAt ? Math.max(0, Math.floor((nowMs - sp.lastSeenAt) / 86_400_000)) : null;
    const isSilent = daysSilent !== null && daysSilent >= 14;
    const hasParseIssue = sp.unparsedCount >= 2 || sp.drifted.length > 0;
    const status: ChannelHealthSummaryItem['status'] = !sp.configured
      ? 'idle'
      : isSilent || hasParseIssue
        ? 'warn'
        : 'healthy';

    const parts: string[] = [];
    if (!sp.configured) {
      parts.push('尚未設定');
    } else if (daysSilent === null) {
      parts.push('已設定 · 尚無進帳紀錄');
    } else if (daysSilent === 0) {
      parts.push('最後收到：今天');
    } else if (isSilent) {
      parts.push(`已 ${daysSilent} 天未收到通知（可能中斷）`);
    } else {
      parts.push(`最後收到：${daysSilent} 天前`);
    }
    if (sp.unparsedCount > 0) parts.push(`近期 ${sp.unparsedCount} 則無法解析`);
    if (sp.drifted.length > 0) parts.push(`格式異動：${sp.drifted.join('、')}`);

    return {
      source: sp.source,
      label: sp.label,
      configured: sp.configured,
      status,
      lastSeenAt: sp.lastSeenAt,
      daysSilent,
      unparsedCount: sp.unparsedCount,
      driftedTemplates: sp.drifted,
      detail: parts.join(' · '),
    };
  });
}

/** Wallet 捷徑也可能以 notify 送出，依欄位辨識實際通道。 */
export function effectiveChannelSource(item: Pick<InboxRaw, 'source' | 'amount' | 'merchant' | 'text'>): InboxRaw['source'] {
  if (item.source === 'applepay') return 'applepay';
  if (item.source === 'notify' && item.amount.trim().length > 0 && item.merchant.trim().length > 0 && !item.text.trim()) {
    return 'applepay';
  }
  return item.source;
}

async function updateChannelHealth(entries: InboxEntry[], nowMs = Date.now()): Promise<void> {
  if (!entries.length) return;
  const row = await db.meta.get('inbox.channelHealth').catch(() => undefined);
  const map: Record<string, ChannelHealthRecord> = { ...((row?.value as Record<string, ChannelHealthRecord>) ?? {}) };
  const batchUnparsed: Record<string, number> = {};
  for (const e of entries) {
    const src = effectiveChannelSource(e.item);
    if (!MONITORED_SOURCES.has(src)) continue;
    const evMs = itemEventMs(e.item) ?? nowMs;
    const prev = map[src] ?? { lastSeenAt: 0, unparsed: 0, lastCheckedAt: nowMs };
    map[src] = {
      lastSeenAt: Math.max(prev.lastSeenAt, evMs),
      unparsed: prev.unparsed,
      lastCheckedAt: nowMs,
    };
    if (!e.drafts.length || e.driftWarning) {
      batchUnparsed[src] = (batchUnparsed[src] ?? 0) + 1;
    }
  }
  for (const [src, rec] of Object.entries(map)) {
    if (batchUnparsed[src] !== undefined) rec.unparsed = batchUnparsed[src];
    else if (entries.some((e) => effectiveChannelSource(e.item) === src && e.drafts.length > 0 && !e.driftWarning)) rec.unparsed = 0;
  }
  await db.meta.put({ key: 'inbox.channelHealth', value: map }).catch(() => undefined);
}

export async function getChannelHealthAlerts(nowMs = Date.now()): Promise<ChannelHealthAlert[]> {
  const row = await db.meta.get('inbox.channelHealth').catch(() => undefined);
  const map = (row?.value as Record<string, ChannelHealthRecord> | undefined) ?? {};
  const alerts: ChannelHealthAlert[] = [];
  for (const [src, rec] of Object.entries(map)) {
    if (!MONITORED_SOURCES.has(src)) continue;
    const label = SOURCE_LABEL[src as InboxRaw['source']]?.label ?? src;
    if (rec.lastSeenAt > 0 && nowMs - rec.lastSeenAt >= CHANNEL_SILENT_MS) {
      const days = Math.floor((nowMs - rec.lastSeenAt) / 86_400_000);
      alerts.push({
        source: src,
        label,
        kind: 'silent',
        message: `${label} 已 ${days} 天沒有新通知進來，自動化或轉寄設定可能已中斷`,
      });
    }
    if (rec.unparsed >= 2) {
      alerts.push({
        source: src,
        label,
        kind: 'parse_fail',
        message: `${label} 近期有 ${rec.unparsed} 則通知無法解析或格式異動`,
      });
    }
  }
  return alerts;
}

/**
 * 給操作助手預覽用的收件匣：和 loadInbox 一樣解析、標重複，但「唯讀」——
 * 不認領刪除任何項目（包括 LINE 雜訊），因為預覽不該改動伺服器狀態；真的執行時才走 bookInboxEntries／ackInbox。
 * 短時間內重複呼叫（同一份計畫反覆預覽）用快取，避免一直打伺服器。
 */
let roCache: { at: number; dbName: string; policy: string; entries: InboxEntry[] } | null = null;
export async function loadInboxReadOnly(): Promise<InboxEntry[]> {
  if (!AUTH_ENABLED) return [];
  void syncInboxBlockRulesToServer(useSettings.getState().inbox);
  const policy = JSON.stringify(useSettings.getState().inbox);
  if (roCache && roCache.dbName === db.name && roCache.policy === policy && Date.now() - roCache.at < 30_000) return structuredClone(roCache.entries);
  const [items, ctx, fallback] = await Promise.all([fetchInbox(), parseContext(), fallbackAccount()]);
  const out = (await prepareInboxEntries(items, ctx, fallback, false, { deferAi: true }))
    .filter((e) => e.noticeVerdict?.trust !== 'drop' || e.item.merge_with_id);
  await attachDecisionContext(out, ctx, { persist: false }).catch(() => undefined);
  roCache = { at: Date.now(), dbName: db.name, policy, entries: structuredClone(out) };
  return out;
}
/** 執行過收件匣操作後清掉唯讀快取，下次預覽重新抓 */
export function invalidateInboxReadOnly(): void { roCache = null; }

type MergePair = { first: InboxEntry; second: InboxEntry; chosen: ResolvedDraft };

/** 固定以較小的通知 ID 作為帳目來源，有較明確的付款帳戶時借用另一則草稿。 */
export function getPendingInboxPair(
  entry: InboxEntry, other: InboxEntry | undefined, draftCurrency: (draft: ResolvedDraft) => string,
): MergePair | undefined {
  if (!other || entry.item.id === other.item.id) return;
  const paired = entry.item.merge_with_id === other.item.id && other.item.merge_with_id === entry.item.id;
  const suggested = entry.dup?.from === 'inbox' && entry.dup.inboxId === other.item.id;
  if (!paired && (!suggested || entry.item.merge_with_id || other.item.merge_with_id)) return;
  if (!paired && [entry, other].some((e) => e.ambiguous || e.matchedDebts?.length || e.matchedRefunds?.length)) return;
  const [first, second] = entry.item.id < other.item.id ? [entry, other] : [other, entry];
  const [a, b] = [first.drafts[0], second.drafts[0]];
  if (first.drafts.length !== 1 || second.drafts.length !== 1) return;
  if (a.kind !== b.kind || a.kind === 'transfer' || a.installmentPeriods || b.installmentPeriods) return;
  if (a.amount !== b.amount || draftCurrency(a) !== draftCurrency(b)) return;
  const rank = { default: 0, memory: 1, text: 2, rule: 3 };
  const chosen = rank[b.accountSource] > rank[a.accountSource] ? b : a;
  return { first, second, chosen };
}

async function addInboxNoticeDetails(t: Transaction, e: InboxEntry): Promise<void> {
  const merchant = (e.item.merchant || e.drafts[0]?.note || '').trim();
  const patch: Partial<typeof t> = {};
  if (merchant && (!t.merchant || /^(?:ECPAY|NEWEBPAY|LINEPAY|APPLE\.COM)/i.test(t.merchant))) {
    patch.merchant = merchant.slice(0, 60);
  }
  const extraParts: string[] = [];
  if (merchant && (!t.note || !t.note.includes(merchant))) extraParts.push(merchant);
  if (e.item.card && !isLineChat(e.item.card) && (!t.note || !t.note.includes(e.item.card))) extraParts.push(e.item.card);
  if (extraParts.length) {
    const joined = extraParts.join(' · ');
    patch.note = (t.note ? `${t.note} · ${joined}` : joined).slice(0, 200);
  }
  if (Object.keys(patch).length) {
    patch.updatedAt = Date.now();
    await db.transactions.update(t.id, patch);
  }
}

async function recordInboxMergeFeedback(e: InboxEntry, txId: string): Promise<void> {
  await recordFeedback({
    decisionId: e.decisionId,
    txId,
    signalType: 'merge_duplicate',
  }).catch(() => undefined);
}

/** 將待處理的兩則通知一起登記，帳目儲存成功後才一起清除。 */
export async function mergePendingInboxPair(entry: InboxEntry, other: InboxEntry, accountId?: string): Promise<{ ackPending: boolean }> {
  const { baseCurrency, travelModeProjectId } = useSettings.getState();
  const [accounts, travel] = await Promise.all([
    db.accounts.toArray(),
    travelModeProjectId ? db.projects.get(travelModeProjectId) : undefined,
  ]);
  const accountCurrencies = new Map(accounts.map((account) => [account.id, account.currency]));
  const draftCurrency = (draft: ResolvedDraft) =>
    travelDraftDefaults(draft, travel, accountCurrencies.get(draft.accountId) ?? baseCurrency, baseCurrency).currency;
  const pair = getPendingInboxPair(entry, other, draftCurrency);
  if (!pair) throw new Error('這兩則通知無法一起入帳，請重新核對金額與幣別');
  const { first, second, chosen } = pair;
  const sourceId = `inbox-${first.item.id}`;
  const txId = `${sourceId}-0`;
  const selected = accountId && accountId !== chosen.accountId ? withDraftAccount(chosen, accountId, 'text') : chosen;
  const draft = { ...selected, currency: draftCurrency(chosen), decisionId: first.decisionId };
  const result = await bookDrafts([draft], { sourceId, mergeWithId: second.item.id });
  const sourceItem = chosen === first.drafts[0] ? first.item : second.item;
  const timestamp = result.txIds.length ? alignedInboxTimestamp(sourceItem, draft.date) : undefined;
  await db.transaction('rw', db.transactions, async () => {
    if (timestamp !== undefined) await db.transactions.update(txId, { ts: timestamp });
    for (const notice of [first, second]) {
      const tx = await db.transactions.get(txId);
      if (!tx || tx.deletedAt) throw new Error('找不到已合併的帳目，請同步後再試');
      await addInboxNoticeDetails(tx, notice);
    }
  });
  await completeInboxDecision({
    itemId: first.item.id, source: first.item.source, decisionId: first.decisionId,
    outcome: 'merged', ledgerRefs: [{ kind: 'tx', id: txId }], bookedRuleIds: [draft.appliedRuleIds ?? {}],
  }).catch(() => undefined);
  await completeInboxDecision({
    itemId: second.item.id, source: second.item.source, decisionId: second.decisionId,
    outcome: 'merged_secondary', ledgerRefs: [{ kind: 'tx', id: txId }], bookedRuleIds: [],
  }).catch(() => undefined);
  invalidateInboxReadOnly();
  try {
    const cleared = await ackInbox([first.item.id, second.item.id]);
    if (cleared.includes(second.item.id)) await recordInboxMergeFeedback(second, txId);
    return { ackPending: false };
  } catch (err) {
    console.warn('[inbox] 合併已入帳，收件匣清除待重試', err);
    return { ackPending: true };
  }
}

/** 將通知補到已經入帳的帳目。 */
export async function mergeDuplicate(e: InboxEntry): Promise<boolean> {
  const id = e.dup?.from === 'ledger' ? e.dup.txId : e.dup?.inboxId ? `inbox-${e.dup.inboxId}-0` : undefined;
  const tx = id ? await db.transactions.get(id) : undefined;
  if (!tx || tx.deletedAt) throw new Error('請先將被比對的那筆通知入帳，再確認合併');
  await addInboxNoticeDetails(tx, e);
  learnCard(e.item.card, tx.accountId);
  await completeInboxDecision({
    itemId: e.item.id, source: e.item.source, decisionId: e.decisionId,
    outcome: 'merged', ledgerRefs: [{ kind: 'tx', id: tx.id }], bookedRuleIds: [],
  }).catch(() => undefined);
  await recordInboxMergeFeedback(e, tx.id);
  await ackInbox([e.item.id]);
  invalidateInboxReadOnly();
  return true;
}

/** 記住「這張卡 → 這個帳戶」（使用者已設定過的對應不會被自動覆蓋；LINE 聊天與支付轉發渠道不學習） */
export function learnCard(card: string | undefined, accountId: string | undefined, opts: { overwrite?: boolean } = {}) {
  if (!card || !accountId) return;
  if (!opts.overwrite && (/@/.test(card) || isLineChat(card) || isPaymentRelayCard(card))) return;
  const s = useSettings.getState();
  const existing = s.inbox.cardMap[card];
  if (existing && !opts.overwrite) return;
  if (existing === accountId) return;
  s.set('inbox', { ...s.inbox, cardMap: { ...s.inbox.cardMap, [card]: accountId } });
}

export async function matchInboxDebts(entries: InboxEntry[]): Promise<void> {
  for (const e of entries) delete e.matchedDebts;
  const targets = entries.filter((e) => e.drafts.length > 0 && e.drafts[0].kind === 'income' && e.drafts[0].amount > 0);
  if (!targets.length) return;
  const openDebts = (await db.debts.toArray()).filter((d) => !d.deletedAt && !d.settled && d.direction === 'they_owe_me');
  if (!openDebts.length) return;
  const [people, accounts] = await Promise.all([db.people.toArray(), db.accounts.toArray()]);
  const peopleMap = new Map(people.map((p) => [p.id, p]));
  const accountsMap = new Map(accounts.map((a) => [a.id, a]));

  for (const e of targets) {
    const d = e.drafts[0];
    const cur = (d.currency ?? accountsMap.get(d.accountId)?.currency ?? 'TWD').trim().toUpperCase();
    const amountMinor = toMinor(d.amount, cur);
    const minDate = addDays(d.date, -45);
    const maxDate = addDays(d.date, 45);
    const hintText = `${e.item.text ?? ''} ${e.item.merchant ?? ''} ${d.note ?? ''}`.toLowerCase();

    const matched: MatchedDebtCandidate[] = openDebts
      .filter((debt) => (
        debt.amountMinor === amountMinor
        && debt.currency.trim().toUpperCase() === cur
        && debt.date >= minDate
        && debt.date <= maxDate
      ))
      .map((debt) => ({
        debtId: debt.id,
        personId: debt.personId,
        personName: peopleMap.get(debt.personId)?.name ?? '朋友',
        amountMinor: debt.amountMinor,
        currency: debt.currency,
        date: debt.date,
        note: debt.note,
      }))
      .sort((a, b) => {
        const aHit = hintText.includes(a.personName.toLowerCase()) ? 1 : 0;
        const bHit = hintText.includes(b.personName.toLowerCase()) ? 1 : 0;
        if (aHit !== bHit) return bHit - aHit;
        return b.date.localeCompare(a.date);
      });

    if (matched.length > 0) {
      e.matchedDebts = matched;
      const names = [...new Set(matched.map((c) => c.personName))].join('、');
      e.review = e.review || `疑似朋友還款（${names}），請確認沖銷應收`;
    }
  }
}

export async function settleInboxEntryWithDebt(
  entry: InboxEntry,
  debtId: string,
  opts?: { accountId?: string },
): Promise<void> {
  const draft = entry.drafts[0];
  const accountId = opts?.accountId ?? draft?.accountId ?? await fallbackAccount();
  const date = draft?.date ?? itemDate(entry.item);
  const ts = itemEventMs(entry.item) ?? Date.now();
  const note = (draft?.note || entry.item.merchant || '').trim() || undefined;
  const settledId = await settleDebt(debtId, accountId, { date, ts, note, requireUnsettled: true });
  const settleTxId = (await db.debts.get(settledId))?.settleTransferId;
  await completeInboxDecision({
    itemId: entry.item.id, source: entry.item.source, decisionId: entry.decisionId, outcome: 'manual_booked',
    ledgerRefs: settleTxId ? [{ kind: 'tx', id: settleTxId }] : [],
  }).catch(() => undefined);
  if (entry.decisionId) {
    await recordFeedback({
      decisionId: entry.decisionId,
      ruleId: undefined,
      signalType: 'confirm_clean',
    }).catch(() => undefined);
  }
  const fromFallback = !opts?.accountId && (!draft || draft.accountSource === 'default');
  const fromDefaultDraft = Boolean(opts?.accountId && draft && opts.accountId === draft.accountId && draft.accountSource === 'default');
  if (accountId && !fromFallback && !fromDefaultDraft && !(entry.item.source === 'notify' && (isLineChat(entry.item.card) || isPaymentRelayCard(entry.item.card)))) {
    learnCard(entry.item.card, accountId);
  }
  await ackInbox([entry.item.id]);
  await db.meta.put({ key: `acked:inbox-${entry.item.id}`, value: true }).catch(() => undefined);
  invalidateInboxReadOnly();
}

const REFUND_SIGNAL_RE = /退款|退刷|刷退|退費|退貨|折讓|refund|credit\s*back|chargeback/i;

/** 收到退款通知時，自動尋找過去 60 天（無候選時放寬至 180 天）內同幣別、具店家或帳戶佐證的原消費，供一鍵沖銷原分類與帳戶 */
export async function matchInboxRefunds(entries: InboxEntry[]): Promise<void> {
  for (const e of entries) delete e.matchedRefunds;
  const targets = entries.filter((e) => {
    const d = e.drafts[0];
    if (!d || d.kind !== 'income' || d.amount <= 0) return false;
    if (d.categoryId === 'inc-salary') return false;
    if (isNonCompletedRefund(e.item.text)) return false;
    return REFUND_SIGNAL_RE.test(`${e.item.text} ${e.item.merchant} ${d.note}`) || d.categoryId === 'inc-refund';
  });
  if (!targets.length) return;

  const dates = targets.map((e) => e.drafts[0].date).sort();
  const minDate = addDays(dates[0], -180);
  const maxDate = addDays(dates[dates.length - 1], 1);
  const [recentTxs, allRefunds] = await Promise.all([
    db.transactions.where('date').between(minDate, maxDate, true, true).toArray(),
    db.transactions.where('date').aboveOrEqual(minDate).filter((t) => !t.deletedAt && t.type === 'income' && Boolean(t.refundOfTxId)).toArray(),
  ]);
  const refundedByOrig = new Map<string, number>();
  for (const rt of allRefunds) {
    if (!rt.refundOfTxId) continue;
    refundedByOrig.set(rt.refundOfTxId, (refundedByOrig.get(rt.refundOfTxId) ?? 0) + rt.amountMinor);
  }
  const expenses = recentTxs.filter(
    (t) => !t.deletedAt && t.type === 'expense' && !t.transferId && !t.stockTradeId && !t.dividendId,
  );
  if (!expenses.length) return;

  const accountsMap = new Map((await db.accounts.toArray()).map((a) => [a.id, a]));
  for (const e of targets) {
    const d = e.drafts[0];
    const cur = (d.currency ?? accountsMap.get(d.accountId)?.currency ?? 'TWD').trim().toUpperCase();
    const amountMinor = toMinor(d.amount, cur);
    const refundShop = normalizeShopWithAliases([e.item.merchant, d.note].filter(Boolean).join(' '));

    const collectCandidates = (windowDays: number) => {
      const eMinDate = addDays(d.date, -windowDays);
      const normalScored: Array<{ cand: MatchedRefundCandidate; score: number }> = [];
      const overScored: Array<{ cand: MatchedRefundCandidate; score: number; overMinor: number }> = [];

      for (const t of expenses) {
        if (t.date < eMinDate || t.date > d.date) continue;
        if (t.currency.trim().toUpperCase() !== cur) continue;
        const alreadyRefunded = refundedByOrig.get(t.id) ?? 0;
        const remainingMinor = t.amountMinor - alreadyRefunded;
        if (remainingMinor <= 0) continue;

        const txShop = normalizeShopWithAliases([t.merchant, t.note].filter(Boolean).join(' '));
        const shopMatch = Boolean(refundShop && txShop && (txShop.includes(refundShop) || refundShop.includes(txShop)));
        const sameAccount = t.accountId === d.accountId;

        if (amountMinor <= remainingMinor) {
          const exactAmt = amountMinor === remainingMinor;
          if (exactAmt) {
            // 純金額相符但無店家或帳戶佐證時不主動推薦，避免跨店誤配
            if (!shopMatch && !sameAccount) continue;
            const score = 50 + (shopMatch ? 40 : 0) + (sameAccount ? 15 : 0);
            normalScored.push({
              score,
              cand: {
                txId: t.id,
                date: t.date,
                merchant: t.merchant ?? '',
                note: t.note,
                amountMinor: t.amountMinor,
                currency: t.currency,
                accountId: t.accountId,
                categoryId: t.categoryId,
                projectId: t.projectId,
                matchKind: 'exact',
              },
            });
          } else {
            // 部分退款必須有明確商家吻合才推薦
            if (!shopMatch) continue;
            const score = 50 + (sameAccount ? 15 : 0);
            normalScored.push({
              score,
              cand: {
                txId: t.id,
                date: t.date,
                merchant: t.merchant ?? '',
                note: t.note,
                amountMinor: t.amountMinor,
                currency: t.currency,
                accountId: t.accountId,
                categoryId: t.categoryId,
                projectId: t.projectId,
                matchKind: 'partial',
              },
            });
          }
        } else if (shopMatch && (amountMinor - remainingMinor) <= Math.max(remainingMinor * 0.25, 50000)) {
          const overAmountMinor = amountMinor - remainingMinor;
          const score = (shopMatch ? 40 : 0) + (sameAccount ? 15 : 0);
          overScored.push({
            score,
            overMinor: overAmountMinor,
            cand: {
              txId: t.id,
              date: t.date,
              merchant: t.merchant ?? '',
              note: t.note,
              amountMinor: t.amountMinor,
              currency: t.currency,
              accountId: t.accountId,
              categoryId: t.categoryId,
              projectId: t.projectId,
              matchKind: 'partial',
              overAmountMinor,
            },
          });
        }
      }
      return { normalScored, overScored };
    };

    let { normalScored, overScored } = collectCandidates(60);
    if (normalScored.length === 0) {
      const extended = collectCandidates(180);
      if (extended.normalScored.length > 0) {
        normalScored = extended.normalScored;
      } else if (overScored.length === 0) {
        overScored = extended.overScored;
      }
    }

    if (normalScored.length > 0) {
      normalScored.sort((a, b) => b.score - a.score || b.cand.date.localeCompare(a.cand.date));
      e.matchedRefunds = normalScored.slice(0, 3).map((x) => x.cand);
      const top = e.matchedRefunds[0];
      const md = top.date.slice(5).replace('-', '/');
      const label = top.merchant || top.note || '原消費';
      e.review = e.review || `這筆 ${formatMoney(amountMinor, cur)} 退款是否抵銷 ${md} 的 ${label} 消費？`;
    } else if (overScored.length > 0) {
      overScored.sort((a, b) => b.score - a.score || a.overMinor - b.overMinor || b.cand.date.localeCompare(a.cand.date));
      e.matchedRefunds = overScored.slice(0, 3).map((x) => x.cand);
      const top = e.matchedRefunds[0];
      const md = top.date.slice(5).replace('-', '/');
      const label = top.merchant || top.note || '原消費';
      e.review = e.review || `這筆 ${formatMoney(amountMinor, cur)} 退款與 ${md} 的 ${label} 消費最接近，但超額 ${formatMoney(top.overAmountMinor!, cur)}，請確認`;
    }
  }
}

/** 確認將收件匣退款項目沖銷至原消費（沿用原分類、原帳戶與原專案，並從統計與預算支出中扣回） */
export async function offsetInboxEntryAsRefund(
  entry: InboxEntry,
  origTxId: string,
): Promise<{ txId: string }> {
  const orig = await db.transactions.get(origTxId);
  if (!orig || orig.deletedAt) throw new Error('找不到原本的消費紀錄，請重新整理收件匣');
  if (orig.type !== 'expense') throw new Error('只能沖銷支出類型的原消費紀錄');
  const sourceId = `inbox-${entry.item.id}`;
  const txId = `${sourceId}-0`;
  const draft = entry.drafts[0];
  const origCur = orig.currency.trim().toUpperCase();
  const cur = (draft?.currency ?? orig.currency).trim().toUpperCase();
  if (cur !== origCur) {
    throw new Error(`退款幣別（${cur}）與原消費幣別（${origCur}）不一致`);
  }
  const amountMinor = draft ? toMinor(draft.amount, cur) : orig.amountMinor;
  const date = draft?.date ?? itemDate(entry.item);
  const ts = itemEventMs(entry.item) ?? Date.now();
  const input = {
      id: txId,
      type: 'income' as const,
      accountId: orig.accountId,
      categoryId: orig.categoryId,
      projectId: orig.projectId,
      refundOfTxId: orig.id,
      amountMinor,
      currency: cur,
      date,
      ts,
      merchant: entry.item.merchant || orig.merchant,
      note: `退款抵銷：${orig.merchant || orig.note || '原消費'}`,
      decisionId: entry.decisionId,
  };
  const amounts = await resolveAmounts(input);
  const inserted = await db.transaction('rw', [db.transactions, db.accounts, db.attachments], async () => {
    const current = await db.transactions.get(origTxId);
    if (!current || current.deletedAt || current.updatedAt !== orig.updatedAt) throw new Error('原消費已變更，請重新整理後再沖銷');
    const existing = await db.transactions.get(txId);
    if (existing) {
      if (!existing.deletedAt && existing.refundOfTxId === origTxId && existing.amountMinor === amountMinor) return false;
      throw new Error('此通知已有帳目紀錄，請先核對原帳目');
    }
    const refunds = await db.transactions.filter((t) => !t.deletedAt && t.type === 'income' && t.refundOfTxId === origTxId).toArray();
    const remaining = current.amountMinor - refunds.reduce((sum, t) => sum + t.amountMinor, 0);
    if (amountMinor <= 0 || amountMinor > remaining) {
      throw new Error(`退款金額超過原消費剩餘可沖銷額度（剩餘 ${formatMoney(Math.max(0, remaining), cur)}）`);
    }
    await addTransaction(input, amounts);
    return true;
  });
  await completeInboxDecision({
    itemId: entry.item.id, source: entry.item.source, decisionId: entry.decisionId, outcome: 'manual_booked',
    ledgerRefs: [{ kind: 'tx', id: txId }],
  }).catch(() => undefined);
  if (inserted && entry.decisionId) {
    await recordFeedback({
      decisionId: entry.decisionId,
      ruleId: undefined,
      txId,
      signalType: 'confirm_clean',
    }).catch(() => undefined);
  }
  await db.meta.put({ key: `booked:${sourceId}`, value: true }).catch(() => undefined);
  await ackInbox([entry.item.id]);
  await db.meta.put({ key: `acked:${sourceId}`, value: true }).catch(() => undefined);
  invalidateInboxReadOnly();
  return { txId };
}

export function meetsAutoConfidence(
  confidence: ConfidenceLevel | undefined,
  min: 'high' | 'medium' | 'any' | undefined,
): boolean {
  if (!min || min === 'any') return true;
  if (min === 'high') return confidence === 'high';
  return confidence === 'high' || confidence === 'medium';
}

function inboxAutoBookPolicy(entry: InboxEntry, config: InboxSettings): InboxDisposition {
  const whitelisted = matchesWhitelist(entry.item, config.whitelist ?? []);
  if (!config.autoBook && !whitelisted) return { action: 'review', reason: '未開啟自動入帳，這個來源也未加入白名單' };
  if (!meetsAutoConfidence(entry.confidence, config.autoBookMinConfidence)) {
    return { action: 'review', reason: '信心度未達自動入帳門檻，請確認後入帳' };
  }
  return { action: 'auto_book', reason: whitelisted ? '通知來源符合白名單，並通過入帳檢查' : '已開啟自動入帳，通知通過入帳檢查' };
}

/** 試跑與正式寫入共用同一組處理條件。 */
export function evaluateInboxAutoBook(entry: InboxEntry, config: InboxSettings): InboxDisposition {
  if (entry.item.merge_with_id) return { action: 'review', reason: '通知已登記合併，請處理整組通知' };
  if (isBlockedInboxNotice(entry.item, config)) return { action: 'skip', reason: '通知符合黑名單' };
  if (entry.noticeVerdict?.trust === 'drop') return { action: 'skip', reason: entry.noticeVerdict.reason };
  if (entry.driftWarning && entry.review === entry.driftWarning) {
    return { action: 'review', reason: '通知格式可能有變動，請核對金額與商家' };
  }
  if (entry.review) return { action: 'review', reason: entry.review };
  if (!entry.drafts.length) return { action: 'review', reason: '通知沒有可辨識的交易金額，請手動補填' };
  if (entry.ambiguous) return { action: 'review', reason: '金額或折抵不明確，請確認後再入帳' };
  if (entry.dup) return { action: 'review', reason: `可能與「${entry.dup.label}」重複，請確認是否為同一筆交易` };
  if (needsInboxAccountConfirmation(entry.drafts, config.defaultAccountId)) {
    return { action: 'review', reason: '無法判斷付款帳戶，請確認或更改帳戶' };
  }
  const hasActiveRule = entry.drafts.some((d) => Object.values(d.appliedRuleIds ?? {}).some(Boolean)
    || d.categorySource === 'rule' || d.accountSource === 'rule');
  if (entry.shadowMatch && !hasActiveRule) return { action: 'review', reason: '觀察期規則建議，請確認後入帳' };
  if (!AUTH_ENABLED) return { action: 'review', reason: '本機模式未啟用通知收件匣' };
  return inboxAutoBookPolicy(entry, config);
}

async function prepareInboxAutoBook(
  entries: InboxEntry[],
  ctx: Ctx,
  opts?: { alreadyPrepared?: boolean },
): Promise<InboxEntry[]> {
  const config = useSettings.getState().inbox;
  const candidates = entries.filter((e) => !e.review && !e.item.merge_with_id && e.noticeVerdict?.trust !== 'drop'
    && inboxAutoBookPolicy(e, config).action === 'auto_book');
  if (candidates.length) {
    const sigOf = (e: InboxEntry) => JSON.stringify([
      e.drafts.map((d) => [d.kind, d.amount, d.currency, d.date, d.accountId, d.categoryId, d.note]),
      e.ambiguous,
      e.review,
    ]);
    const before = candidates.map(sigOf);
    await enrichInboxEntriesWithAi(candidates, ctx).catch(() => false);
    await enrichAmbiguousInboxWithAi(candidates);
    const changed = candidates.some((e, i) => sigOf(e) !== before[i]);
    if (!opts?.alreadyPrepared || changed) {
      await checkInboxFxRates(candidates).catch(() => undefined);
      await matchInboxDebts(candidates).catch(() => undefined);
      await matchInboxRefunds(candidates).catch(() => undefined);
      await markDuplicates(entries.filter((e) => e.noticeVerdict?.trust !== 'drop' || e.item.merge_with_id), ctx.today);
      await attachDecisionContext(candidates, ctx, { persist: false }).catch(() => undefined);
    }
  }
  return candidates;
}

/** 撤銷／復原入帳時清除本機收據與 ack 標記，避免重試時誤判為已入帳 */
export async function clearInboxBookingReceipt(itemIds: number[]): Promise<void> {
  const uniqueIds = [...new Set(itemIds.filter((id) => Number.isFinite(id)))];
  if (!uniqueIds.length) return;
  const keys = uniqueIds.flatMap((id) => [
    `booked:inbox-${id}`,
    `acked:inbox-${id}`,
    `booking:inbox-${id}`,
  ]);
  await db.meta.bulkDelete(keys).catch(() => undefined);
  invalidateInboxReadOnly();
}

async function isInboxEntryAlreadyBooked(sourceId: string, drafts: ResolvedDraft[]): Promise<boolean> {
  const receipt = await db.meta.get(`booked:${sourceId}`);
  if (receipt) return true;
  if (!drafts.length) return false;
  for (let i = 0; i < drafts.length; i++) {
    const d = drafts[i];
    const rowId = `${sourceId}-${i}`;
    if (d.kind === 'transfer') {
      const tr = await db.transfers.get(rowId);
      if (!tr || tr.deletedAt) return false;
    } else if (d.kind === 'expense' && d.installmentPeriods && d.installmentPeriods >= 2 && d.installmentPeriods <= 60) {
      const inst = await db.installments.get(rowId);
      if (!inst || inst.deletedAt) return false;
    } else {
      const tx = await db.transactions.get(rowId);
      if (!tx || tx.deletedAt) return false;
    }
  }
  return true;
}

/** 一次記下多則；先寫入本機資料庫，入帳成功後才向伺服器認領刪除（避免入帳中途失敗導致伺服器資料永久遺失）。skipDuplicates：很可能重複的留在收件匣等你確認 */
export async function bookInboxEntries(
  entries: InboxEntry[],
  opts: { skipDuplicates?: boolean; travelProjectId?: string; auto?: boolean; skipFeedback?: boolean } = {},
) {
  const txIds: string[] = [], transferIds: string[] = [];
  const bookedItemIds: number[] = [], clearedItemIds: number[] = [], failedItemIds: number[] = [];
  let alreadyBooked = 0;
  for (const e of entries) {
    if (bookedItemIds.includes(e.item.id)) continue;
    if (e.item.merge_with_id) continue;
    try {
      const sourceId = `inbox-${e.item.id}`;
      const [existing, ackedReceipt] = await Promise.all([
        isInboxEntryAlreadyBooked(sourceId, e.drafts),
        db.meta.get(`acked:${sourceId}`),
      ]);
      const cfg = useSettings.getState().inbox;
      const decision = evaluateInboxAutoBook(e, cfg);
      const blockManual = decision.action === 'skip' || !e.drafts.length
        || (opts.skipDuplicates && (e.dup?.level === 'strong' || e.review || e.ambiguous));
      if (!existing && (opts.auto ? decision.action !== 'auto_book' : blockManual)) continue;
      const draftsToBook = e.decisionId ? e.drafts.map((d) => ({ ...d, decisionId: d.decisionId ?? e.decisionId })) : e.drafts;
      const res = existing ? { txIds: [], transferIds: [] } : await bookDrafts(draftsToBook, { sourceId, travelProjectId: opts.travelProjectId });
      if (res.txIds[0] && e.drafts[0]?.date) {
        const timestamp = alignedInboxTimestamp(e.item, e.drafts[0].date);
        if (timestamp !== undefined) await db.transactions.update(res.txIds[0], { ts: timestamp }).catch(() => undefined);
      }
      // 使用者在重複提示下仍選擇入帳 → 立即記為同日多筆消費習慣，避免同日後續購買再被擋
      if (!opts.skipDuplicates && e.dup?.level === 'strong' && e.drafts[0]) {
        const shop = normalizeShopWithAliases([e.item.merchant, e.drafts[0].note].filter(Boolean).join(' '));
        if (shop.length >= 2) {
          const prev = await db.meta.get('inbox.habitMultiShops').catch(() => undefined);
          const nextSet = new Set<string>(Array.isArray(prev?.value) ? (prev.value as string[]) : []);
          if (!nextSet.has(shop)) {
            nextSet.add(shop);
            await db.meta.put({ key: 'inbox.habitMultiShops', value: [...nextSet].slice(-50) }).catch(() => undefined);
          }
        }
      }
      txIds.push(...res.txIds);
      transferIds.push(...res.transferIds);
      if (!res.txIds.length && !res.transferIds.length) alreadyBooked++;
      if (!existing || !ackedReceipt) bookedItemIds.push(e.item.id);
      if (res.txIds.length || res.transferIds.length) {
        const txIdSet = new Set(res.txIds);
        const pendingBackfill = draftsToBook
          .map((d, idx) => ({ d, txId: txIdSet.has(`${sourceId}-${idx}`) ? `${sourceId}-${idx}` : undefined }))
          .filter(({ d, txId }) => Boolean(txId && d.aiPending && d.kind !== 'transfer' && (d.aiPending.needCategory || d.aiPending.needTitle)));
        if (pendingBackfill.length) {
          void import('./aiBackfill').then(({ enqueueAiBackfill }) =>
            enqueueAiBackfill(pendingBackfill.map(({ d, txId }) => ({
              txId: txId!,
              origNote: d.note,
              origCategoryId: d.categoryId ?? '',
              kind: d.kind === 'income' ? 'income' : 'expense',
              eventHour: d.aiPending?.eventHour,
              needCategory: Boolean(d.aiPending?.needCategory),
              needTitle: Boolean(d.aiPending?.needTitle),
            }))),
          ).catch(() => undefined);
        }
        const bookedRuleIds = e.drafts.map((draft) => draft.appliedRuleIds ?? {});
        await completeInboxDecision({
          itemId: e.item.id, source: e.item.source, decisionId: e.decisionId, bookedRuleIds,
          ledgerRefs: inboxLedgerRefs(res.txIds, res.transferIds),
          outcome: opts.auto ? 'auto_booked' : 'manual_booked', disposition: opts.auto ? decision : undefined,
        }).catch(() => undefined);
        if (opts.auto) {
          for (const ruleId of new Set(bookedRuleIds.flatMap((fields) => Object.values(fields)))) {
            if (ruleId) await recordRuleExposure(ruleId, { autoBooked: true }).catch(() => undefined);
          }
        } else if (e.decisionId && !opts.skipFeedback) {
          const firstDraft = e.drafts[0];
          const shadow = e.shadowMatch;
          const shadowAgreed = Boolean(
            shadow && firstDraft
            && (!shadow.categoryId || firstDraft.categoryId === shadow.categoryId)
            && (!shadow.accountId || firstDraft.accountId === shadow.accountId),
          );
          await recordFeedback({
            decisionId: e.decisionId,
            ruleId: shadowAgreed ? shadow?.ruleId : undefined,
            txId: res.txIds[0],
            signalType: 'confirm_clean',
          }).catch(() => undefined);
        }
      }
      const first = e.drafts[0];
      if (first && first.accountSource !== 'default' && !(e.item.source === 'notify' && (isLineChat(e.item.card) || isPaymentRelayCard(e.item.card)))) learnCard(e.item.card, first.accountId);
    } catch (err) {
      failedItemIds.push(e.item.id);
      console.warn(`[inbox] 入帳失敗，保留於收件匣：item ${e.item.id}`, err);
    }
  }
  if (bookedItemIds.length) {
    try {
      const acked = await ackInbox(bookedItemIds);
      if (acked.length) {
        clearedItemIds.push(...acked);
        await db.meta.bulkPut(acked.map((id) => ({ key: `acked:inbox-${id}`, value: true }))).catch(() => undefined);
      }
    } catch (err) {
      const acked = (err as { ackedIds?: number[] })?.ackedIds ?? [];
      if (acked.length) {
        clearedItemIds.push(...acked);
        await db.meta.bulkPut(acked.map((id) => ({ key: `acked:inbox-${id}`, value: true }))).catch(() => undefined);
      }
      console.warn('[inbox] 帳目已儲存，收件匣清除待重試', err);
    }
  }
  invalidateInboxReadOnly();
  if (opts.auto && txIds.length > 0) {
    void import('./opLog').then(({ recordOp }) =>
      recordOp({
        kind: 'inbox_auto_book',
        title: `收件匣自動入帳 ${txIds.length} 筆`,
        detail: entries.slice(0, 3).map((x) => x.drafts[0]?.note || x.item.merchant || '').filter(Boolean).join('、'),
        targetIds: txIds,
        path: '/inbox?tab=history',
      }),
    ).catch(() => undefined);
  }
  return {
    count: txIds.length + transferIds.length, skipped: failedItemIds.length, failedItemIds, alreadyBooked,
    ackPending: bookedItemIds.length - clearedItemIds.length, clearedItemIds, txIds, transferIds,
  };
}

export interface ConfirmInboxEntryOptions {
  travelProjectId?: string;
  editedFields?: Array<{
    field: FeedbackField;
    draftIndex?: number;
    beforeValue?: string;
    afterValue?: string;
  }>;
  /** 若此項目有觀察期規則建議，使用者直接確認時是否計入該觀察期規則的 confirm_clean */
  acceptShadowRule?: boolean;
}

/** 單筆人工確認入帳：依是否有編輯欄位記錄 confirm_clean 或 edit_field 回饋訊號 */
export async function confirmInboxEntry(entry: InboxEntry, opts: ConfirmInboxEntryOptions = {}) {
  const drafts = entry.drafts.map((draft, index) => {
    if (!draft.appliedRuleIds) return draft;
    const appliedRuleIds = { ...draft.appliedRuleIds };
    for (const edit of opts.editedFields ?? []) {
      if ((edit.draftIndex ?? 0) === index && edit.field in appliedRuleIds) delete appliedRuleIds[edit.field as RuleField];
    }
    return { ...draft, appliedRuleIds };
  });
  const res = await bookInboxEntries([{ ...entry, drafts }], {
    travelProjectId: opts.travelProjectId,
    auto: false,
    skipFeedback: true,
  });
  const txId = res.txIds[0];
  if (txId || res.clearedItemIds.includes(entry.item.id)) {
    const shadow = entry.shadowMatch;
    const firstDraft = entry.drafts[0];
    const shadowAgreed = Boolean(
      shadow && firstDraft
      && (!shadow.categoryId || firstDraft.categoryId === shadow.categoryId)
      && (!shadow.accountId || firstDraft.accountId === shadow.accountId),
    );
    const shadowRuleId = opts.acceptShadowRule !== false && shadowAgreed ? shadow?.ruleId : undefined;
    const onlyShadowMatched = Boolean(shadow?.ruleId && entry.decisionReasons?.includes('only_shadow_or_candidate_matched'));
    if (opts.editedFields && opts.editedFields.length > 0) {
      for (const edit of opts.editedFields) {
        await recordFeedback({
          decisionId: entry.decisionId,
          ruleId: onlyShadowMatched ? shadow?.ruleId : undefined,
          txId,
          draftIndex: edit.draftIndex,
          signalType: 'edit_field',
          field: edit.field,
          beforeValue: edit.beforeValue,
          afterValue: edit.afterValue,
        }).catch(() => undefined);
      }
    } else {
      await recordFeedback({
        decisionId: entry.decisionId,
        ruleId: shadowRuleId,
        txId,
        signalType: 'confirm_clean',
      }).catch(() => undefined);
    }
  }
  return { ...res, decisionId: entry.decisionId };
}

/** 略過收件匣項目並記錄明確的原因回饋訊號（非交易／重複／忽略） */
export async function skipInboxEntry(
  entry: InboxEntry,
  reason: 'non_tx' | 'duplicate' | 'ignore',
): Promise<void> {
  const signalMap = {
    non_tx: { signalType: 'skip_non_tx', outcome: 'skipped_non_tx' },
    duplicate: { signalType: 'skip_duplicate', outcome: 'skipped_duplicate' },
    ignore: { signalType: 'skip_ignore', outcome: 'skipped_ignored' },
  } as const;
  const { signalType, outcome } = signalMap[reason];
  const alreadyBooked = entry.decisionId ? await db.auto_decisions.get(entry.decisionId) : undefined;
  if (alreadyBooked && (alreadyBooked.completedAt || alreadyBooked.txId)) return;
  const cleared = await ackInbox([entry.item.id]);
  if (!cleared.includes(entry.item.id)) return;
  if (entry.decisionId) {
    const updated = await db.auto_decisions.where('id').equals(entry.decisionId)
      .filter((decision) => !decision.completedAt && !decision.txId)
      .modify({ outcome, completedAt: Date.now() }).catch(() => 0);
    if (!updated) return;
    await recordFeedback({
      decisionId: entry.decisionId,
      signalType,
    }).catch(() => undefined);
  } else {
    await recordFeedback({
      signalType,
      note: entry.item.merchant || entry.item.text.slice(0, 40),
    }).catch(() => undefined);
  }
  invalidateInboxReadOnly();
}

/** 在記帳面板手動記好後呼叫：從收件匣移除、學習卡片，並隱式學習商家別名與分類規則 */
export async function finishInboxItem(id: string, opts: {
  card?: string;
  accountId?: string;
  rawKeyword?: string;
  note?: string;
  categoryId?: string;
  kind?: 'expense' | 'income';
}) {
  const sourceId = `inbox-${id}`;
  const [txIds, transferIds, receipt] = await Promise.all([
    db.transactions.where('id').startsWith(`${sourceId}-`).filter((tx) => !tx.deletedAt && !tx.transferId).primaryKeys(),
    db.transfers.where('id').startsWith(`${sourceId}-`).filter((tr) => !tr.deletedAt).primaryKeys(),
    db.meta.get(`booked:${sourceId}`),
  ]);
  if (txIds.length || transferIds.length || receipt) {
    await completeInboxDecision({ itemId: id, outcome: 'manual_booked', ledgerRefs: inboxLedgerRefs(txIds, transferIds) }).catch(() => undefined);
  }
  await ackInbox([Number(id)]);
  learnCard(opts.card, opts.accountId);
  if (opts.rawKeyword && (opts.note || opts.categoryId)) {
    await learnImplicitMapping({
      rawKeyword: opts.rawKeyword,
      note: opts.note,
      categoryId: opts.categoryId,
      kind: opts.kind,
      accountId: opts.accountId,
    }).catch(() => undefined);
  }
}

type PreviewNoticeFields = Partial<Pick<InboxRaw, 'id' | 'source' | 'amount' | 'currency' | 'occurred' | 'created_at' | 'event_at' | 'source_event_id'>>;

/** 用收件匣正式流程解析與判斷，跳過入帳、通知清除及規則回饋。 */
export async function previewAutoBook(text: string, card = '', merchant = '', opts: PreviewNoticeFields = {}) {
  const [ctx, fallback, pending] = await Promise.all([
    parseContext(), fallbackAccount(), AUTH_ENABLED ? api<InboxRaw[]>('/inbox/items').catch(() => null) : null,
  ]);
  const notices = pending ?? [];
  const sample: InboxRaw = {
    id: notices.reduce((latest, item) => Math.max(latest, item.id), 0) + 1,
    occurred: '', created_at: new Date().toISOString(), ...opts,
    source: opts.source ?? 'notify', text, amount: opts.amount ?? '', merchant, card,
  };
  const same = notices.find((item) => opts.id !== undefined ? item.id === opts.id
    : item.source === sample.source && item.text === text && item.card === card
      && (!merchant || item.merchant === merchant) && item.amount === sample.amount
      && (!opts.currency || item.currency === opts.currency)
      && (!opts.event_at || item.event_at === opts.event_at) && (!opts.occurred || item.occurred === opts.occurred)
      && (!opts.source_event_id || item.source_event_id === opts.source_event_id));
  const entries = await prepareInboxEntries(same ? notices : [sample, ...notices], ctx, fallback, false);
  const entry = entries.find((e) => e.item.id === (same?.id ?? sample.id))!;
  await attachDecisionContext(entries.filter((e) => e.noticeVerdict?.trust !== 'drop'), ctx, { persist: false }).catch(() => undefined);
  await prepareInboxAutoBook(entries, ctx);
  const config = useSettings.getState().inbox;
  return {
    ...entry,
    verdict: entry.noticeVerdict ?? { trust: 'ok' as const },
    disposition: evaluateInboxAutoBook(entry, config),
    whitelisted: matchesWhitelist(entry.item, config.whitelist ?? []),
    checkedPending: pending !== null,
  };
}

function extractNumbersFromText(text: string): number[] {
  const normalized = text.normalize('NFKC');
  const matches = normalized.match(/\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?/g) ?? [];
  const nums: number[] = [];
  for (const m of matches) {
    const val = Number(m.replace(/,/g, ''));
    if (Number.isFinite(val) && val > 0) nums.push(val);
  }
  return nums;
}

/**
 * 特殊情況 AI 救援：當規則、商家記憶與關鍵字都無法判斷（例如沒見過的商店名、或完全看不懂金額）且使用者有開啟 AI 時，
 * 才交給 AI 協助解析／補分類，單次最多處理 5 筆避免過度消耗額度；失敗靜默退回原本規則結果。
 */
export async function enrichAmbiguousInboxWithAi(entries: InboxEntry[]): Promise<void> {
  const ai = useSettings.getState().inbox.aiAutoParse ? await import('./ai').catch(() => null) : null;
  if (!ai?.aiEnabledLocally()) {
    for (const e of entries) {
      if (e.ambiguous || isNoticeAmbiguous(e.item)) {
        e.ambiguous = true;
        e.review = e.review || '金額或折抵不明確，請確認後再記帳';
      }
    }
    return;
  }
  const targets = entries.filter((e) =>
    !e.drafts.length
    || e.ambiguous
    || isNoticeAmbiguous(e.item)
    || e.drafts.some((d) => d.kind !== 'transfer' && d.categorySource === 'default' && (d.categoryId === 'exp-other_exp' || d.categoryId === 'inc-other_inc')),
  ).slice(0, 5);
  if (!targets.length) return;
  const [ctx, fallback] = await Promise.all([parseContext(), fallbackAccount()]);
  const { cardMap, defaultAccountId } = useSettings.getState().inbox;
  const base = defaultAccountId && ctx.accounts.some((a) => a.id === defaultAccountId) ? defaultAccountId : fallback;
  for (const e of targets) {
    const isAmb = Boolean(e.ambiguous || isNoticeAmbiguous(e.item));
    const raw = (e.item.merchant ? `${e.item.merchant} ${e.item.text}` : e.item.text).trim();
    if (!raw) {
      if (isAmb) {
        e.ambiguous = true;
        e.review = e.review || '金額或折抵不明確，請確認後再記帳';
      }
      continue;
    }
    if ('isAiCircuitOpen' in ai && ai.isAiCircuitOpen?.()) {
      if (isAmb) {
        e.ambiguous = true;
        e.review = e.review || '金額或折抵不明確，請確認後再記帳';
      }
      continue;
    }
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeoutMs = 'AI_BG_TIMEOUT_MS' in ai && typeof ai.AI_BG_TIMEOUT_MS === 'number' ? ai.AI_BG_TIMEOUT_MS : 6000;
      const { drafts } = await Promise.race([
        ai.aiParseText(raw),
        new Promise<never>((_, reject) => {
          timeoutId = setTimeout(() => reject(new Error('AI 解析逾時')), timeoutMs);
        }),
      ]);
      const validDrafts = drafts.filter((d) => Number.isFinite(d.amount) && d.amount > 0);
      if (!validDrafts.length) {
        if (isAmb) {
          e.ambiguous = true;
          e.review = e.review || '金額或折抵不明確，請確認後再記帳';
        }
        continue;
      }
      const rawNumbers = extractNumbersFromText(raw);
      const itemCurrency = e.item.currency ? e.item.currency.trim().toUpperCase() : undefined;
      const prefAmt = extractPreferredNoticeAmountInternal(e.item.text, itemCurrency);
      const cardMapped = e.item.card && cardMap[e.item.card] && ctx.accounts.some((a) => a.id === cardMap[e.item.card])
        ? cardMap[e.item.card]
        : undefined;
      const byCard = cardAccount(e.item.card, ctx, cardMap);
      if (!e.drafts.length) {
        const allInRaw = validDrafts.every((d) => rawNumbers.some((n) => Math.abs(n - d.amount) < 1e-6));
        e.drafts = await Promise.all(validDrafts.map((d) => {
          const preferredAcc = cardMapped ?? d.accountId ?? byCard;
          return resolveDraft({ ...d, accountId: preferredAcc }, base, raw, e.item.merchant || d.note);
        }));
        if (allInRaw) {
          e.ambiguous = false;
          e.review = e.review || 'AI 已協助解析金額，請確認後再記帳';
        } else {
          e.ambiguous = true;
          e.review = e.review || 'AI 解析金額未出現在原文中，請確認後再記帳';
        }
      } else if (isAmb) {
        const nextDrafts: ResolvedDraft[] = [];
        let amountChanged = false;
        let amountUnverified = false;
        for (let i = 0; i < e.drafts.length; i++) {
          const cur = e.drafts[i];
          const aiHit = validDrafts[i] ?? validDrafts[0];
          const sameAsCur = Math.abs(aiHit.amount - cur.amount) < 1e-6;
          const inRawNumbers = rawNumbers.some((n) => Math.abs(n - aiHit.amount) < 1e-6);
          const curIsExplicitNet = Boolean(prefAmt.explicitNet && prefAmt.amount && Math.abs(cur.amount - prefAmt.amount) < 1e-6);
          let nextAmount = aiHit.amount;
          if (!sameAsCur) {
            if (curIsExplicitNet) {
              nextAmount = cur.amount;
            } else {
              amountChanged = true;
              if (!inRawNumbers) amountUnverified = true;
            }
          }
          // AI 可補金額與分類，付款帳戶仍須有通知或使用者設定的依據。
          const nextAccId = cardMapped ?? (cur.accountSource === 'default' ? byCard : cur.accountId);
          const nextCatId = cur.categorySource === 'rule'
            ? cur.categoryId
            : (aiHit.categoryId ?? (cur.categorySource !== 'default' ? cur.categoryId : undefined));
          const merged: DraftEntry = {
            ...cur,
            amount: nextAmount,
            currency: aiHit.currency ?? cur.currency ?? itemCurrency,
            kind: aiHit.kind,
            date: aiHit.dateGiven ? aiHit.date : cur.date,
            dateGiven: cur.dateGiven || aiHit.dateGiven,
            note: (e.item.merchant || aiHit.note || cur.note).trim(),
            categoryId: nextCatId,
            accountId: nextAccId,
            ...(aiHit.kind === 'transfer' && aiHit.toAccountId ? { toAccountId: aiHit.toAccountId } : {}),
          };
          const resolved = await resolveDraft(merged, base, raw, e.item.merchant || merged.note);
          if (cur.appliedRuleIds?.category && resolved.categoryId === cur.categoryId && !resolved.appliedRuleIds?.category) {
            resolved.appliedRuleIds = { ...resolved.appliedRuleIds, category: cur.appliedRuleIds.category };
            resolved.categorySource = 'rule';
          }
          nextDrafts.push(cardMapped
            ? withDraftAccount(resolved, cardMapped, 'text')
            : cur.accountSource === 'rule'
              ? withDraftAccount(resolved, cur.accountId, 'rule', cur.appliedRuleIds?.account)
              : resolved);
        }
        e.drafts = nextDrafts;
        if (amountChanged) {
          e.ambiguous = amountUnverified;
          e.review = e.review || (amountUnverified
            ? 'AI 調整金額未出現在原文中，請確認後再記帳'
            : 'AI 已調整金額，請確認後再記帳');
        } else {
          e.ambiguous = false;
        }
      } else {
        for (let i = 0; i < e.drafts.length; i++) {
          const cur = e.drafts[i];
          const aiHit = validDrafts[i] ?? validDrafts[0];
          if (cur.categorySource === 'default' && aiHit?.categoryId && aiHit.categoryId !== 'exp-other_exp' && aiHit.categoryId !== 'inc-other_inc') {
            e.drafts[i] = { ...cur, categoryId: aiHit.categoryId, categorySource: 'text' };
          }
        }
      }
    } catch {
      if (isAmb) {
        e.ambiguous = true;
        e.review = e.review || '金額或折抵不明確，請確認後再記帳';
      }
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
  }
  for (const e of entries) {
    if (e.ambiguous && !e.review) e.review = '金額或折抵不明確，請確認後再記帳';
  }
}

/** 開啟 App 時：開啟「自動入帳」就直接記下看得懂的項目；白名單發送者即使沒開全域自動入帳也直接記；其餘留在收件匣 */
export async function processInboxOnStartup(): Promise<{ booked: number; pending: number; merged: number } | null> {
  if (!AUTH_ENABLED) return null;
  const entries = structuredClone(await loadInbox());
  if (!entries.length) return { booked: 0, pending: 0, merged: 0 };
  const autoReady = await prepareInboxAutoBook(entries, await parseContext(), { alreadyPrepared: true });
  const config = useSettings.getState().inbox;
  for (const e of autoReady) {
    if (!e.decisionId) continue;
    const appliedRuleIds = e.drafts.map((draft) => draft.appliedRuleIds ?? {});
    await db.auto_decisions.where('id').equals(e.decisionId).modify((saved) => {
      if (saved.txId) return;
      saved.inboxDisposition = evaluateInboxAutoBook(e, config);
      saved.appliedRuleIds = appliedRuleIds;
      saved.matchedRuleId = appliedRuleIds[0]?.category;
      saved.matchedAccountRuleId = appliedRuleIds[0]?.account;
    }).catch(() => undefined);
  }
  const r = await bookInboxEntries(autoReady, { skipDuplicates: true, auto: true });
  const clearedSet = new Set(r.clearedItemIds);
  const remaining = entries.filter((e) => !clearedSet.has(e.item.id));
  let merged = 0;
  const amountlessRemaining = remaining.filter((e) => e.drafts.length === 0 && !e.item.merge_with_id);
  if (amountlessRemaining.length) {
    await markDuplicates(remaining).catch(() => undefined);
    for (const e of amountlessRemaining) {
      if (e.dup?.level === 'strong' && e.dup.from === 'ledger' && e.dup.txId) {
        if (await mergeDuplicate(e).catch(() => false)) {
          clearedSet.add(e.item.id);
          merged++;
        }
      }
    }
  }
  const pending = entries.filter((e) => !clearedSet.has(e.item.id)).length;
  useInboxCount.getState().set(pending);
  return { booked: r.count, pending, merged };
}

/** 下拉刷新／回到前景：和開啟 App 一樣處理收件匣（自動入帳、合併重複），有入帳就提示 */
export async function refreshInbox(): Promise<void> {
  const r = await processInboxOnStartup();
  if (r?.booked || r?.merged) notifyUser({ text: `收件匣：自動記下 ${r.booked} 筆${r.merged ? `、合併 ${r.merged} 筆重複通知` : ''}${r.pending ? `，${r.pending} 筆待確認` : ''}` });
}
