/**
 * 收件匣通知解析：日期／時間／金額擷取、商家與帳戶辨識、轉帳拓樸推論、草稿生成。
 */
import { extractDate, findAccounts, findAmounts, matchCategory, parseEntries, toHalfWidth, type DraftEntry } from "@/domain/nlp";
import { detectCurrency } from "@/domain/nlp-amount";
import { normalizeMerchantAlias } from "@/domain/merchantAlias";
import { needsAiTitleSimplify, simplifyAutoTitle } from "@/domain/titleSimplify";
import { toDateKey, todayKey } from "@/domain/period";
import { isNonCompletedRefund, parseSourceTemplate, SOURCE_TEMPLATES, type ParsedSourceTx, type SourceId } from "@/domain/sourceTemplates";
import { useSettings } from "@/stores/settings";
import { parseContext, resolveDraft, type ResolvedDraft } from "../quickentry";
import type { InboxRaw } from "./types";
import { isLineChat, isPaymentRelayCard } from "./blocklist";

/** 手動指定的收件匣預設帳戶是明確授權，沿用一般記帳的帳戶則需要確認。 */
export function needsInboxAccountConfirmation(
  drafts: readonly Pick<ResolvedDraft, 'accountId' | 'accountSource'>[], defaultAccountId = useSettings.getState().inbox.defaultAccountId,
): boolean {
  return drafts.some((d) => !d.accountId || (d.accountSource === 'default' && d.accountId !== defaultAccountId));
}

export function withDraftAccount(
  draft: ResolvedDraft, accountId: string, accountSource: ResolvedDraft['accountSource'], ruleId?: string,
): ResolvedDraft {
  const appliedRuleIds = { ...draft.appliedRuleIds };
  if (ruleId) appliedRuleIds.account = ruleId;
  else delete appliedRuleIds.account;
  return { ...draft, accountId, accountSource, appliedRuleIds };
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

export type InboxParseContext = Awaited<ReturnType<typeof parseContext>>;
type Ctx = InboxParseContext;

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
export function extractPreferredNoticeAmountInternal(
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

export function inferHintSource(item: Pick<InboxRaw, 'source' | 'card'>): SourceId | undefined {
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

export function buildInboxEvalInput(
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
      // 排除「回饋將於次月入帳」「退款須知」「如需退貨」等行銷／說明文字，避免把消費通知誤判為收入
      const strippedForIncome = it.text
        .replace(/(?:點數|回饋|紅利|LINE\s*POINTS)[^。\n]{0,16}入帳/gi, '')
        .replace(/(?:退款|退貨|退刷|刷退|退費)(?:須知|說明|規定|辦法|政策|期限|條件|申請方式|窗口|流程|專線|免運)/g, '')
        .replace(/(?:不接受|恕不|無法|不得|如需|若有|如有|欲辦理)\s*(?:退款|退貨|退刷|刷退|退費)/g, '');
      // 優先排除出金語意（「您的轉帳已入帳至對方帳戶」「轉出」「扣款」「自動加值」）避免被「入帳」字眼反判為收入
      const isOutflow = /轉出|匯出|扣款|扣繳|自動加值|儲值|提款|提領|刷卡|消費|付款|已入帳至對方|入帳至對方|轉入他行/.test(strippedForIncome);
      const isCompletedRefund = /退款|退貨|退刷|刷退|退費/.test(strippedForIncome) && !isNonCompletedRefund(it.text);
      const isExplicitIncome = isCompletedRefund
        || /跨行轉入|薪資|薪水|發薪|股利|配息|利息/.test(strippedForIncome)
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
      } else if (isCompletedRefund) {
        resolvedKind = 'income';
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
      const aiMod = await import('../ai');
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
      const aiMod = await import('../ai');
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

export const RETRY_WINDOW_MS = 120_000;

export function explicitEventMs(raw: string | null | undefined): number | undefined {
  if (!raw || !/\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)) return;
  const time = Date.parse(raw);
  return Number.isFinite(time) ? time : undefined;
}

/** 從通知內文擷取明確的「日期＋時間」（例如 2026/12/25 11:17簽帳金融卡），以本地時間回傳 ms */
export function extractTextTimeMs(text?: string | null): number | undefined {
  if (!text) return undefined;
  const m = text.match(/(\d{4})[/\-年](\d{1,2})[/\-月](\d{1,2})日?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return undefined;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const hh = Number(m[4]), mm = Number(m[5]), ss = Number(m[6] ?? '0');
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || hh > 23 || mm > 59 || ss > 59) return undefined;
  const dt = new Date(y, mo - 1, d, hh, mm, ss);
  return Number.isNaN(dt.getTime()) ? undefined : dt.getTime();
}

function parseEventTimestamp(raw: string, assumeUtc: boolean): number | undefined {
  const normalized = raw.trim().replace(/\//g, '-').replace(/年|月/g, '-').replace(/日/g, ' ').replace(/\s+/g, ' ').trim();
  if (!normalized) return undefined;
  const hasTz = /[zZ]|[+-]\d\d:?\d\d$/.test(normalized);
  const iso = hasTz || !normalized.includes(':')
    ? normalized
    : assumeUtc
      ? `${normalized.replace(' ', 'T')}Z`
      : normalized.replace(' ', 'T');
  const t = new Date(iso).getTime();
  return Number.isNaN(t) ? undefined : t;
}

export function itemEventMs(it: Pick<InboxRaw, 'event_at' | 'occurred' | 'created_at'> & { text?: string }): number | undefined {
  if (it.event_at && /\d:\d/.test(it.event_at)) {
    const t = parseEventTimestamp(it.event_at, false);
    if (t !== undefined) return t;
  }
  if (it.occurred && /\d:\d/.test(it.occurred)) {
    const t = parseEventTimestamp(it.occurred, false);
    if (t !== undefined) return t;
  }
  const fromText = extractTextTimeMs(it.text);
  if (fromText !== undefined) return fromText;
  if (it.created_at) {
    const t = parseEventTimestamp(it.created_at, true);
    if (t !== undefined) return t;
  }
  const fallbackRaw = it.event_at || it.occurred;
  return fallbackRaw ? parseEventTimestamp(fallbackRaw, false) : undefined;
}

/** 保留通知發生的時間，若帳務日期不同則只借用時分秒。 */
export function alignedInboxTimestamp(item: InboxRaw, date: string): number | undefined {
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

export function isNoticeAmbiguous(item: InboxRaw): boolean {
  if (item.amount) return false;
  if (item.source !== 'notify' && item.source !== 'sms' && item.source !== 'email') return false;
  return extractPreferredNoticeAmount(item.text).ambiguous;
}

export function extractNumbersFromText(text: string): number[] {
  const normalized = text.normalize('NFKC');
  const matches = normalized.match(/\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?/g) ?? [];
  const nums: number[] = [];
  for (const m of matches) {
    const val = Number(m.replace(/,/g, ''));
    if (Number.isFinite(val) && val > 0) nums.push(val);
  }
  return nums;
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
