/**
 * 自動記帳收件匣：
 * ① 預計扣款：週期帳目的待確認 + 看起來是固定扣款、預計日到了的項目
 * ② 待確認：捷徑送來的交易、通知、Siri 一句話 → 一鍵記帳、編輯後記帳、略過
 * （iPhone 捷徑設定已獨立至「設定」→「加入 iPhone 捷徑」）
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { categoryLabel, useAccounts, useCategories } from '@/app/hooks';
import { db } from '@/db/schema';
import type { FeedbackField } from '@/db/types';
import { formatMoney, fromMinor, toMinor } from '@/domain/money';
import { cleanDisplayNote } from '@/domain/displayNote';
import { shortDate } from '@/domain/nlp';
import { todayKey } from '@/domain/period';
import { deleteTransactions, deleteTransfers } from '@/db/repo/ledger';
import { unsettleDebt } from '@/db/repo/plan';
import {
  ackInbox, bookInboxEntries, clearInboxBookingReceipt, confirmInboxEntry, effectiveChannelSource, evaluateInboxAutoBook, getChannelHealthAlerts, getInboxSyncState, getPendingInboxPair, inboxExpiresAt, inboxExpiresSoon, inboxSender, itemEventMs, mergeDuplicate, mergePendingInboxPair, loadInbox, markDuplicates, needsInboxAccountConfirmation, offsetInboxEntryAsRefund, readCachedInboxEntries, settleInboxEntryWithDebt, skipInboxEntry, SOURCE_LABEL, syncInboxBlockRulesToServer, useInboxCount,
  type ChannelHealthAlert,
  type InboxAiPatch,
  type InboxEntry,
  type MatchedRefundCandidate,
} from '@/services/inbox';
import { INBOX_PENDING_SNAPSHOT, type InboxPendingSnapshot } from '@/services/inboxCount';
import { listInboxHistory } from '@/services/inboxHistory';
import { saveSetting, type InboxBlockRule } from '@/db/repo/settings';
import { aiEnabledLocally, aiParseText } from '@/services/ai';
import { inboxBookingOutcome } from '@/services/decisionLog';
import { fallbackAccount, resolveDraft, travelDraftDefaults, type ResolvedDraft } from '@/services/quickentry';
import { snackUndo, useUI, ask } from '@/stores/ui';
import { AUTH_ENABLED } from '@/stores/auth';
import { useSettings } from '@/stores/settings';
import { EmptyState, SkeletonRows } from '@/ui/controls';
import { CustomSelect } from '@/ui/form';
import { Sheet } from '@/ui/Sheet';
import { Collapse } from '@/ui/Collapse';
import { SwipeRow } from '@/ui/SwipeRow';
import { AiMark, CatIcon, Icon } from '@/ui/Icon';
import { bookForecast, confirmRulePending, loadForecast, skipForecast, skipRulePending, type ForecastData } from '@/services/forecast';
import type { ForecastItem } from '@/domain/forecast';
import { blankRule, RuleEditorSheet, type RuleDraft } from '@/features/settings/RuleEditorSheet';
import { formatFriendlyDriftWarning, InboxBlockSheet, InboxDecisionMeta, redactNoticeAmounts, ScopeRuleSheet, SplitSkipControl } from './InboxDecisionUI';
import { InboxHistoryPanel } from './InboxHistoryPanel';

const snack = (text: string, duration?: number) => useUI.getState().showSnack({ text, duration });
const noticeClock = new Intl.DateTimeFormat('zh-TW', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const itemHmClock = new Intl.DateTimeFormat('zh-TW', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const expiryClock = new Intl.DateTimeFormat('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
type DraftChanges = Pick<Partial<ResolvedDraft>, 'categoryId' | 'accountId'>;
interface InboxEdits { patches: Map<number, DraftChanges>; parsed?: ResolvedDraft[] }

function withInboxEdits(entry: InboxEntry, edits?: InboxEdits): InboxEntry {
  if (!edits) return entry;
  return { ...entry, drafts: (edits.parsed ?? entry.drafts).map((draft, index) => {
    const patch = edits.patches.get(index);
    if (!patch) return draft;
    const appliedRuleIds = { ...draft.appliedRuleIds };
    if (patch.categoryId && patch.categoryId !== draft.categoryId) delete appliedRuleIds.category;
    if (patch.accountId && patch.accountId !== draft.accountId) delete appliedRuleIds.account;
    return { ...draft, ...patch, appliedRuleIds };
  }) };
}

export default function InboxPage() {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const { list: accounts, map: accMap } = useAccounts();
  const { all: categories, map: catMap } = useCategories();
  const count = useInboxCount((s) => s.n);
  const [entries, setEntries] = useState<InboxEntry[] | null>(null);
  const [healthAlerts, setHealthAlerts] = useState<ChannelHealthAlert[]>([]);
  const [loadError, setLoadError] = useState('');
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

  const [fcBusyIds, setFcBusyIds] = useState<Set<string>>(() => new Set());
  const fcBusyIdsRef = useRef<Set<string>>(new Set());
  const beginFc = (key: string) => {
    if (batchHandlingRef.current || fcBusyIdsRef.current.has(key)) return false;
    const next = new Set(fcBusyIdsRef.current);
    next.add(key);
    fcBusyIdsRef.current = next;
    setFcBusyIds(next);
    return true;
  };
  const endFc = (key: string) => {
    const next = new Set(fcBusyIdsRef.current);
    next.delete(key);
    fcBusyIdsRef.current = next;
    setFcBusyIds(next);
  };

  const optimisticRemovedRef = useRef<Set<number>>(new Set());
  const optimisticRemove = (ids: number[]) => {
    for (const id of ids) optimisticRemovedRef.current.add(id);
    const idSet = new Set(ids);
    setEntries((prev) => (prev ? prev.filter((x) => !idSet.has(x.item.id)) : prev));
  };
  const clearOptimisticRemoved = (ids: number[]) => {
    for (const id of ids) optimisticRemovedRef.current.delete(id);
  };
  const rollbackRemove = (restored: InboxEntry[]) => {
    const idSet = new Set(restored.map((x) => x.item.id));
    for (const id of idSet) optimisticRemovedRef.current.delete(id);
    setEntries((prev) => {
      if (!prev) return prev;
      const existingIds = new Set(prev.map((x) => x.item.id));
      const toAdd = restored.filter((x) => !existingIds.has(x.item.id));
      return toAdd.length ? [...toAdd, ...prev].sort((a, b) => a.item.id - b.item.id) : prev;
    });
  };
  const [ruleDraft, setRuleDraft] = useState<RuleDraft | null>(null);
  const [scopeEntry, setScopeEntry] = useState<InboxEntry | null>(null);
  const [automationEntry, setAutomationEntry] = useState<InboxEntry | null>(null);
  const [blockEntry, setBlockEntry] = useState<InboxEntry | null>(null);
  const tab = params.get('tab') === 'history' ? 'history' : 'pending';
  const setTab = (next: 'pending' | 'history') => setParams(next === 'history' ? { tab: next } : {}, { replace: true });
  const [expandedIds, setExpandedIds] = useState<Set<number>>(() => new Set());
  const [foldedOpenIds, setFoldedOpenIds] = useState<Set<number>>(() => new Set());
  const [separateIds, setSeparateIds] = useState<Set<number>>(() => new Set());
  const [pairAccounts, setPairAccounts] = useState<Record<number, string>>({});
  const [moreId, setMoreId] = useState<number | null>(null);
  const [fcMoreId, setFcMoreId] = useState<string | null>(null);
  const initialDraftsRef = useRef<Map<number, Array<{ categoryId?: string; accountId?: string; amount?: number }>>>(new Map());
  const editsRef = useRef(new Map<number, InboxEdits>());
  const focusAfterHandling = useRef(false);
  const listRef = useRef<HTMLElement>(null);
  const today = todayKey();
  const inboxSettings = useSettings((s) => s.inbox);
  const { defaultAccountId } = inboxSettings;
  const baseCurrency = useSettings((s) => s.baseCurrency);
  const hideAmounts = useSettings((s) => s.hideAmounts);
  const inboxHint = (value: string) => {
    const friendly = formatFriendlyDriftWarning(value) ?? value;
    return hideAmounts ? redactNoticeAmounts(friendly) : friendly;
  };
  const inboxMoney = (amount: number, currency: string) => hideAmounts ? '••••' : formatMoney(amount, currency);
  const travelProjectId = useSettings((s) => s.travelModeProjectId);
  const travelProject = useLiveQuery(() => travelProjectId ? db.projects.get(travelProjectId) : undefined, [travelProjectId]);
  const draftCurrency = (draft: ResolvedDraft) =>
    travelDraftDefaults(draft, travelProject, accMap.get(draft.accountId)?.currency ?? baseCurrency, baseCurrency).currency;
  const accountOptions = accounts
    .filter((a) => !a.archived && !a.deletedAt && a.type !== 'loan' && a.type !== 'brokerage')
    .map((a) => ({ value: a.id, label: a.name }));

  const formatItemDateTime = (item: InboxEntry['item'], fallbackDate: string) => {
    const stamp = itemEventMs(item);
    const d = shortDate(fallbackDate, today);
    return stamp === undefined ? d : `${d} ${itemHmClock.format(stamp)}`;
  };
  const toggleFolded = (id: number) => {
    setFoldedOpenIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const history = useLiveQuery(() => (tab === 'history' ? listInboxHistory() : Promise.resolve([])), [tab]);
  const quickHistoryCount = useLiveQuery(async () => {
    const [txCount, trCount] = await Promise.all([
      db.transactions.where('id').startsWith('inbox-').filter((t) => !t.deletedAt && !t.transferId).count(),
      db.transfers.where('id').startsWith('inbox-').filter((t) => !t.deletedAt).count(),
    ]);
    return txCount + trCount;
  }, [], 0);
  const historyCount = tab === 'history' && history !== undefined ? history.length : quickHistoryCount;
  const pendingSnapshot = useLiveQuery(() => db.meta.get(INBOX_PENDING_SNAPSHOT), [])?.value as InboxPendingSnapshot | undefined;
  const entryIdKeys = useMemo(() => (entries ?? []).map((e) => String(e.item.id)), [entries]);
  const entryIdSig = entryIdKeys.join(',');
  const bookedIds = useLiveQuery(async () => {
    if (!entryIdKeys.length) return new Set<number>();
    const rows = await db.auto_decisions.where('inboxItemId').anyOf(entryIdKeys).toArray();
    return new Set(rows.filter((decision) => inboxBookingOutcome(decision) && decision.inboxItemId).map((decision) => Number(decision.inboxItemId)));
  }, [entryIdSig], new Set<number>());
  useEffect(() => {
    const staleBooked = (entries ?? []).filter((e) => bookedIds.has(e.item.id) && !e.item.merge_with_id).map((e) => e.item.id);
    if (!staleBooked.length) return;
    const t = window.setTimeout(() => { void ackInbox(staleBooked).catch(() => undefined); }, 2000);
    return () => window.clearTimeout(t);
  }, [entries, bookedIds]);
  useEffect(() => {
    if (batchBusy || !focusAfterHandling.current) return;
    focusAfterHandling.current = false;
    if (!document.activeElement || document.activeElement === document.body) {
      const target = listRef.current?.querySelector<HTMLElement>('.inbox-row-trigger')
        ?? listRef.current?.querySelector<HTMLElement>('.inbox-tab.active');
      target?.focus({ preventScroll: true });
    }
  }, [entries, batchBusy]);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const expiringCount = entries?.filter(({ item }) => inboxExpiresSoon(now, inboxExpiresAt(item))).length ?? 0;
  const expiredCount = pendingSnapshot?.expiredCount ?? 0;
  const toggleExpand = (id: number) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const expiryLabel = (item: InboxEntry['item']) => {
    const expiry = inboxExpiresAt(item);
    if (expiry === undefined) return null;
    const pastDue = expiry < now;
    if (!pastDue && !inboxExpiresSoon(now, expiry)) return null;
    return <> · <time className="inbox-expiry-soon" dateTime={new Date(expiry).toISOString()}>
      {pastDue ? '即將自動清除' : `${expiryClock.format(expiry)} 後自動清除`}
    </time></>;
  };

  const updateDraft = (itemId: number, idx: number, patch: DraftChanges) => {
    const edits = editsRef.current.get(itemId) ?? { patches: new Map<number, DraftChanges>() };
    edits.patches.set(idx, { ...edits.patches.get(idx), ...patch });
    editsRef.current.set(itemId, edits);
    setEntries((prev) => prev?.map((entry) => entry.item.id === itemId ? withInboxEdits(entry, edits) : entry) ?? null);
  };

  // 預計扣款：週期帳目的待確認 + 看起來是固定扣款、預計日到了的項目（本機推算）
  const [fc, setFc] = useState<ForecastData | null>(null);
  const loadFc = useCallback(() => loadForecast().then(setFc, () => setFc({ rules: [], predicted: [] })), []);
  useEffect(() => { void loadFc(); }, [loadFc]);
  const fcRun = async (key: string, fn: () => Promise<unknown>, optimisticUpdate?: () => void) => {
    if (!beginFc(key)) return;
    optimisticUpdate?.();
    try { await fn(); } catch (e) { snack((e as Error).message); void loadFc(); } finally { endFc(key); }
  };
  const bookFc = (p: ForecastItem) => fcRun(
    `pred:${p.id}`,
    async () => {
      const id = await bookForecast(p);
      snackUndo(`已記下 ${p.name} ${inboxMoney(p.amountMinor, p.currency)}`, async () => { await deleteTransactions([id]); await loadFc(); });
    },
    () => setFc((prev) => (prev ? { ...prev, predicted: prev.predicted.filter((x) => x.id !== p.id) } : prev)),
  );
  const editFc = (p: ForecastItem) => useUI.getState().openAdd({
    mode: 'expense', amount: fromMinor(p.amountMinor, p.currency).toString(), date: p.dueDate, accountId: p.accountId, categoryId: p.categoryId, note: p.name,
  });
  const fcCount = (fc?.rules.length ?? 0) + (fc?.predicted.length ?? 0);

  const reloadRevision = useRef(0);
  const loadingEntries = useRef<Promise<InboxEntry[]> | null>(null);
  const reload = useCallback(async (afterChange = false) => {
    if (!AUTH_ENABLED) {
      setEntries([]);
      setLoadError('');
      return;
    }
    const revision = ++reloadRevision.current;
    try {
      const previous = loadingEntries.current;
      const request = previous && afterChange
        ? previous.catch(() => undefined).then(() => loadInbox())
        : previous ?? loadInbox();
      loadingEntries.current = request;
      const loaded = await request;
      if (revision !== reloadRevision.current) return;
      const map = new Map<number, Array<{ categoryId?: string; accountId?: string; amount?: number }>>();
      for (const item of loaded) {
        map.set(item.item.id, item.drafts.map((d) => ({ categoryId: d.categoryId, accountId: d.accountId, amount: d.amount })));
      }
      initialDraftsRef.current = map;
      const activeIds = new Set(loaded.map(({ item }) => item.id));
      for (const id of editsRef.current.keys()) if (!activeIds.has(id)) editsRef.current.delete(id);
      const visibleLoaded = loaded.filter((entry) => !optimisticRemovedRef.current.has(entry.item.id));
      setEntries(visibleLoaded.map((entry) => withInboxEdits(entry, editsRef.current.get(entry.item.id))));
      setLoadError('');
      void getChannelHealthAlerts().then(setHealthAlerts).catch(() => undefined);
    } catch (e) {
      if (revision !== reloadRevision.current) return;
      const msg = (e as Error)?.message;
      if (msg) {
        setLoadError(msg);
        return;
      }
      const state = await getInboxSyncState().catch(() => ({ lastSyncAt: null, lastError: null }));
      if (revision === reloadRevision.current) setLoadError(state.lastError || '無法連線到伺服器');
    } finally {
      if (revision === reloadRevision.current) loadingEntries.current = null;
    }
  }, []);
  const prevCountRef = useRef(count);
  useEffect(() => {
    if (!AUTH_ENABLED) return;
    let alive = true;
    void readCachedInboxEntries().then((cached) => {
      if (!alive || !cached?.length) return;
      const visible = cached.filter((entry) => !optimisticRemovedRef.current.has(entry.item.id));
      if (!visible.length) return;
      setEntries((prev) => (prev === null ? visible.map((entry) => withInboxEdits(entry, editsRef.current.get(entry.item.id))) : prev));
    }).catch(() => undefined);
    return () => { alive = false; };
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);
  useEffect(() => {
    if (count > prevCountRef.current) void reload();
    prevCountRef.current = count;
  }, [count, reload]);
  useEffect(() => {
    const onAiUpdated = (ev: Event) => {
      const patches = (ev as CustomEvent<InboxAiPatch[]>).detail;
      if (!Array.isArray(patches) || !patches.length) return;
      const byItem = new Map<number, InboxAiPatch[]>();
      for (const p of patches) {
        const list = byItem.get(p.itemId);
        if (list) list.push(p);
        else byItem.set(p.itemId, [p]);
      }
      setEntries((prev) => {
        if (!prev) return prev;
        let touched = false;
        const next = prev.map((entry) => {
          if (optimisticRemovedRef.current.has(entry.item.id)) return entry;
          const itemPatches = byItem.get(entry.item.id);
          if (!itemPatches) return entry;
          const userEdits = editsRef.current.get(entry.item.id)?.patches;
          const drafts = [...entry.drafts];
          const initList = initialDraftsRef.current.get(entry.item.id);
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
      });
    };
    window.addEventListener('aster:inbox-ai-updated', onAiUpdated);
    return () => { window.removeEventListener('aster:inbox-ai-updated', onAiUpdated); };
  }, []);
  useEffect(() => {
    const onRefresh = () => { void reload(); };
    const onVis = () => { if (document.visibilityState === 'visible') void reload(); };
    window.addEventListener('aster:inbox-refresh', onRefresh);
    window.addEventListener('focus', onRefresh);
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.removeEventListener('aster:inbox-refresh', onRefresh);
      window.removeEventListener('focus', onRefresh);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [reload]);

  const entriesById = new Map(entries?.map((e) => [e.item.id, e]));
  const pairs = new Map<number, NonNullable<ReturnType<typeof getPendingInboxPair>>>();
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
  type AttentionBatchGroup = {
    key: string;
    merchantLabel: string;
    categoryLabel: string;
    accountLabel: string;
    needsAccountConfirm: boolean;
    entries: InboxEntry[];
  };
  const attentionBatchGroups: AttentionBatchGroup[] = (() => {
    const map = new Map<string, AttentionBatchGroup>();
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
      const existing = map.get(key);
      if (existing) {
        existing.entries.push(e);
        if (!existing.needsAccountConfirm && needsInboxAccountConfirmation(e.drafts, defaultAccountId)) {
          existing.needsAccountConfirm = true;
        }
      } else {
        map.set(key, {
          key,
          merchantLabel,
          categoryLabel: catMap.get(d.categoryId)?.name ?? '未分類',
          accountLabel: accMap.get(d.accountId)?.name ?? '',
          needsAccountConfirm: needsInboxAccountConfirmation(e.drafts, defaultAccountId),
          entries: [e],
        });
      }
    }
    return [...map.values()].filter((g) => g.entries.length >= 2);
  })();

  const confirmBatchGroup = async (g: AttentionBatchGroup) => {
    if (g.needsAccountConfirm) {
      if (!await ask(`要將這 ${g.entries.length} 筆「${g.merchantLabel}」使用「${g.accountLabel}」一次入帳嗎？`)) return;
    }
    await book(g.entries);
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
      const origList = initialDraftsRef.current.get(e.item.id) ?? [];
      const editedFields: Array<{ field: FeedbackField; draftIndex?: number; beforeValue?: string; afterValue?: string }> = [];
      e.drafts.forEach((d, idx) => {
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

  const applySecondCandidate = (itemId: number, cand: NonNullable<InboxEntry['secondCandidate']>) => {
    updateDraft(itemId, 0, {
      ...(cand.categoryId ? { categoryId: cand.categoryId } : {}),
      ...(cand.accountId ? { accountId: cand.accountId } : {}),
    });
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
  const [aiBusyId, setAiBusyId] = useState<number | null>(null);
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

  const renderNoticeMenu = (entry: InboxEntry, onEdit: () => void) => {
    const itemDisabled = isItemDisabled(entry.item.id);
    return (
      <div className="inbox-more-menu">
        <button type="button" className="btn-secondary" disabled={itemDisabled} onClick={() => { setMoreId(null); onEdit(); }}>編輯</button>
        <button type="button" className="btn-secondary" disabled={itemDisabled} onClick={() => { setMoreId(null); setAutomationEntry(entry); }}>自動化</button>
        <button type="button" className="btn-secondary" disabled={itemDisabled} onClick={() => { setMoreId(null); setBlockEntry(entry); }}>封鎖</button>
        <SplitSkipControl disabled={itemDisabled} onSkip={(reason) => skip(entry, reason)} />
      </div>
    );
  };

  const renderEntryRow = (e: InboxEntry) => {
    const src = SOURCE_LABEL[effectiveChannelSource(e.item)] ?? SOURCE_LABEL.other;
    const isExpanded = expandedIds.has(e.item.id);
    const detailsId = `inbox-details-${e.item.id}`;
    const isMoreOpen = moreId === e.item.id;
    const accountNeedsReview = needsInboxAccountConfirmation(e.drafts, defaultAccountId);
    const canQuickBook = e.drafts.length > 0 && e.dup?.level !== 'strong' && !e.review && !accountNeedsReview && !e.item.merge_with_id;
    const itemDisabled = isItemDisabled(e.item.id);
    const pair = pairs.get(e.item.id);
    if (pair) {
      const { first, second, chosen } = pair;
      const pairDisabled = isItemDisabled(first.item.id) || isItemDisabled(second.item.id);
      const accountId = pairAccounts[first.item.id] ?? chosen.accountId;
      const currency = draftCurrency(chosen);
      const reserved = Boolean(e.item.merge_with_id);
      const confirmAccount = !reserved && (needsInboxAccountConfirmation([chosen], defaultAccountId)
        || first.drafts[0].accountId !== second.drafts[0].accountId);
      return (
        <div key={e.item.id} className="row inbox-card-row">
          <div className="inbox-row-top">
            <button type="button" className="inbox-row-main inbox-row-trigger touch-action-row" data-notice-id={e.item.id} aria-expanded={isExpanded} aria-controls={detailsId} onClick={() => toggleExpand(e.item.id)}>
              <span className="inbox-row-title">{cleanDisplayNote(chosen.note, '可能是同一筆交易').title}</span>
              <span className="inbox-row-meta">{reserved ? '已登記合併' : '疑似同一筆交易'} · {accMap.get(accountId)?.name ?? '未選帳戶'} · <span className="inbox-detail-link">{isExpanded ? '收合判斷細節 ▴' : '判斷細節 ▾'}</span></span>
            </button>
            <span className={`num inbox-row-amt ${chosen.kind === 'income' ? 'cf-in' : 'cf-out'}`}>{inboxMoney(toMinor(chosen.amount, currency), currency)}</span>
          </div>
          {[first, second].map(({ item, drafts: [draft] }) => {
            const stamp = itemEventMs(item);
            const accountName = accMap.get(draft.accountId)?.name ?? '未選帳戶';
            const details = [
              SOURCE_LABEL[effectiveChannelSource(item)]?.label ?? SOURCE_LABEL.other.label,
              item.card === accountName ? accountName : [item.card, accountName].filter(Boolean).join('／'),
              [shortDate(draft.date, today), stamp === undefined ? '' : noticeClock.format(stamp)].filter(Boolean).join(' '),
              item.merchant || draft.note,
              inboxMoney(toMinor(draft.amount, currency), currency),
            ];
            return <div key={item.id} className="inbox-note-bar">{details.join(' · ')}{expiryLabel(item)}</div>;
          })}
          <Collapse id={detailsId} open={isExpanded}>
            <div className="inbox-inline-editor">
              {[first, second].map((entry) => (
                <div key={entry.item.id}>
                  <strong>{SOURCE_LABEL[effectiveChannelSource(entry.item)]?.label ?? SOURCE_LABEL.other.label}</strong>
                  <InboxDecisionMeta entry={entry} disposition={evaluateInboxAutoBook(entry, inboxSettings)} />
                </div>
              ))}
            </div>
          </Collapse>
          {confirmAccount && (
            <div className="inbox-note-bar">
              <CustomSelect
                className="mini-select"
                title="確認合併後的付款帳戶"
                aria-label="確認合併後的付款帳戶"
                value={accountId}
                options={accountOptions}
                onChange={(id) => setPairAccounts((selected) => ({ ...selected, [first.item.id]: id }))}
              />
            </div>
          )}
          <div className="inbox-row-actions">
            <button type="button" className="btn-primary" disabled={pairDisabled} onClick={() => void merge(e)}>{reserved ? '重試合併' : '合併成一筆'}</button>
            {!reserved && <button type="button" className="btn-secondary" disabled={pairDisabled} onClick={() => setSeparateIds((ids) => new Set([...ids, first.item.id, second.item.id]))}>分開確認</button>}
          </div>
        </div>
      );
    }
    if (pairedIds.has(e.item.id) || foldedChildIds.has(e.item.id)) return null;
    if (bookedIds.has(e.item.id) && !e.item.merge_with_id) return null;

    if (!e.drafts.length) {
      return (
        <SwipeRow
          key={e.item.id}
          flat
          disabled={itemDisabled}
          revealDelete
          action={{ label: '略過', icon: 'close', tone: 'neutral' }}
          onDelete={() => void skip(e, 'ignore')}
        >
          <div className="row inbox-card-row">
            <div className="inbox-row-top">
              <span className="cat-icon sm" aria-hidden="true"><CatIcon icon="inbox" size={16} /></span>
              <button type="button" className="inbox-row-main inbox-row-trigger touch-action-row" data-swipe-handle data-notice-id={e.item.id} aria-expanded={isExpanded} aria-controls={detailsId} onClick={() => toggleExpand(e.item.id)}>
                <span className="inbox-row-title">{cleanDisplayNote(e.item.merchant || e.item.text.slice(0, 40), '（沒有內容）').title}</span>
                <span className="inbox-row-meta">{formatItemDateTime(e.item, e.item.occurred || today)} · {src.label} · <span className="inbox-detail-link">{isExpanded ? '收合判斷細節 ▴' : '判斷細節 ▾'}</span>{expiryLabel(e.item)}</span>
              </button>
            </div>
            {(e.review || !e.drafts.length) && (
              e.driftWarning && e.review === e.driftWarning ? (
                <div className="inbox-drift-inline" role="note">{inboxHint(e.review)}</div>
              ) : (
                <div className="inbox-note-bar warning" role="note">
                  {inboxHint(e.review || '無法辨識金額，請手動補填')}
                </div>
              )
            )}
            {e.dup && (
              <div className={`inbox-note-bar${e.dup.level === 'strong' ? ' warning' : ''}`} role="note">
                {e.dup.level === 'strong' ? '可能重複：' : '金額相同：'}
                {e.dup.from === 'ledger' ? `帳本裡已有 ${e.dup.label}` : `和 ${e.dup.label}是同一次消費？`}
              </div>
            )}
            <div className="inbox-row-actions">
              {e.dup?.from === 'ledger' && (
                <button type="button" className="btn-secondary" disabled={itemDisabled} onClick={() => void merge(e)}>合併</button>
              )}
              {e.dup?.from === 'inbox' && (
                <button type="button" className="btn-secondary" disabled={itemDisabled} onClick={() => void skip(e, 'duplicate')}>標為重複</button>
              )}
              {aiEnabledLocally() && !useSettings.getState().inbox.aiAutoParse && (e.item.text || e.item.merchant) && (
                <button type="button" className="btn-secondary" disabled={aiBusyId === e.item.id} onClick={() => void aiParse(e)}>
                  {aiBusyId === e.item.id ? '解析中…' : <><AiMark /> Cilo 解析</>}
                </button>
              )}
              <button type="button" className="btn-primary" onClick={() => edit(e)}>手動入帳</button>
              <button
                type="button"
                className="btn-secondary inbox-more-btn"
                aria-label="更多操作"
                aria-expanded={isMoreOpen}
                onClick={() => setMoreId(isMoreOpen ? null : e.item.id)}
              >
                ⋯
              </button>
            </div>
            <Collapse id={detailsId} open={isExpanded}>
              <div className="inbox-inline-editor"><InboxDecisionMeta entry={e} disposition={evaluateInboxAutoBook(e, inboxSettings)} /></div>
            </Collapse>
            {isMoreOpen && renderNoticeMenu(e, () => edit(e))}
          </div>
        </SwipeRow>
      );
    }

    return (
      <SwipeRow
        key={e.item.id}
        flat
        disabled={itemDisabled}
        revealDelete
        leftAction={canQuickBook ? { label: '入帳', icon: 'check', tone: 'accent' } : undefined}
        action={{ label: '略過', icon: 'close', tone: 'neutral' }}
        onEdit={canQuickBook ? () => void confirmSingle(e) : undefined}
        onDelete={() => void skip(e, 'ignore')}
      >
        {e.drafts.map((d, i) => {
          const c = d.categoryId ? catMap.get(d.categoryId) : undefined;
          const acc = accMap.get(d.accountId);
          const cur = d.currency ?? acc?.currency ?? 'TWD';
          const isLast = i === e.drafts.length - 1;
          return (
            <div key={`${e.item.id}-${i}`} className="row inbox-card-row">
              <div className="inbox-row-top">
                <span className="cat-icon sm" style={{ ['--c' as string]: c?.color }} aria-hidden="true">
                  <CatIcon icon={d.kind === 'transfer' ? 'repeat' : c?.icon ?? 'sparkles'} size={16} />
                </span>
                <button type="button" className="inbox-row-main inbox-row-trigger touch-action-row" data-swipe-handle data-notice-id={e.item.id} aria-expanded={isExpanded} aria-controls={`${detailsId}-${i}`} onClick={() => toggleExpand(e.item.id)}>
                  <span className="inbox-row-title">{cleanDisplayNote(d.note, c?.name || src.label).title}</span>
                  <span className="inbox-row-meta">
                    {formatItemDateTime(e.item, d.date)} · {acc?.name ?? '未選帳戶'} · {src.label} · <span className="inbox-detail-link">{isExpanded ? '收合判斷細節 ▴' : '判斷細節 ▾'}</span>{expiryLabel(e.item)}
                  </span>
                </button>
                <div className="inbox-row-right">
                  <span className={`num inbox-row-amt ${d.kind === 'income' ? 'cf-in' : 'cf-out'}`}>
                    {inboxMoney(toMinor(d.amount, cur), cur)}
                  </span>
                </div>
              </div>

              {isLast && e.matchedDebts && e.matchedDebts.length > 0 && (
                <div className="inbox-note-bar" role="note">
                  疑為朋友還款：{e.matchedDebts.map((md) => `${md.personName} ${inboxMoney(md.amountMinor, md.currency)}`).join('／')}
                </div>
              )}
              {isLast && e.matchedRefunds && e.matchedRefunds.length > 0 && !e.matchedDebts?.length && (
                <div className="inbox-note-bar" role="note">
                  這筆 {inboxMoney(toMinor(d.amount, cur), cur)} 退款是否抵銷 {e.matchedRefunds[0].date.slice(5).replace('-', '/')} 的 {e.matchedRefunds[0].merchant || e.matchedRefunds[0].note || '原消費'} 消費？
                </div>
              )}
              {isLast && e.review && !e.matchedDebts?.length && !e.matchedRefunds?.length && (
                e.driftWarning && e.review === e.driftWarning ? (
                  <div className="inbox-drift-inline" role="note">{inboxHint(e.review)}</div>
                ) : (
                  <div className="inbox-note-bar warning" role="note">{inboxHint(e.review)}</div>
                )
              )}
              {isLast && accountNeedsReview && (
                <div className="inbox-note-bar warning" role="note">無法判斷付款帳戶，請確認或更改後再入帳。</div>
              )}
              {isLast && e.dup && (
                <div className={`inbox-note-bar${e.dup.level === 'strong' ? ' warning' : ''}`} role="note">
                  {e.dup.level === 'strong' ? '可能重複：' : '金額相同：'}
                  {e.dup.from === 'ledger' ? `帳本裡已有 ${e.dup.label}` : `和 ${e.dup.label}是同一次消費？`}
                </div>
              )}
              {isLast && (() => {
                const folded = foldedByHost.get(e.item.id);
                if (!folded?.length) return null;
                const foldedOpen = foldedOpenIds.has(e.item.id);
                return (
                  <div className="inbox-folded-box">
                    <button
                      type="button"
                      className="inbox-folded-toggle"
                      aria-expanded={foldedOpen}
                      onClick={() => toggleFolded(e.item.id)}
                    >
                      另有 {folded.length} 則疑似重複通知（入帳時一併清除） {foldedOpen ? '▴' : '▾'}
                    </button>
                    <Collapse open={foldedOpen}>
                      <div className="inbox-folded-list">
                        {folded.map((child) => {
                          const childSrc = SOURCE_LABEL[effectiveChannelSource(child.item)] ?? SOURCE_LABEL.other;
                          return (
                            <div key={child.item.id} className="inbox-folded-item">
                              <div className="inbox-folded-item-main">
                                <span className="inbox-folded-item-title">{cleanDisplayNote(child.item.merchant || child.item.text.slice(0, 40), childSrc.label).title}</span>
                                <span>{formatItemDateTime(child.item, child.item.occurred || today)} · {childSrc.label}</span>
                              </div>
                              <button
                                type="button"
                                className="btn-ghost"
                                disabled={itemDisabled}
                                onClick={() => setSeparateIds((ids) => new Set([...ids, child.item.id]))}
                              >
                                分開處理
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    </Collapse>
                  </div>
                );
              })()}

              <Collapse id={`${detailsId}-${i}`} open={isExpanded}>
                <div className="inbox-inline-editor">
                  <div className="inbox-inline-selects">
                    {d.kind !== 'transfer' && (
                      <CustomSelect<string>
                        className="mini-select"
                        title="快速切換分類"
                        aria-label="快速切換分類"
                        value={d.categoryId ?? ''}
                        onChange={(val) => updateDraft(e.item.id, i, { categoryId: val })}
                        options={categories
                          .filter((cat) => !cat.archived && !cat.deletedAt && cat.kind === (d.kind === 'income' ? 'income' : 'expense'))
                          .map((cat) => ({ value: cat.id, label: categoryLabel(catMap, cat.id) }))}
                      />
                    )}
                    <CustomSelect<string>
                      className="mini-select"
                      title="快速切換帳戶"
                      aria-label="快速切換帳戶"
                      value={d.accountId}
                      onChange={(val) => updateDraft(e.item.id, i, { accountId: val })}
                        options={accountOptions}
                    />
                    <button type="button" className="btn-secondary" onClick={() => edit(e)}>完整編輯</button>
                  </div>
                  <InboxDecisionMeta
                    entry={e}
                    draftIndex={i}
                    disposition={evaluateInboxAutoBook(e, inboxSettings)}
                    onApplySecondCandidate={i === 0 ? (cand) => applySecondCandidate(e.item.id, cand) : undefined}
                  />
                </div>
              </Collapse>

              {isLast && (
                <div className="inbox-row-actions">
                  {e.matchedDebts && e.matchedDebts.length === 1 && (
                    <button
                      type="button"
                      className="btn-primary"
                      disabled={itemDisabled}
                      onClick={() => void settleDebtEntry(e, e.matchedDebts![0].debtId, e.matchedDebts![0].personName)}
                    >
                      沖銷 {e.matchedDebts[0].personName} 應收
                    </button>
                  )}
                  {e.matchedDebts && e.matchedDebts.length > 1 && e.matchedDebts.map((md) => (
                    <button
                      key={md.debtId}
                      type="button"
                      className="btn-primary"
                      disabled={itemDisabled}
                      onClick={() => void settleDebtEntry(e, md.debtId, md.personName)}
                    >
                      沖銷 {md.personName}
                    </button>
                  ))}
                  {e.matchedRefunds && e.matchedRefunds.length > 0 && !e.matchedDebts?.length && e.matchedRefunds.map((mr) => (
                    <button
                      key={mr.txId}
                      type="button"
                      className="btn-primary"
                      disabled={itemDisabled}
                      onClick={() => void offsetRefundEntry(e, mr)}
                    >
                      抵銷 {mr.date.slice(5).replace('-', '/')} {mr.merchant || mr.note || '原消費'}
                    </button>
                  ))}
                  {e.item.merge_with_id ? (
                    <span className="inbox-note-bar warning">這則通知已登記合併，請重新整理後處理整組通知。</span>
                  ) : e.dup?.level === 'strong' ? (
                    <>
                      {(e.dup.from === 'ledger' || pairFor(e)) && !separateIds.has(e.item.id) && <button type="button" className="btn-primary" disabled={itemDisabled} onClick={() => void merge(e)}>合併</button>}
                      <button type="button" className="btn-secondary" disabled={itemDisabled} onClick={() => void confirmSingle(e)}>仍要入帳</button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className={e.matchedDebts?.length || e.matchedRefunds?.length ? 'btn-secondary' : 'btn-primary'}
                        disabled={itemDisabled}
                        onClick={() => void confirmSingle(e)}
                      >
                        {accountNeedsReview ? '確認帳戶後入帳' : '入帳'}
                      </button>
                      {(e.dup?.from === 'ledger' || pairFor(e)) && !separateIds.has(e.item.id) && <button type="button" className="btn-secondary" disabled={itemDisabled} onClick={() => void merge(e)}>合併</button>}
                    </>
                  )}
                  {accountNeedsReview && !e.item.merge_with_id && (
                    <button type="button" className="btn-secondary" disabled={itemDisabled} aria-expanded={isExpanded} onClick={() => toggleExpand(e.item.id)}>更改帳戶</button>
                  )}
                  <button
                    type="button"
                    className="btn-secondary inbox-more-btn"
                    aria-label="更多操作"
                    aria-expanded={isMoreOpen}
                    onClick={() => setMoreId(isMoreOpen ? null : e.item.id)}
                  >
                    ⋯
                  </button>
                </div>
              )}

              {isLast && isMoreOpen && renderNoticeMenu(e, () => {
                if (!isExpanded) toggleExpand(e.item.id);
              })}
            </div>
          );
        })}
      </SwipeRow>
    );
  };

  const pendingTotal = (entries?.length ?? 0) + fcCount;

  return (
    <main className="page" ref={listRef}>
      <header className="topbar">
        <button className="icon-btn" aria-label="返回" onClick={() => navigate(-1)}><Icon name="chevronL" /></button>
        <h1>收件匣</h1>
        <button className="icon-btn" aria-label="自動入帳偏好" title="自動入帳偏好" onClick={() => navigate('/settings/inbox-whitelist')}><Icon name="shieldCheck" /></button>
      </header>

      <div className="inbox-tabs" role="tablist" aria-label="收件匣檢視">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'pending'}
          className={`inbox-tab${tab === 'pending' ? ' active' : ''}`}
          onClick={() => setTab('pending')}
        >
          待處理{pendingTotal > 0 ? `（${pendingTotal}）` : ''}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'history'}
          className={`inbox-tab${tab === 'history' ? ' active' : ''}`}
          onClick={() => setTab('history')}
        >
          入帳紀錄{historyCount > 0 ? `（${historyCount}）` : ''}
        </button>
      </div>

      {tab === 'pending' ? (
        <>
          {(expiringCount > 0 || expiredCount > 0) && (
            <div className={`inbox-note-bar inbox-expiry-summary${expiringCount ? ' warning' : ''}`} role="status">
              {expiringCount > 0 && <button type="button" className="touch-action-text" onClick={() => {
                const expiring = entries?.find(({ item }) => inboxExpiresSoon(now, inboxExpiresAt(item)));
                if (!expiring) return;
                const id = [...pairs.entries()].find(([, pair]) => pair.first.item.id === expiring.item.id || pair.second.item.id === expiring.item.id)?.[0] ?? expiring.item.id;
                const target = listRef.current?.querySelector<HTMLElement>(`[data-notice-id="${id}"]`);
                target?.scrollIntoView?.({ block: 'center', behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
                target?.focus({ preventScroll: true });
              }}>24 小時內到期 {expiringCount} 則 <Icon name="chevronR" size={14} /></button>}
              {expiredCount > 0 && <div>近 7 天已到期清除 {expiredCount} 則</div>}
            </div>
          )}
          {healthAlerts.length > 0 && (
            <div className="list" role="note" aria-label="通道健康提醒" style={{ marginBottom: 12 }}>
              {healthAlerts.map((a) => {
                const isEmail = a.source === 'email';
                return (
                  <button
                    key={`${a.source}-${a.kind}`}
                    type="button"
                    className="row"
                    onClick={() => navigate(isEmail ? '/settings/shortcuts#email' : '/settings/shortcuts')}
                  >
                    <span className="row-main">
                      <span className="row-title" style={{ color: 'var(--warning)' }}>{a.message}</span>
                      <span className="row-sub">{isEmail ? '點此檢查 Email 自動轉寄設定' : '點此檢查捷徑設定'}</span>
                    </span>
                    <Icon name="chevronR" className="row-chev" />
                  </button>
                );
              })}
            </div>
          )}

          {ready.length > 1 && (
            <div className="inbox-sticky-bar">
              <span className="inbox-sticky-text">共 {ready.length} 筆可直接入帳</span>
              <button type="button" className="btn-primary" disabled={batchBusy} onClick={() => void book(ready)}>
                全部入帳（{ready.length} 筆）
              </button>
            </div>
          )}

          {loadError ? (
            <div className="card" role="alert">
              <p style={{ margin: '0 0 8px' }}>收件匣暫時讀不到：{loadError}</p>
              <button type="button" className="btn-primary" onClick={() => void reload()}>重試</button>
            </div>
          ) : entries === null ? <SkeletonRows n={2} /> : (!AUTH_ENABLED && fcCount === 0) ? (
            <EmptyState
              emoji="📥"
              title="收件匣需要啟用帳號與自動記帳"
              text="目前為本機離線模式。啟用帳號同步或設定自動記帳捷徑後，消費通知會自動送到這裡。"
              action={<button type="button" className="btn tinted small" onClick={() => navigate('/settings/shortcuts')}>設定自動記帳</button>}
            />
          ) : (entries.length === 0 && fcCount === 0) ? (
            <EmptyState emoji="" title="收件匣是空的" text="消費通知與預計扣款會出現在這裡等待核對。" />
          ) : (
            <>
              {visibleAttentionEntries.length > 0 && (
                <>
                  <div className="inbox-group-header attention">需注意（{visibleAttentionEntries.length}）</div>
                  {attentionBatchGroups.length > 0 && (
                    <div className="inbox-batch-groups" aria-label="同商家批次確認">
                      {attentionBatchGroups.map((g) => (
                        <div key={g.key} className="inbox-batch-group-row">
                          <span className="inbox-batch-group-text">
                            <b>{g.merchantLabel}</b> → {g.categoryLabel}（{g.entries.length} 筆）
                            {g.needsAccountConfirm && g.accountLabel ? ` · ${g.accountLabel}` : ''}
                          </span>
                          <button
                            type="button"
                            className="btn-secondary"
                            disabled={batchBusy}
                            onClick={() => void confirmBatchGroup(g)}
                          >
                            一次確認
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="list">{visibleAttentionEntries.map(renderEntryRow)}</div>
                </>
              )}

              {ready.length > 0 && (
                <>
                  <div className="inbox-group-header">可直接入帳（{ready.length}）</div>
                  <div className="list">{ready.map(renderEntryRow)}</div>
                </>
              )}

              {fcCount > 0 && (
                <>
                  <div className="inbox-group-header">預計扣款（{fcCount}）</div>
                  <div className="list">
                    {fc?.rules.map((it) => {
                      const t = it.rule.template;
                      const cur = t.currency ?? 'TWD';
                      const c = t.categoryId ? catMap.get(t.categoryId) : undefined;
                      const fcKey = `rule:${it.id}`;
                      const fcDisabled = batchBusy || fcBusyIds.has(fcKey);
                      const dropRule = () => setFc((prev) => (prev ? { ...prev, rules: prev.rules.filter((x) => x.id !== it.id) } : prev));
                      return (
                        <div key={it.id} className="row inbox-card-row">
                          <div className="inbox-row-top">
                            <span className="cat-icon sm" style={{ ['--c' as string]: c?.color }} aria-hidden="true">
                              <CatIcon icon={it.rule.kind === 'subscription' ? 'repeat' : c?.icon ?? 'repeat'} size={16} />
                            </span>
                            <div className="inbox-row-main">
                              <span className="inbox-row-title">{it.rule.name}</span>
                              <span className="inbox-row-meta">{shortDate(it.date, today)} · {accMap.get(t.accountId ?? '')?.name ?? '?'} · 週期帳目</span>
                            </div>
                            <span className="num inbox-row-amt cf-out">{inboxMoney(t.amountMinor ?? 0, cur)}</span>
                          </div>
                          <div className="inbox-row-actions">
                            <button type="button" className="btn-primary" disabled={fcDisabled} onClick={() => void fcRun(fcKey, () => confirmRulePending(it), dropRule)}>入帳</button>
                            <button type="button" className="btn-ghost" disabled={fcDisabled} onClick={() => void fcRun(fcKey, () => skipRulePending(it), dropRule)}>略過</button>
                          </div>
                        </div>
                      );
                    })}
                    {fc?.predicted.map((p) => {
                      const c = catMap.get(p.categoryId);
                      const isFcMore = fcMoreId === p.id;
                      const fcKey = `pred:${p.id}`;
                      const fcDisabled = batchBusy || fcBusyIds.has(fcKey);
                      const dropPred = () => setFc((prev) => (prev ? { ...prev, predicted: prev.predicted.filter((x) => x.id !== p.id) } : prev));
                      return (
                        <div key={p.id} className="row inbox-card-row">
                          <div className="inbox-row-top">
                            <span className="cat-icon sm" style={{ ['--c' as string]: c?.color }} aria-hidden="true">
                              <CatIcon icon={c?.icon ?? 'sparkles'} size={16} />
                            </span>
                            <div className="inbox-row-main">
                              <span className="inbox-row-title">{p.name}</span>
                              <span className="inbox-row-meta">
                                {shortDate(p.dueDate, today)}{p.lateDays > 0 ? `（已過 ${p.lateDays} 天）` : ''} · {accMap.get(p.accountId)?.name ?? '?'} · {p.period === 'week' ? '每週' : p.period === 'month' ? '每月' : '每年'}推算
                              </span>
                            </div>
                            <span className="num inbox-row-amt neg">{inboxMoney(p.amountMinor, p.currency)}</span>
                          </div>
                          <div className="inbox-row-actions">
                            <button type="button" className="btn-primary" disabled={fcDisabled} onClick={() => void bookFc(p)}>入帳</button>
                            <button type="button" className="btn-secondary" disabled={fcDisabled} onClick={() => editFc(p)}>編輯</button>
                            <button type="button" className="btn-secondary inbox-more-btn" aria-label="更多操作" onClick={() => setFcMoreId(isFcMore ? null : p.id)}>⋯</button>
                          </div>
                          {isFcMore && (
                            <div className="inbox-more-menu">
                              <button type="button" className="btn-secondary" disabled={fcDisabled} onClick={() => { void fcRun(fcKey, () => skipForecast(p.id), dropPred); setFcMoreId(null); }}>略過</button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </>
          )}
        </>
      ) : history === undefined ? (
        <SkeletonRows n={2} />
      ) : (
        <InboxHistoryPanel history={history} accounts={accMap} categories={catMap} today={today} />
      )}
      <Sheet open={!!automationEntry} onClose={() => setAutomationEntry(null)} title="自動化">
        {automationEntry && <div className="list">
          <button type="button" className="row touch-action-row" onClick={() => {
            const draft = automationEntry.drafts[0];
            if (draft?.categoryId) setScopeEntry(automationEntry);
            else setRuleDraft(blankRule(draft?.kind === 'income' ? 'income' : 'expense', '', automationEntry.item.merchant || draft?.note || automationEntry.item.text.slice(0, 60)));
            setAutomationEntry(null);
          }}>
            <span className="row-main"><span className="row-title">建立規則</span><span className="row-sub">設定分類、帳戶與套用條件</span></span>
            <Icon name="chevronR" className="row-chev" />
          </button>
          <button type="button" className="row touch-action-row" disabled={batchBusy || !inboxSender(automationEntry.item)}
            onClick={() => void allowSender(automationEntry)}>
            <span className="row-main"><span className="row-title">加入白名單</span><span className="row-sub">{inboxSender(automationEntry.item) || '此通知沒有可辨識的發送者'}</span></span>
            <Icon name="chevronR" className="row-chev" />
          </button>
        </div>}
      </Sheet>
      {blockEntry && <InboxBlockSheet entry={blockEntry} entries={entries ?? []} onClose={() => setBlockEntry(null)} onSave={blockNotice} />}
      <RuleEditorSheet
        draft={ruleDraft}
        onChange={setRuleDraft}
        onClose={() => setRuleDraft(null)}
        onSaved={() => void reload(true)}
      />
      <ScopeRuleSheet
        entry={scopeEntry}
        onClose={() => setScopeEntry(null)}
        onCreated={() => void reload(true)}
      />
    </main>
  );
}
