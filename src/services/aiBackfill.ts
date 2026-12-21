/**
 * AI 服務降級時的背景補完佇列（僅存於本機 db.meta，不跨裝置同步）：
 * 當 AI 端點暫時不可用時，收件匣規則先正常入帳；待 AI 恢復後於背景補上分類與精簡標題。
 * 若使用者已自行編輯過該筆帳目的標題或分類，則跳過絕不覆蓋。
 */
import { db } from '@/db/schema';
import type { Transaction } from '@/db/types';
import { aiCategorizeNotesWithStatus, aiEnabledLocally, aiSimplifyTitlesWithStatus, isAiCircuitOpen } from './ai';
import { recordOp } from './opLog';

export interface AiBackfillItem {
  txId: string;
  origNote: string;
  origCategoryId: string;
  kind: 'expense' | 'income';
  eventHour?: number;
  needCategory: boolean;
  needTitle: boolean;
  createdAt: number;
  attempts: number;
}

const BACKFILL_KEY = 'ai.backfillQueue';
const BACKFILL_MAX = 100;
const BACKFILL_MAX_AGE_MS = 14 * 86_400_000;
const BACKFILL_MAX_ATTEMPTS = 5;

export async function listAiBackfillQueue(): Promise<AiBackfillItem[]> {
  const row = await db.meta.get(BACKFILL_KEY).catch(() => undefined);
  return Array.isArray(row?.value) ? (row.value as AiBackfillItem[]) : [];
}

export async function enqueueAiBackfill(
  items: Array<Omit<AiBackfillItem, 'createdAt' | 'attempts'>>,
): Promise<void> {
  if (!items.length) return;
  const existing = await listAiBackfillQueue();
  const seen = new Set(existing.map((i) => i.txId));
  const now = Date.now();
  const added: AiBackfillItem[] = items
    .filter((i) => !seen.has(i.txId) && (i.needCategory || i.needTitle))
    .map((i) => ({ ...i, createdAt: now, attempts: 0 }));
  if (!added.length) return;
  await db.meta.put({
    key: BACKFILL_KEY,
    value: [...added, ...existing].slice(0, BACKFILL_MAX),
  });
}

export async function runAiBackfill(now = Date.now()): Promise<number> {
  if (!aiEnabledLocally() || isAiCircuitOpen(now)) return 0;
  const queue = await listAiBackfillQueue();
  if (!queue.length) return 0;

  const active: Array<{ item: AiBackfillItem; note: string; categoryId: string }> = [];
  const txs = await db.transactions.bulkGet(queue.map((q) => q.txId));
  const txMap = new Map(txs.filter((t): t is NonNullable<typeof t> => Boolean(t)).map((t) => [t.id, t]));

  for (const item of queue) {
    if (now - item.createdAt > BACKFILL_MAX_AGE_MS) continue;
    if (item.attempts >= BACKFILL_MAX_ATTEMPTS) continue;
    const tx = txMap.get(item.txId);
    if (!tx || tx.deletedAt) continue;
    // 使用者已經手動修改過標題或分類，就不再覆蓋
    if (tx.note !== item.origNote || tx.categoryId !== item.origCategoryId) continue;
    active.push({ item, note: tx.note, categoryId: tx.categoryId });
  }

  const queueIds = new Set(queue.map((q) => q.txId));
  if (!active.length) {
    await db.transaction('rw', [db.meta], async () => {
      const cur = ((await db.meta.get(BACKFILL_KEY))?.value as AiBackfillItem[] | undefined) ?? [];
      await db.meta.put({ key: BACKFILL_KEY, value: cur.filter((x) => !queueIds.has(x.txId)).slice(0, BACKFILL_MAX) });
    });
    return 0;
  }

  const cats = await db.categories.toArray();
  const catNameById = new Map(cats.map((c) => [c.id, c.name]));
  const retryById = new Map<string, AiBackfillItem>();
  let updatedCount = 0;

  const catTargets = active.filter((a) => a.item.needCategory);
  const resolvedCategory = new Map<string, string>();
  let catDegraded = false;

  const mealBandOf = (h?: number) => (h === undefined ? 'u' : h >= 5 && h < 11 ? 'b' : h >= 11 && h < 16 ? 'l' : 'd');
  for (const kind of ['expense', 'income'] as const) {
    const sub = catTargets.filter((a) => a.item.kind === kind);
    if (!sub.length) continue;
    const candidates = cats.filter((c) => !c.archived && !c.deletedAt && !c.system && c.kind === kind && c.name !== '其他');
    if (!candidates.length) continue;
    const byBand = new Map<string, typeof sub>();
    for (const item of sub) {
      const band = mealBandOf(item.item.eventHour);
      const list = byBand.get(band);
      if (list) list.push(item);
      else byBand.set(band, [item]);
    }
    for (const group of byBand.values()) {
      const res = await aiCategorizeNotesWithStatus(
        group.map((s) => s.note),
        candidates.map((c) => c.name),
        kind,
        group[0].item.eventHour,
      );
      if (res.degraded) catDegraded = true;
      for (const [idx, catName] of res.map) {
        const hit = candidates.find((c) => c.name === catName);
        if (hit && group[idx]) resolvedCategory.set(group[idx].item.txId, hit.id);
      }
    }
  }

  const titleTargets = active.filter((a) => a.item.needTitle);
  const resolvedTitle = new Map<string, string>();
  let titleDegraded = false;
  if (titleTargets.length && !isAiCircuitOpen(now)) {
    const res = await aiSimplifyTitlesWithStatus(
      titleTargets.map((t) => ({
        note: t.note,
        category: catNameById.get(resolvedCategory.get(t.item.txId) ?? t.categoryId),
        kind: t.item.kind,
      })),
    );
    if (res.degraded) titleDegraded = true;
    for (const [idx, clean] of res.map) {
      if (clean && titleTargets[idx]) resolvedTitle.set(titleTargets[idx].item.txId, clean);
    }
  } else if (titleTargets.length) {
    titleDegraded = true;
  }

  for (const { item } of active) {
    const nextCat = resolvedCategory.get(item.txId);
    const nextTitle = resolvedTitle.get(item.txId);
    let applied = false;
    if (nextCat || nextTitle) {
      applied = await db.transaction('rw', [db.transactions], async () => {
        const cur = await db.transactions.get(item.txId);
        if (!cur || cur.deletedAt || cur.note !== item.origNote || cur.categoryId !== item.origCategoryId) return false;
        const patch: Partial<Transaction> = { updatedAt: Date.now() };
        if (nextCat) patch.categoryId = nextCat;
        if (nextTitle) patch.note = nextTitle;
        await db.transactions.update(item.txId, patch);
        return true;
      });
      if (applied) updatedCount += 1;
    }
    const stillNeedCat = item.needCategory && !nextCat && catDegraded;
    const stillNeedTitle = item.needTitle && !nextTitle && titleDegraded;
    if ((stillNeedCat || stillNeedTitle) && (!((nextCat || nextTitle) && !applied))) {
      retryById.set(item.txId, {
        ...item,
        origCategoryId: nextCat && applied ? nextCat : item.origCategoryId,
        origNote: nextTitle && applied ? nextTitle : item.origNote,
        needCategory: stillNeedCat,
        needTitle: stillNeedTitle,
        attempts: item.attempts + 1,
      });
    }
  }

  await db.transaction('rw', [db.meta], async () => {
    const cur = ((await db.meta.get(BACKFILL_KEY))?.value as AiBackfillItem[] | undefined) ?? [];
    // 保留處理期間並發新加入的項目（不在本次快照 queueIds 內），再加上需重試的項目
    const concurrent = cur.filter((x) => !queueIds.has(x.txId));
    const merged = [...concurrent, ...retryById.values()].slice(0, BACKFILL_MAX);
    await db.meta.put({ key: BACKFILL_KEY, value: merged });
  });

  if (updatedCount > 0) {
    await recordOp({
      kind: 'ai_backfill',
      title: `AI 背景補完 ${updatedCount} 筆降級入帳`,
      detail: '已補上分類與精簡標題',
      path: '/ledger',
    }).catch(() => undefined);
  }

  return updatedCount;
}
