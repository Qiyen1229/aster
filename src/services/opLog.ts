/**
 * 本機操作歷史紀錄（僅保存於 db.meta，不跨裝置同步，最多保留 200 筆）。
 * 用於讓使用者追溯自動入帳、規則升降級、健康自動修復、刪除與復原等關鍵動作。
 */
import Dexie from 'dexie';
import { db, uid } from '@/db/schema';

export type OpKind =
  | 'inbox_auto_book'
  | 'rule_auto_promote'
  | 'rule_auto_pause'
  | 'tx_delete'
  | 'tx_restore'
  | 'transfer_delete'
  | 'transfer_restore'
  | 'health_auto_fix'
  | 'ai_backfill';

export interface OpLogEntry {
  id: string;
  ts: number;
  kind: OpKind;
  title: string;
  detail?: string;
  targetIds?: string[];
  ruleId?: string;
  path?: string;
}

const OP_LOG_KEY = 'ops.history';
const OP_LOG_MAX = 200;

let opLogQueue: Promise<void> = Promise.resolve();

function enqueueOpLogTask<T>(fn: () => Promise<T>): Promise<T> {
  const task = opLogQueue.then(fn, fn);
  opLogQueue = task.then(() => undefined, () => undefined);
  return task;
}

export async function recordOp(
  entry: Omit<OpLogEntry, 'id' | 'ts'> & { ts?: number },
): Promise<void> {
  await enqueueOpLogTask(() => Dexie.ignoreTransaction(async () => {
    const row = await db.meta.get(OP_LOG_KEY).catch(() => undefined);
    const existing = Array.isArray(row?.value) ? (row.value as OpLogEntry[]) : [];
    const next: OpLogEntry = {
      id: uid(),
      ts: entry.ts ?? Date.now(),
      kind: entry.kind,
      title: entry.title,
      ...(entry.detail ? { detail: entry.detail } : {}),
      ...(entry.targetIds?.length ? { targetIds: entry.targetIds } : {}),
      ...(entry.ruleId ? { ruleId: entry.ruleId } : {}),
      ...(entry.path ? { path: entry.path } : {}),
    };
    await db.meta.put({
      key: OP_LOG_KEY,
      value: [next, ...existing].slice(0, OP_LOG_MAX),
    });
  }));
}

export async function listOpLog(limit = 80): Promise<OpLogEntry[]> {
  const row = await db.meta.get(OP_LOG_KEY).catch(() => undefined);
  const list = Array.isArray(row?.value) ? (row.value as OpLogEntry[]) : [];
  return list.slice(0, limit);
}

export async function clearOpLog(): Promise<void> {
  await enqueueOpLogTask(() => Dexie.ignoreTransaction(async () => {
    await db.meta.delete(OP_LOG_KEY);
  }));
}
