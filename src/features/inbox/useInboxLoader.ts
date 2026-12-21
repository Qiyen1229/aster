import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '@/db/schema';
import {
  ackInbox,
  getChannelHealthAlerts,
  getInboxSyncState,
  loadInbox,
  readCachedInboxEntries,
  type ChannelHealthAlert,
  type InboxAiPatch,
  type InboxEntry,
} from '@/services/inbox';
import { inboxBookingOutcome } from '@/services/decisionLog';
import { AUTH_ENABLED } from '@/stores/auth';
import {
  applyInboxAiPatches,
  withInboxEdits,
  type InboxEdits,
  type InitialDraftSnapshot,
} from './inboxPageHelpers';

export function useInboxLoader(count: number) {
  const [entries, setEntries] = useState<InboxEntry[] | null>(null);
  const [healthAlerts, setHealthAlerts] = useState<ChannelHealthAlert[]>([]);
  const [loadError, setLoadError] = useState('');

  const initialDraftsRef = useRef<Map<number, InitialDraftSnapshot>>(new Map());
  const editsRef = useRef(new Map<number, InboxEdits>());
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
      const map = new Map<number, InitialDraftSnapshot>();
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
      setEntries((prev) => applyInboxAiPatches(prev, patches, {
        optimisticRemoved: optimisticRemovedRef.current,
        edits: editsRef.current,
        initialDrafts: initialDraftsRef.current,
      }));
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

  return {
    entries,
    setEntries,
    healthAlerts,
    loadError,
    reload,
    bookedIds,
    editsRef,
    initialDraftsRef,
    optimisticRemove,
    clearOptimisticRemoved,
    rollbackRemove,
  };
}
