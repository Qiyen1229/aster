/**
 * 資料健康檢查與修復。每一項都先「檢查」列出問題，使用者確認後才「修復」。
 */
import { db } from '@/db/schema';
import { recomputeBalances } from '@/db/repo/accounts';
import { convertMinor } from '@/domain/money';
import { resolveRate } from './fx';
import { getSetting } from '@/db/repo/settings';

export interface HealthIssue {
  id: 'balances' | 'base_amounts' | 'orphan_refs' | 'orphan_attachments' | 'orphan_durables' | 'purge_deleted' | 'stale_pending';
  title: string;
  detail: string;
  count: number;
  fix: () => Promise<string>;
}

const PURGE_DAYS = 30;
const ORPHAN_ATTACHMENT_GRACE_MS = 24 * 60 * 60 * 1000;
const blobSize = (b: unknown) => (typeof Blob !== 'undefined' && b instanceof Blob ? b.size : 0);

export async function runHealthCheck(): Promise<HealthIssue[]> {
  const issues: HealthIssue[] = [];

  const diffs = await recomputeBalances(false);
  if (diffs.length) issues.push({
    id: 'balances', title: '帳戶餘額與帳目不一致', count: diffs.length,
    detail: diffs.map((d) => d.name).join('、'),
    fix: async () => `已修正 ${(await recomputeBalances(true)).length} 個帳戶`,
  });

  // 主幣別金額：帳戶幣別＝主幣別者應與帳戶金額相同；外幣以目前匯率重算
  const base = await getSetting('baseCurrency');
  const [accounts, rates] = await Promise.all([db.accounts.toArray(), db.exchange_rates.toArray()]);
  const accCur = new Map(accounts.map((a) => [a.id, a.currency]));
  const rateMap = new Map(rates.map((r) => [`${r.base}>${r.quote}`, r]));
  const wrong: { id: string; v: number }[] = [];
  await db.transactions.each((t) => {
    const cur = accCur.get(t.accountId);
    if (!cur) return;
    let expected: number | null;
    if (cur === base) expected = t.accountAmountMinor;
    else {
      const r = resolveRate(rateMap, cur, base);
      expected = r ? convertMinor(t.accountAmountMinor, cur, base, r) : null;
      // 外幣只修正「明顯錯誤」（例如變更主幣別後仍是舊值、或當初缺匯率以 1 計）
      if (expected !== null && Math.abs(Math.abs(expected) - Math.abs(t.baseAmountMinor)) <= Math.abs(expected) * 0.2) expected = null;
    }
    if (expected === null) return;
    const v = t.type === 'adjust' ? expected : Math.abs(expected);
    if (v !== t.baseAmountMinor) wrong.push({ id: t.id, v });
  });
  if (wrong.length) issues.push({
    id: 'base_amounts', title: '主幣別換算金額需要更新', count: wrong.length,
    detail: '通常發生在變更主幣別、或記帳當下缺少匯率時。將以目前匯率重新換算。',
    fix: async () => {
      await db.transaction('rw', db.transactions, async () => { for (const w of wrong) await db.transactions.update(w.id, { baseAmountMinor: w.v }); });
      return `已更新 ${wrong.length} 筆`;
    },
  });

  // 參照不存在的帳戶或分類
  const catIds = new Set(await db.categories.toCollection().primaryKeys());
  const accIds = new Set(accounts.map((a) => a.id));
  const badAcc: string[] = [];
  const badCat: string[] = [];
  await db.transactions.each((t) => {
    if (!accIds.has(t.accountId)) badAcc.push(t.id);
    else if (!catIds.has(t.categoryId)) badCat.push(t.id);
  });
  if (badAcc.length + badCat.length) issues.push({
    id: 'orphan_refs', title: '帳目引用了不存在的帳戶或分類', count: badAcc.length + badCat.length,
    detail: `帳戶遺失 ${badAcc.length} 筆、分類遺失 ${badCat.length} 筆。帳戶遺失者會移到新建立的「已刪除帳戶」，分類遺失者改為「其他」。`,
    fix: async () => {
      if (badAcc.length) {
        const { addAccount } = await import('@/db/repo/accounts');
        const a = await addAccount({ name: '已刪除帳戶', icon: '🗃️', color: '#8E8E93', type: 'other', currency: base, initialBalanceMinor: 0, includeInNetWorth: false, isLiability: false });
        await db.transactions.where('id').anyOf(badAcc).modify({ accountId: a.id });
      }
      if (badCat.length) {
        const txs = await db.transactions.bulkGet(badCat);
        await db.transaction('rw', db.transactions, async () => {
          for (const t of txs) if (t) await db.transactions.update(t.id, { categoryId: t.type === 'income' ? 'inc-other_inc' : 'exp-other_exp' });
        });
      }
      await recomputeBalances(true);
      return '已修復';
    },
  });

  // 孤兒附件（保留 24 小時緩衝期，避免誤刪正在新增的收據照片或尚未同步下載完成的帳目附件）
  const atts = await db.attachments.toArray();
  const txIds = new Set(await db.transactions.toCollection().primaryKeys());
  const nowMs = Date.now();
  const orphans = atts.filter((a) => (!a.transactionId || !txIds.has(a.transactionId)) && nowMs - (a.createdAt ?? 0) > ORPHAN_ATTACHMENT_GRACE_MS);
  if (orphans.length) issues.push({
    id: 'orphan_attachments', title: '沒有對應帳目的照片', count: orphans.length,
    detail: `約佔 ${Math.round(orphans.reduce((s, a) => s + blobSize(a.blob) + blobSize(a.thumb), 0) / 1024)} KB`,
    fix: async () => { await db.attachments.bulkDelete(orphans.map((a) => a.id)); return `已刪除 ${orphans.length} 張`; },
  });

  // 耐用品：購入帳目已不存在（永久清除）、或賣出收入帳目不見了，要解除關聯，否則會是找不到來源的「幽靈」物品
  const deletedKeys = new Set((await db.transactions.where('deletedAt').above(0).primaryKeys()) as string[]); // 用 deletedAt 索引，不逐筆走游標
  const liveTx = new Set(((await db.transactions.toCollection().primaryKeys()) as string[]).filter((k) => !deletedKeys.has(k)));
  const brokenDur = (await db.durables.filter((d) => !d.deletedAt).toArray()).filter((d) =>
    (d.txId && !liveTx.has(d.txId)) || (d.saleTxId && d.status !== 'active' && !liveTx.has(d.saleTxId)));
  if (brokenDur.length) issues.push({
    id: 'orphan_durables', title: '耐用品找不到對應的帳目', count: brokenDur.length,
    detail: `${brokenDur.map((d) => d.name).join('、')}。修復會解除與已不存在帳目的關聯（物品與每日成本照舊）；賣出收入不見的物品會改回「還在用」。`,
    fix: async () => {
      for (const d of brokenDur) {
        const patch: Record<string, unknown> = { updatedAt: Date.now() };
        if (d.txId && !liveTx.has(d.txId)) patch.txId = undefined;
        if (d.saleTxId && d.status !== 'active' && !liveTx.has(d.saleTxId)) Object.assign(patch, { status: 'active', endDate: undefined, saleMinor: undefined, saleTxId: undefined, undoSale: undefined });
        await db.durables.update(d.id, patch);
      }
      return `已處理 ${brokenDur.length} 件`;
    },
  });

  // 永久清除超過 30 天的已刪除資料
  const cutoff = Date.now() - PURGE_DAYS * 86400000;
  const oldTx = await db.transactions.where('deletedAt').between(1, cutoff, true, false).primaryKeys();
  const oldTr = await db.transfers.filter((t) => !!t.deletedAt && t.deletedAt < cutoff).primaryKeys();
  const oldTrade = await db.stock_trades.filter((t) => !!t.deletedAt && t.deletedAt < cutoff).primaryKeys();
  const oldDur = await db.durables.filter((d) => !!d.deletedAt && d.deletedAt < cutoff).primaryKeys();
  const n = oldTx.length + oldTr.length + oldTrade.length + oldDur.length;
  if (n) issues.push({
    id: 'purge_deleted', title: `已刪除超過 ${PURGE_DAYS} 天的資料`, count: n,
    detail: '刪除後 30 天內仍可「復原」，之後可永久清除以節省空間。',
    fix: async () => {
      const txSet = new Set(oldTx as string[]);
      const trSet = new Set(oldTr as string[]);
      const tradeSet = new Set(oldTrade as string[]);
      const now = Date.now();
      await db.transaction('rw', [db.transactions, db.transfers, db.stock_trades, db.durables, db.attachments, db.installments, db.debts, db.dividends, db.auto_decisions, db.feedback_signals], async () => {
        if (txSet.size) {
          await db.durables.filter((d) => (!!d.txId && txSet.has(d.txId)) || (!!d.saleTxId && txSet.has(d.saleTxId))).modify((d) => {
            if (d.txId && txSet.has(d.txId)) delete d.txId;
            if (d.saleTxId && txSet.has(d.saleTxId)) { delete d.saleTxId; delete d.undoSale; }
            d.updatedAt = now;
          });
          await db.installments.filter((inst) => inst.schedule.some((s) => !!s.transactionId && txSet.has(s.transactionId))).modify((inst) => {
            inst.schedule = inst.schedule.map((s) => (s.transactionId && txSet.has(s.transactionId) ? { ...s, transactionId: undefined } : s));
            inst.updatedAt = now;
          });
          await db.debts.filter((d) => (!!d.transactionId && txSet.has(d.transactionId)) || (!!d.loanTxId && txSet.has(d.loanTxId)) || (!!d.settleTransferId && txSet.has(d.settleTransferId))).modify((d) => {
            if (d.transactionId && txSet.has(d.transactionId)) delete d.transactionId;
            if (d.loanTxId && txSet.has(d.loanTxId)) delete d.loanTxId;
            if (d.settleTransferId && txSet.has(d.settleTransferId)) delete d.settleTransferId;
            d.updatedAt = now;
          });
          await db.auto_decisions.filter((d) => !!d.txId && txSet.has(d.txId)).modify((d) => {
            delete d.txId;
          });
          await db.feedback_signals.filter((s) => !!s.txId && txSet.has(s.txId)).modify((s) => {
            delete s.txId;
          });
          await db.transfers.filter((tr) => !!tr.feeTransactionId && txSet.has(tr.feeTransactionId)).modify((tr) => {
            delete tr.feeTransactionId;
            tr.updatedAt = now;
          });
        }
        if (txSet.size || tradeSet.size) {
          await db.dividends.filter((d) => (!!d.transactionId && txSet.has(d.transactionId)) || (!!d.stockTradeId && tradeSet.has(d.stockTradeId))).modify((d) => {
            if (d.transactionId && txSet.has(d.transactionId)) delete d.transactionId;
            if (d.stockTradeId && tradeSet.has(d.stockTradeId)) delete d.stockTradeId;
            d.updatedAt = now;
          });
          await db.stock_trades.filter((st) => (!!st.transactionId && txSet.has(st.transactionId)) || (!!st.feeTransactionId && txSet.has(st.feeTransactionId))).modify((st) => {
            if (st.transactionId && txSet.has(st.transactionId)) delete st.transactionId;
            if (st.feeTransactionId && txSet.has(st.feeTransactionId)) delete st.feeTransactionId;
            st.updatedAt = now;
          });
        }
        if (trSet.size) {
          await db.debts.filter((d) => !!d.settleTransferId && trSet.has(d.settleTransferId)).modify((d) => {
            delete d.settleTransferId;
            d.updatedAt = now;
          });
        }
        await db.transactions.bulkDelete(oldTx);
        await db.transfers.bulkDelete(oldTr);
        await db.stock_trades.bulkDelete(oldTrade);
        await db.durables.bulkDelete(oldDur);
        await db.attachments.where('transactionId').anyOf(oldTx as string[]).delete();
      });
      return `已永久清除 ${n} 筆`;
    },
  });

  return issues;
}

export const AUTO_FIXABLE_ISSUE_IDS = new Set<HealthIssue['id']>(['balances', 'orphan_attachments']);
const HEALTH_AUTO_FIX_KEY = 'health.autoFixLog';

export interface HealthAutoFixEntry {
  ts: number;
  id: 'balances' | 'orphan_attachments';
  title: string;
  result: string;
}

export async function listHealthAutoFixLog(): Promise<HealthAutoFixEntry[]> {
  const row = await db.meta.get(HEALTH_AUTO_FIX_KEY).catch(() => undefined);
  return Array.isArray(row?.value) ? (row.value as HealthAutoFixEntry[]) : [];
}

/**
 * 背景健康維護：僅自動修復低風險且完全可逆的項目（帳戶快取餘額重算、孤兒附件清除），
 * 將結果寫入本機修復紀錄與操作歷史；其餘需判斷或不可逆項目保留回傳以通知使用者確認。
 */
export async function runBackgroundHealthMaintenance(): Promise<{
  autoFixed: HealthAutoFixEntry[];
  remaining: HealthIssue[];
}> {
  const issues = await runHealthCheck();
  const autoFixed: HealthAutoFixEntry[] = [];
  const remaining: HealthIssue[] = [];
  for (const issue of issues) {
    if (AUTO_FIXABLE_ISSUE_IDS.has(issue.id)) {
      try {
        const result = await issue.fix();
        autoFixed.push({
          ts: Date.now(),
          id: issue.id as 'balances' | 'orphan_attachments',
          title: issue.title,
          result,
        });
      } catch {
        remaining.push(issue);
      }
    } else {
      remaining.push(issue);
    }
  }
  if (autoFixed.length > 0) {
    const prev = await listHealthAutoFixLog();
    await db.meta.put({
      key: HEALTH_AUTO_FIX_KEY,
      value: [...autoFixed, ...prev].slice(0, 20),
    });
    const { recordOp } = await import('./opLog');
    await recordOp({
      kind: 'health_auto_fix',
      title: `背景自動修復 ${autoFixed.length} 項低風險資料異常`,
      detail: autoFixed.map((a) => `${a.title}（${a.result}）`).join('、'),
      path: '/settings/health',
    }).catch(() => undefined);
  }
  return { autoFixed, remaining };
}

export async function storageEstimate(): Promise<{ usage: number; quota: number; persisted: boolean } | null> {
  try {
    const e = await navigator.storage.estimate();
    return { usage: e.usage ?? 0, quota: e.quota ?? 0, persisted: (await navigator.storage.persisted?.()) ?? false };
  } catch { return null; }
}
