/**
 * 收件匣使用與自動入帳動作：合併通知、自動入帳前處理、正式入帳、確認、略過與試跑預覽。
 */
import Dexie from 'dexie';
import { api } from "../api";
import { normalizeShopWithAliases } from "@/domain/dedupe";
import { simplifyAutoTitle } from "@/domain/titleSimplify";
import { db } from "@/db/schema";
import type { FeedbackField, RuleField, Transaction } from "@/db/types";
import { useSettings } from "@/stores/settings";
import { AUTH_ENABLED } from "@/stores/auth";
import { learnImplicitMapping, suggestCategory } from "../autocat";
import { completeInboxDecision, inboxLedgerRefs, recordFeedback, recordRuleExposure } from "../decisionLog";
import { bookDrafts, fallbackAccount, parseContext, travelDraftDefaults, type ResolvedDraft } from "../quickentry";
import type { InboxEntry, InboxRaw } from "./types";
import { isLineChat, isPaymentRelayCard, matchesWhitelist } from "./blocklist";
import { ackInbox, invalidateInboxReadOnly } from "./storage";
import { alignedInboxTimestamp, itemEventMs, learnCard, withDraftAccount, type InboxParseContext as Ctx } from "./parsers";
import { evaluateInboxAutoBook, inboxAutoBookPolicy } from "./policy";
import { enrichAmbiguousInboxWithAi, enrichInboxEntriesWithAi } from "./aiEnrich";
import { matchInboxDebts, matchInboxRefunds } from "./refunds";
import { attachDecisionContext, checkInboxFxRates, markDuplicates, prepareInboxEntries } from "./matching";

type MergePair = { first: InboxEntry; second: InboxEntry; chosen: ResolvedDraft };

const OTHER_CAT_IDS = new Set(['exp-other_exp', 'inc-other_inc']);

const BANK_BOILERPLATE_TOKENS_RE =
  /(?:\d{4}[/-]\d{1,2}[/-]\d{1,2}|\d{1,2}:\d{2}(?::\d{2})?|中國信託|中信|國泰世華|國泰|玉山|台新|富邦|永豐|聯邦|兆豐|第一銀行|華南|星展|渣打|新光|簽帳金融卡|金融卡|信用卡|刷卡|消費|付款|通知|明細|[\s·・\-—:/：,，。]+)/g;

function isBankBoilerplateNote(note: string): boolean {
  const trimmed = note.trim();
  if (!trimmed) return true;
  return trimmed.replace(BANK_BOILERPLATE_TOKENS_RE, '') === '';
}

function isOtherOrEmptyCategory(categoryId?: string): boolean {
  return !categoryId || OTHER_CAT_IDS.has(categoryId);
}

/** 固定以較小的通知 ID 作為帳目來源，有較明確的付款帳戶時借用另一則草稿；同時優先保留具體分類與非罐頭備註。 */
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
  const primary = rank[b.accountSource] > rank[a.accountSource] ? b : a;
  const secondary = primary === a ? b : a;
  let chosen: ResolvedDraft = primary;
  if ((primary.categorySource === 'default' || isOtherOrEmptyCategory(primary.categoryId)) && !isOtherOrEmptyCategory(secondary.categoryId)) {
    const appliedRuleIds = { ...chosen.appliedRuleIds };
    if (secondary.appliedRuleIds?.category) appliedRuleIds.category = secondary.appliedRuleIds.category;
    chosen = {
      ...chosen,
      categoryId: secondary.categoryId,
      categorySource: secondary.categorySource,
      appliedRuleIds,
    };
  }
  if ((!chosen.note?.trim() || isBankBoilerplateNote(chosen.note)) && secondary.note?.trim() && !isBankBoilerplateNote(secondary.note)) {
    chosen = { ...chosen, note: secondary.note };
  }
  return { first, second, chosen };
}

function extractHourFromNote(note?: string): number | undefined {
  if (!note) return undefined;
  const m = note.match(/(\d{1,2}):\d{2}/);
  if (!m) return undefined;
  const h = Number(m[1]);
  return h >= 0 && h <= 23 ? h : undefined;
}

async function addInboxNoticeDetails(t: Transaction, e: InboxEntry): Promise<void> {
  const merchant = (e.item.merchant || e.drafts[0]?.note || '').trim();
  const patch: Partial<typeof t> = {};
  if (merchant && (!t.merchant || /^(?:ECPAY|NEWEBPAY|LINEPAY|APPLE\.COM)/i.test(t.merchant))) {
    patch.merchant = merchant.slice(0, 60);
  }
  if (merchant && !isBankBoilerplateNote(merchant) && isBankBoilerplateNote(t.note ?? '')) {
    const cleanTitle = simplifyAutoTitle(merchant, { merchant }).title || merchant;
    patch.note = cleanTitle.slice(0, 200);
  } else {
    const extraParts: string[] = [];
    const hasRealNote = Boolean(t.note?.trim()) && !isBankBoilerplateNote(t.note);
    if (merchant && (!t.note || !t.note.includes(merchant)) && !(hasRealNote && isBankBoilerplateNote(merchant))) {
      extraParts.push(merchant);
    }
    if (e.item.card && !isLineChat(e.item.card) && (!t.note || !t.note.includes(e.item.card)) && !hasRealNote) {
      extraParts.push(e.item.card);
    }
    if (extraParts.length) {
      const joined = extraParts.join(' · ');
      patch.note = (t.note ? `${t.note} · ${joined}` : joined).slice(0, 200);
    }
  }
  if ((t.type === 'expense' || t.type === 'income') && isOtherOrEmptyCategory(t.categoryId)) {
    const eventMs = itemEventMs(e.item);
    const hour = (Number.isFinite(t.ts) && t.ts > 0 ? new Date(t.ts).getHours() : undefined)
      ?? (eventMs !== undefined ? new Date(eventMs).getHours() : undefined)
      ?? extractHourFromNote(patch.note ?? t.note);
    const searchText = [merchant, e.item.merchant, e.drafts[0]?.note, patch.note, t.note].filter(Boolean).join(' ');
    const kind = t.type === 'income' ? 'income' : 'expense';
    const sug = await Dexie.ignoreTransaction(() =>
      suggestCategory(searchText, kind, undefined, merchant || undefined, {
        merchant: merchant || undefined,
        card: e.item.card || undefined,
        hour,
      }),
    ).catch(() => null);
    if (sug?.categoryId && !isOtherOrEmptyCategory(sug.categoryId)) {
      patch.categoryId = sug.categoryId;
    } else if (e.drafts[0]?.categoryId && !isOtherOrEmptyCategory(e.drafts[0].categoryId)) {
      patch.categoryId = e.drafts[0].categoryId;
    }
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

export async function prepareInboxAutoBook(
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
          void import('../aiBackfill').then(({ enqueueAiBackfill }) =>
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
    void import('../opLog').then(({ recordOp }) =>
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
