import { useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { Account } from '@/db/types';
import { deleteTransactions, deleteTransfers } from '@/db/repo/ledger';
import { unsettleDebt } from '@/db/repo/plan';
import { saveSetting, type InboxBlockRule } from '@/db/repo/settings';
import { aiParseText } from '@/services/ai';
import {
  ackInbox,
  bookInboxEntries,
  clearInboxBookingReceipt,
  confirmInboxEntry,
  inboxSender,
  markDuplicates,
  mergeDuplicate,
  mergePendingInboxPair,
  needsInboxAccountConfirmation,
  offsetInboxEntryAsRefund,
  settleInboxEntryWithDebt,
  skipInboxEntry,
  syncInboxBlockRulesToServer,
  type InboxEntry,
  type MatchedRefundCandidate,
} from '@/services/inbox';
import { fallbackAccount, resolveDraft } from '@/services/quickentry';
import { useSettings } from '@/stores/settings';
import { ask, snackUndo, useUI } from '@/stores/ui';
import {
  collectEditedFields,
  snack,
  withInboxEdits,
  type AttentionBatchGroup,
  type DraftChanges,
  type InboxEdits,
  type InitialDraftSnapshot,
  type PendingInboxPair,
} from './inboxPageHelpers';

export interface UseInboxActionsParams {
  entries: InboxEntry[] | null;
  setEntries: Dispatch<SetStateAction<InboxEntry[] | null>>;
  editsRef: MutableRefObject<Map<number, InboxEdits>>;
  initialDraftsRef: MutableRefObject<Map<number, InitialDraftSnapshot>>;
  optimisticRemove: (ids: number[]) => void;
  clearOptimisticRemoved: (ids: number[]) => void;
  rollbackRemove: (restored: InboxEntry[]) => void;
  reload: (afterChange?: boolean) => Promise<void>;
  accMap: Map<string, Account>;
  defaultAccountId?: string;
  foldedByHost: Map<number, InboxEntry[]>;
  pairFor: (e: InboxEntry) => PendingInboxPair | undefined;
  pairAccounts: Record<number, string>;
  focusAfterHandling: MutableRefObject<boolean>;
  setMoreId: Dispatch<SetStateAction<number | null>>;
  setBlockEntry: Dispatch<SetStateAction<InboxEntry | null>>;
  setAutomationEntry: Dispatch<SetStateAction<InboxEntry | null>>;
}

export function useInboxActions(params: UseInboxActionsParams) {
  const {
    entries,
    setEntries,
    editsRef,
    initialDraftsRef,
    optimisticRemove,
    clearOptimisticRemoved,
    rollbackRemove,
    reload,
    accMap,
    defaultAccountId,
    foldedByHost,
    pairFor,
    pairAccounts,
    focusAfterHandling,
    setMoreId,
    setBlockEntry,
    setAutomationEntry,
  } = params;

  const [batchBusy, setBatchBusy] = useState(false);
  const batchHandlingRef = useRef(false);
  const beginBatch = () => {
    if (batchHandlingRef.current) return false;
    batchHandlingRef.current = true;
    setBatchBusy(true);
    return true;
  };
  const endBatch = () => { batchHandlingRef.current = false; setBatchBusy(false); };

  const [busyIds, setBusyIds] = useState<Set<number>>(() => new Set());
  const busyIdsRef = useRef<Set<number>>(new Set());
  const beginItem = (ids: number[]) => {
    if (batchHandlingRef.current || ids.some((id) => busyIdsRef.current.has(id))) return false;
    const next = new Set(busyIdsRef.current);
    for (const id of ids) next.add(id);
    busyIdsRef.current = next;
    setBusyIds(next);
    return true;
  };
  const endItem = (ids: number[]) => {
    const next = new Set(busyIdsRef.current);
    for (const id of ids) next.delete(id);
    busyIdsRef.current = next;
    setBusyIds(next);
  };
  const isItemDisabled = (id: number) => batchBusy || busyIds.has(id);

  const [aiBusyId, setAiBusyId] = useState<number | null>(null);

  const updateDraft = (itemId: number, idx: number, patch: DraftChanges) => {
    const edits = editsRef.current.get(itemId) ?? { patches: new Map<number, DraftChanges>() };
    edits.patches.set(idx, { ...edits.patches.get(idx), ...patch });
    editsRef.current.set(itemId, edits);
    setEntries((prev) => prev?.map((entry) => entry.item.id === itemId ? withInboxEdits(entry, edits) : entry) ?? null);
  };

  const applySecondCandidate = (itemId: number, cand: NonNullable<InboxEntry['secondCandidate']>) => {
    updateDraft(itemId, 0, {
      ...(cand.categoryId ? { categoryId: cand.categoryId } : {}),
      ...(cand.accountId ? { accountId: cand.accountId } : {}),
    });
  };

  const edit = (e: InboxEntry) => {
    const d = e.drafts[0];
    const base = { inboxId: String(e.item.id), inboxCard: e.item.card || undefined };
    if (e.drafts.length > 1) useUI.getState().openAdd({ ...base, quickText: e.item.text });
    else if (d) {
      useUI.getState().openAdd({
        ...base, mode: d.kind, amount: String(d.amount), currency: d.currency, date: d.date, time: d.time, accountId: d.accountId, toAccountId: d.toAccountId,
        categoryId: d.categoryId, note: d.note, tagIds: d.tagIds.length ? d.tagIds : undefined, merchant: e.item.merchant || undefined,
      });
    } else useUI.getState().openAdd({ ...base, note: (e.item.merchant || e.item.text).slice(0, 200) });
  };

  const book = async (list: InboxEntry[]) => {
    if (!beginBatch()) return;
    try {
      const r = await bookInboxEntries(list);
      const itemIds = list.map((x) => x.item.id);
      const removed = r.clearedItemIds.length ? r.clearedItemIds : (r.skipped === 0 ? itemIds : []);
      if (removed.length) {
        optimisticRemove(removed);
        clearOptimisticRemoved(removed);
      }
      snackUndo(`已記下 ${r.count} 筆${r.alreadyBooked ? `，${r.alreadyBooked} 則先前已入帳` : ''}${r.skipped ? `，${r.skipped} 則入帳失敗，保留待確認` : ''}${r.ackPending ? `，${r.ackPending} 則已儲存但尚待清除通知` : ''}`, async () => {
        if (r.txIds.length) await deleteTransactions(r.txIds);
        if (r.transferIds.length) await deleteTransfers(r.transferIds);
        await clearInboxBookingReceipt(itemIds);
        await reload(true);
      });
      if (r.skipped > 0 || r.ackPending > 0) void reload(true);
    } catch (e) { snack((e as Error).message); } finally { endBatch(); }
  };

  const confirmBatchGroup = async (g: AttentionBatchGroup) => {
    if (g.needsAccountConfirm) {
      if (!await ask(`要將這 ${g.entries.length} 筆「${g.merchantLabel}」使用「${g.accountLabel}」一次入帳嗎？`)) return;
    }
    await book(g.entries);
  };

  const confirmSingle = async (e: InboxEntry) => {
    if (!beginItem([e.item.id])) return;
    const folded = foldedByHost.get(e.item.id) ?? [];
    const removedEntries = [e, ...folded];
    const removedIds = removedEntries.map((x) => x.item.id);
    let didOptimisticRemove = false;
    try {
      if (needsInboxAccountConfirmation(e.drafts, defaultAccountId)) {
        const usable = e.drafts.every((d) => accMap.has(d.accountId));
        if (!usable) { edit(e); return; }
        const names = [...new Set(e.drafts.map((d) => accMap.get(d.accountId)!.name))].join('、');
        if (!await ask(`要使用「${names}」入帳嗎？可取消後更改付款帳戶。`)) return;
      }
      const editedFields = collectEditedFields(e, initialDraftsRef.current.get(e.item.id) ?? []);
      optimisticRemove(removedIds);
      didOptimisticRemove = true;
      focusAfterHandling.current = true;
      const r = await confirmInboxEntry(e, { editedFields });
      let foldedAckFailed = false;
      if (folded.length && r.count > 0) {
        try {
          const acked = await ackInbox(folded.map((x) => x.item.id));
          if (acked.length < folded.length) foldedAckFailed = true;
        } catch {
          foldedAckFailed = true;
        }
      }
      clearOptimisticRemoved(removedIds);
      snackUndo(`已記下 ${r.count} 筆${r.alreadyBooked ? `，${r.alreadyBooked} 則先前已入帳` : ''}${r.skipped ? `，${r.skipped} 則入帳失敗，保留待確認` : ''}${r.ackPending ? `，${r.ackPending} 則已儲存但尚待清除通知` : ''}`, async () => {
        if (r.txIds.length) await deleteTransactions(r.txIds);
        if (r.transferIds.length) await deleteTransfers(r.transferIds);
        await clearInboxBookingReceipt([e.item.id]);
        await reload(true);
      });
      if (r.skipped > 0) rollbackRemove(removedEntries);
      if (r.skipped > 0 || r.ackPending > 0 || foldedAckFailed) void reload(true);
    } catch (err) {
      if (didOptimisticRemove) rollbackRemove(removedEntries);
      snack((err as Error).message);
    } finally { endItem([e.item.id]); }
  };

  const merge = async (e: InboxEntry) => {
    const pair = pairFor(e);
    const involvedEntries = pair ? [pair.first, pair.second] : [e];
    const involvedIds = involvedEntries.map((x) => x.item.id);
    if (!beginItem(involvedIds)) return;
    let didOptimisticRemove = false;
    try {
      if (pair) {
        const accountId = pairAccounts[pair.first.item.id] ?? pair.chosen.accountId;
        if (!e.item.merge_with_id && (needsInboxAccountConfirmation([pair.chosen], defaultAccountId)
          || pair.first.drafts[0].accountId !== pair.second.drafts[0].accountId)) {
          const account = accMap.get(accountId);
          if (!account) throw new Error('請先選擇有效的付款帳戶，再進行合併');
          if (!await ask(`要將這組通知合併，並使用「${account.name}」入帳一次嗎？`)) return;
        }
        optimisticRemove(involvedIds);
        didOptimisticRemove = true;
        const result = await mergePendingInboxPair(e, pair.first === e ? pair.second : pair.first, accountId);
        clearOptimisticRemoved(involvedIds);
        snack(result.ackPending ? '已入帳，通知清除待同步' : '已合併，記下一筆帳目');
      } else {
        optimisticRemove(involvedIds);
        didOptimisticRemove = true;
        const merged = await mergeDuplicate(e);
        clearOptimisticRemoved(involvedIds);
        if (merged) snack('已合併，沒有重複記帳');
        else rollbackRemove(involvedEntries);
      }
    } catch (err) {
      if (didOptimisticRemove) rollbackRemove(involvedEntries);
      snack((err as Error).message);
      void reload(true);
    } finally { endItem(involvedIds); }
  };

  const settleDebtEntry = async (e: InboxEntry, debtId: string, personName: string) => {
    if (!beginItem([e.item.id])) return;
    optimisticRemove([e.item.id]);
    try {
      const accId = e.drafts[0]?.accountId;
      await settleInboxEntryWithDebt(e, debtId, accId ? { accountId: accId } : undefined);
      clearOptimisticRemoved([e.item.id]);
      snackUndo(`已沖銷 ${personName} 的應收帳款`, async () => {
        await unsettleDebt(debtId);
        await clearInboxBookingReceipt([e.item.id]);
        await reload(true);
      });
    } catch (err) {
      rollbackRemove([e]);
      snack((err as Error).message);
    } finally {
      endItem([e.item.id]);
    }
  };

  const offsetRefundEntry = async (e: InboxEntry, cand: MatchedRefundCandidate) => {
    if (!beginItem([e.item.id])) return;
    optimisticRemove([e.item.id]);
    try {
      const res = await offsetInboxEntryAsRefund(e, cand.txId);
      clearOptimisticRemoved([e.item.id]);
      const md = cand.date.slice(5).replace('-', '/');
      const label = cand.merchant || cand.note || '原消費';
      snackUndo(`已抵銷 ${md} ${label} 消費`, async () => {
        await deleteTransactions([res.txId]);
        await clearInboxBookingReceipt([e.item.id]);
        await reload(true);
      });
    } catch (err) {
      rollbackRemove([e]);
      snack((err as Error).message);
    } finally {
      endItem([e.item.id]);
    }
  };

  const blockNotice = async (rule: InboxBlockRule) => {
    if (!beginBatch()) return;
    try {
      const current = useSettings.getState().inbox;
      const rules = current.blockRules ?? [];
      const next = rules.some((other) => other.field === rule.field && other.value.toLowerCase() === rule.value.toLowerCase())
        ? current : { ...current, blockRules: [...rules, rule] };
      await saveSetting('inbox', next);
      useSettings.setState({ inbox: next });
      void syncInboxBlockRulesToServer(next, true);
      setBlockEntry(null);
      await reload(true);
      snack('已儲存封鎖條件');
    } catch (error) { snack((error as Error).message); }
    finally { endBatch(); }
  };

  const allowSender = async (entry: InboxEntry) => {
    const sender = inboxSender(entry.item);
    if (!sender || !beginBatch()) return;
    try {
      if (!await ask(`要信任「${sender}」嗎？符合條件的通知可能直接入帳，即使未開啟全域自動入帳。`)) return;
      const current = useSettings.getState().inbox;
      if (current.whitelist.some((name) => name.normalize('NFKC').toLowerCase() === sender.normalize('NFKC').toLowerCase())) {
        setAutomationEntry(null);
        snack('此發送者已在白名單');
        return;
      }
      const next = { ...current, whitelist: [...current.whitelist, sender] };
      await saveSetting('inbox', next);
      useSettings.setState({ inbox: next });
      setAutomationEntry(null);
      snack('已加入白名單');
      await reload(true);
    } catch (error) { snack((error as Error).message); }
    finally { endBatch(); }
  };

  /** 規則看不懂的簡訊／通知：請 AI 解析成草稿（扣 1 點額度）。解析結果只改在畫面上，確認記帳才會寫入帳本 */
  const aiParse = async (e: InboxEntry) => {
    setAiBusyId(e.item.id);
    try {
      const { drafts } = await aiParseText((e.item.text || e.item.merchant).trim());
      if (!drafts.length) { snack('Cilo 也看不出金額，請手動記'); return; }
      const fb = await fallbackAccount();
      const list = await Promise.all(drafts.map((d) => resolveDraft(d, fb)));
      const next = (entries ?? []).map((x) => ({ ...x, ...(x.item.id === e.item.id ? { drafts: list } : {}) }));
      await markDuplicates(next);
      const edits = editsRef.current.get(e.item.id) ?? { patches: new Map<number, DraftChanges>() };
      editsRef.current.set(e.item.id, { ...edits, parsed: list });
      const duplicate = next.find(({ item }) => item.id === e.item.id)?.dup;
      setEntries((prev) => prev?.map((entry) => entry.item.id === e.item.id
        ? withInboxEdits({ ...entry, dup: duplicate }, editsRef.current.get(e.item.id)) : entry) ?? null);
      snack('AI 已解析，確認後按「記帳」');
    } catch (err) { snack((err as Error).message); } finally { setAiBusyId(null); }
  };

  const skip = async (e: InboxEntry, reason: 'non_tx' | 'duplicate' | 'ignore') => {
    if (!beginItem([e.item.id])) return;
    setMoreId((cur) => (cur === e.item.id ? null : cur));
    optimisticRemove([e.item.id]);
    focusAfterHandling.current = true;
    try {
      await skipInboxEntry(e, reason);
      clearOptimisticRemoved([e.item.id]);
    } catch (err) {
      rollbackRemove([e]);
      snack(`略過失敗，通知仍保留：${(err as Error).message}`);
    } finally { endItem([e.item.id]); }
  };

  return {
    batchBusy,
    batchHandlingRef,
    isItemDisabled,
    aiBusyId,
    updateDraft,
    applySecondCandidate,
    edit,
    book,
    confirmBatchGroup,
    confirmSingle,
    merge,
    settleDebtEntry,
    offsetRefundEntry,
    blockNotice,
    allowSender,
    aiParse,
    skip,
  };
}
