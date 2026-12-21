import type { FeedbackField } from '@/db/types';
import { formatMoney } from '@/domain/money';
import { shortDate } from '@/domain/nlp';
import {
  getPendingInboxPair,
  itemEventMs,
  needsInboxAccountConfirmation,
  type InboxAiPatch,
  type InboxEntry,
} from '@/services/inbox';
import type { ResolvedDraft } from '@/services/quickentry';
import { useUI } from '@/stores/ui';
import { formatFriendlyDriftWarning, redactNoticeAmounts } from './InboxDecisionUI';

export const snack = (text: string, duration?: number) => useUI.getState().showSnack({ text, duration });
export const noticeClock = new Intl.DateTimeFormat('zh-TW', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
export const itemHmClock = new Intl.DateTimeFormat('zh-TW', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
export const expiryClock = new Intl.DateTimeFormat('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

export type DraftChanges = Pick<Partial<ResolvedDraft>, 'categoryId' | 'accountId'>;
export interface InboxEdits {
  patches: Map<number, DraftChanges>;
  parsed?: ResolvedDraft[];
}
export type InitialDraftSnapshot = Array<{ categoryId?: string; accountId?: string; amount?: number }>;

export interface AttentionBatchGroup {
  key: string;
  merchantLabel: string;
  categoryLabel: string;
  accountLabel: string;
  needsAccountConfirm: boolean;
  entries: InboxEntry[];
}

export function withInboxEdits(entry: InboxEntry, edits?: InboxEdits): InboxEntry {
  if (!edits) return entry;
  return {
    ...entry,
    drafts: (edits.parsed ?? entry.drafts).map((draft, index) => {
      const patch = edits.patches.get(index);
      if (!patch) return draft;
      const appliedRuleIds = { ...draft.appliedRuleIds };
      if (patch.categoryId && patch.categoryId !== draft.categoryId) delete appliedRuleIds.category;
      if (patch.accountId && patch.accountId !== draft.accountId) delete appliedRuleIds.account;
      return { ...draft, ...patch, appliedRuleIds };
    }),
  };
}

export function formatInboxHint(value: string, hideAmounts: boolean): string {
  const friendly = formatFriendlyDriftWarning(value) ?? value;
  return hideAmounts ? redactNoticeAmounts(friendly) : friendly;
}

export function formatInboxMoney(amount: number, currency: string, hideAmounts: boolean): string {
  return hideAmounts ? '••••' : formatMoney(amount, currency);
}

export function formatInboxItemDateTime(item: InboxEntry['item'], fallbackDate: string, today: string): string {
  const stamp = itemEventMs(item);
  const d = shortDate(fallbackDate, today);
  return stamp === undefined ? d : `${d} ${itemHmClock.format(stamp)}`;
}

export function applyInboxAiPatches(
  prev: InboxEntry[] | null,
  patches: InboxAiPatch[],
  options: {
    optimisticRemoved: Set<number>;
    edits: Map<number, InboxEdits>;
    initialDrafts: Map<number, InitialDraftSnapshot>;
  },
): InboxEntry[] | null {
  if (!prev) return prev;
  const byItem = new Map<number, InboxAiPatch[]>();
  for (const p of patches) {
    const list = byItem.get(p.itemId);
    if (list) list.push(p);
    else byItem.set(p.itemId, [p]);
  }
  let touched = false;
  const next = prev.map((entry) => {
    if (options.optimisticRemoved.has(entry.item.id)) return entry;
    const itemPatches = byItem.get(entry.item.id);
    if (!itemPatches) return entry;
    const userEdits = options.edits.get(entry.item.id)?.patches;
    const drafts = [...entry.drafts];
    const initList = options.initialDrafts.get(entry.item.id);
    let review = entry.review;
    let unifiedOpinion = entry.unifiedOpinion;
    let entryTouched = false;
    for (const p of itemPatches) {
      if (p.unifiedOpinion && p.unifiedOpinion !== unifiedOpinion) {
        unifiedOpinion = p.unifiedOpinion;
        entryTouched = true;
      }
      if (p.review && p.review !== review) {
        review = p.review;
        entryTouched = true;
      }
      const cur = drafts[p.draftIdx];
      if (!cur) continue;
      const userCatEdited = Boolean(userEdits?.get(p.draftIdx)?.categoryId);
      const nextCat = p.categoryId && !userCatEdited ? p.categoryId : cur.categoryId;
      const nextCatSrc = p.categoryId && !userCatEdited ? (p.categorySource ?? 'memory') : cur.categorySource;
      const nextNote = p.note ?? cur.note;
      let nextPending = p.aiPending ? { ...cur.aiPending, ...p.aiPending } : (cur.aiPending ? { ...cur.aiPending } : undefined);
      if (nextPending && p.clearAiCategoryPending) nextPending.needCategory = false;
      if (nextPending && p.clearAiTitlePending) nextPending.needTitle = false;
      if (nextPending && !nextPending.needCategory && !nextPending.needTitle) nextPending = undefined;
      if (p.categoryId && !userCatEdited && initList?.[p.draftIdx]) {
        // 同步基準值，避免背景 AI 補分類後使用者未修改就被誤記為 edit_field
        initList[p.draftIdx] = { ...initList[p.draftIdx], categoryId: nextCat };
      }
      if (nextCat !== cur.categoryId || nextNote !== cur.note || nextPending !== cur.aiPending) {
        drafts[p.draftIdx] = { ...cur, categoryId: nextCat, categorySource: nextCatSrc, note: nextNote, aiPending: nextPending };
        entryTouched = true;
      }
    }
    if (entryTouched) touched = true;
    return entryTouched ? { ...entry, drafts, review, unifiedOpinion } : entry;
  });
  return touched ? next : prev;
}

export function collectEditedFields(
  entry: InboxEntry,
  origList: InitialDraftSnapshot,
): Array<{ field: FeedbackField; draftIndex?: number; beforeValue?: string; afterValue?: string }> {
  const editedFields: Array<{ field: FeedbackField; draftIndex?: number; beforeValue?: string; afterValue?: string }> = [];
  entry.drafts.forEach((d, idx) => {
    const orig = origList[idx];
    if (!orig) return;
    const position = idx ? { draftIndex: idx } : {};
    if (d.categoryId !== orig.categoryId) {
      editedFields.push({ field: 'category', ...position, beforeValue: orig.categoryId, afterValue: d.categoryId });
    }
    if (d.accountId !== orig.accountId) {
      editedFields.push({ field: 'account', ...position, beforeValue: orig.accountId, afterValue: d.accountId });
    }
    if (d.amount !== orig.amount) {
      editedFields.push({ field: 'amount', ...position, beforeValue: String(orig.amount ?? ''), afterValue: String(d.amount) });
    }
  });
  return editedFields;
}

export type PendingInboxPair = NonNullable<ReturnType<typeof getPendingInboxPair>>;

export interface InboxGrouping {
  pairs: Map<number, PendingInboxPair>;
  pairedIds: Set<number>;
  pairFor: (e: InboxEntry) => ReturnType<typeof getPendingInboxPair>;
  foldedByHost: Map<number, InboxEntry[]>;
  foldedChildIds: Set<number>;
  visibleAttentionEntries: InboxEntry[];
  ready: InboxEntry[];
  attentionBatchGroups: AttentionBatchGroup[];
}

export function groupInboxEntries(params: {
  entries: InboxEntry[] | null;
  separateIds: Set<number>;
  bookedIds: Set<number>;
  defaultAccountId?: string;
  draftCurrency: (draft: ResolvedDraft) => string;
  accMap: ReadonlyMap<string, { name: string }>;
  catMap: ReadonlyMap<string, { name: string }>;
}): InboxGrouping {
  const { entries, separateIds, bookedIds, defaultAccountId, draftCurrency, accMap, catMap } = params;
  const entriesById = new Map(entries?.map((e) => [e.item.id, e]));
  const pairs = new Map<number, PendingInboxPair>();
  const pairedIds = new Set<number>();
  const pairFor = (e: InboxEntry) => getPendingInboxPair(
    e, entriesById.get(e.item.merge_with_id ?? e.dup?.inboxId ?? -1), draftCurrency,
  );
  const pairCandidates = [...(entries ?? [])].sort(
    (a, b) => Number(Boolean(b.item.merge_with_id)) - Number(Boolean(a.item.merge_with_id)) || a.item.id - b.item.id,
  );
  for (const e of pairCandidates) {
    if (!e.item.merge_with_id && (e.dup?.level !== 'strong' || separateIds.has(e.item.id))) continue;
    const pair = pairFor(e);
    if (!pair || pairedIds.has(pair.first.item.id) || pairedIds.has(pair.second.item.id)) continue;
    pairs.set(e.item.id, pair);
    pairedIds.add(pair.first.item.id);
    pairedIds.add(pair.second.item.id);
  }

  const foldedByHost = new Map<number, InboxEntry[]>();
  const foldedChildIds = new Set<number>();
  for (const e of entries ?? []) {
    if (e.drafts.length !== 0 || e.item.merge_with_id || separateIds.has(e.item.id)) continue;
    if (e.dup?.level !== 'strong' || e.dup.from !== 'inbox' || !e.dup.inboxId) continue;
    const host = entriesById.get(e.dup.inboxId);
    if (!host || host.drafts.length === 0 || pairedIds.has(host.item.id)) continue;
    const list = foldedByHost.get(host.item.id) ?? [];
    list.push(e);
    foldedByHost.set(host.item.id, list);
    foldedChildIds.add(e.item.id);
  }

  // 批次入帳只包含可直接確認的通知。
  const isAttentionEntry = (e: InboxEntry) =>
    Boolean(e.review || e.ambiguous || e.dup || !e.drafts.length || e.matchedDebts?.length || e.matchedRefunds?.length
      || pairedIds.has(e.item.id) || e.item.merge_with_id || separateIds.has(e.item.id)
      || bookedIds.has(e.item.id) || needsInboxAccountConfirmation(e.drafts, defaultAccountId));
  const attentionEntries = entries?.filter(isAttentionEntry) ?? [];
  const visibleAttentionEntries = attentionEntries.filter((e) => !foldedChildIds.has(e.item.id) && (!pairedIds.has(e.item.id) || pairs.has(e.item.id)));
  const ready = entries?.filter((e) => !isAttentionEntry(e)) ?? [];

  // 需注意項目中的「安全可批次」群組：同商家、同類型、同分類、同帳戶且 ≥2 筆，嚴格排除重複/不明/配對/退款/欠款/行銷提示
  const groupMap = new Map<string, AttentionBatchGroup>();
  for (const e of visibleAttentionEntries) {
    if (e.ambiguous || e.dup || e.drafts.length !== 1) continue;
    if (e.matchedDebts?.length || e.matchedRefunds?.length) continue;
    if (pairedIds.has(e.item.id) || e.item.merge_with_id || separateIds.has(e.item.id)) continue;
    if (bookedIds.has(e.item.id) || foldedChildIds.has(e.item.id) || foldedByHost.has(e.item.id)) continue;
    if (e.noticeVerdict?.trust === 'drop') continue;
    if (e.unifiedOpinion?.verdict === 'skip_promo' || e.unifiedOpinion?.verdict === 'duplicate_hint') continue;
    const d = e.drafts[0];
    if (!d || d.kind === 'transfer' || !d.categoryId || !d.accountId || !accMap.has(d.accountId)) continue;
    const merchantLabel = (e.merchantAlias || e.item.merchant || d.note || '').trim();
    const merchantKey = merchantLabel.toLowerCase().replace(/\s+/g, ' ');
    if (!merchantKey) continue;
    const key = `${merchantKey}\0${d.kind}\0${d.categoryId}\0${d.accountId}`;
    const existing = groupMap.get(key);
    if (existing) {
      existing.entries.push(e);
      if (!existing.needsAccountConfirm && needsInboxAccountConfirmation(e.drafts, defaultAccountId)) {
        existing.needsAccountConfirm = true;
      }
    } else {
      groupMap.set(key, {
        key,
        merchantLabel,
        categoryLabel: catMap.get(d.categoryId)?.name ?? '未分類',
        accountLabel: accMap.get(d.accountId)?.name ?? '',
        needsAccountConfirm: needsInboxAccountConfirmation(e.drafts, defaultAccountId),
        entries: [e],
      });
    }
  }
  const attentionBatchGroups = [...groupMap.values()].filter((g) => g.entries.length >= 2);

  return {
    pairs,
    pairedIds,
    pairFor,
    foldedByHost,
    foldedChildIds,
    visibleAttentionEntries,
    ready,
    attentionBatchGroups,
  };
}
