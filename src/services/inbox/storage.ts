/**
 * 收件匣本機快取、同步狀態、伺服器擷取／認領與封鎖規則同步。
 */
import { api } from "../api";
import { INBOX_ENTRIES_CACHE, INBOX_PENDING_SNAPSHOT, useInboxCount, type InboxPendingSnapshot } from "../inboxCount";
import { db } from "@/db/schema";
import type { InboxSettings } from "@/db/repo/settings";
import { useSettings } from "@/stores/settings";
import { AUTH_ENABLED, useAuth } from "@/stores/auth";
import type { InboxEntry, InboxRaw } from "./types";

const SYNC_AT_KEY = "inbox.lastSyncAt";
const SYNC_ERR_KEY = "inbox.lastError";
let entriesCacheEpoch = 0;
let lastSyncedBlockFingerprint = "";
let roCache: { at: number; dbName: string; policy: string; entries: InboxEntry[] } | null = null;

export const getEntriesCacheEpoch = (): number => entriesCacheEpoch;
export const bumpEntriesCacheEpoch = (): number => { entriesCacheEpoch += 1; return entriesCacheEpoch; };
export const getInboxRoCache = () => roCache;
export const setInboxRoCache = (next: typeof roCache) => { roCache = next; };

/** 執行過收件匣操作後清掉唯讀快取，下次預覽重新抓 */
export function invalidateInboxReadOnly(): void { roCache = null; }

export function isAttentionSnapshotEntry(e: InboxEntry): boolean {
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
