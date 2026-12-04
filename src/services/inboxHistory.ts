import { db } from '@/db/schema';
import type { AppliedRuleIds, AutoDecision, InboxBookingOutcome, InboxLedgerRef, Transaction, Transfer } from '@/db/types';
import { inboxBookingOutcome } from './decisionLog';

type HistoryLedgerRow = { kind: 'tx'; row: Transaction } | { kind: 'transfer'; row: Transfer };
interface BookingDetail {
  outcome: InboxBookingOutcome;
  decision: AutoDecision;
  appliedRules?: AppliedRuleIds;
}
export type InboxHistoryRow = HistoryLedgerRow & {
  outcomes: InboxBookingOutcome[];
  recordedAt: number;
  details: BookingDetail[];
};

const keyOf = (kind: InboxLedgerRef['kind'], id: string) => `${kind}:${id}`;

/** 以實際帳目為主，帶入本機決策；舊紀錄或其他裝置同步來的帳目仍可查閱。 */
export async function listInboxHistory(): Promise<InboxHistoryRow[]> {
  const [txs, transfers, decisions, oldMerges] = await Promise.all([
    db.transactions.where('id').startsWith('inbox-').toArray(),
    db.transfers.where('id').startsWith('inbox-').toArray(),
    db.auto_decisions.toArray(),
    db.feedback_signals.where('signalType').equals('merge_duplicate').toArray(),
  ]);
  const oldMergeIds = new Set(oldMerges.map((signal) => signal.decisionId));
  const rows = new Map<string, InboxHistoryRow>();
  for (const row of txs) {
    if (!row.deletedAt && !row.transferId) rows.set(keyOf('tx', row.id), { kind: 'tx', row, outcomes: [], recordedAt: row.createdAt, details: [] });
  }
  for (const row of transfers) {
    if (!row.deletedAt) rows.set(keyOf('transfer', row.id), { kind: 'transfer', row, outcomes: [], recordedAt: row.createdAt, details: [] });
  }
  const bookings = decisions.flatMap((decision) => {
    const known = inboxBookingOutcome(decision);
    const legacyMerge = !known && !decision.completedAt && decision.duplicateOfTxId && oldMergeIds.has(decision.id);
    const outcome = known || (legacyMerge ? 'merged' : undefined);
    if (!outcome || !decision.inboxItemId) return [];
    const linkedId = decision.txId ?? (legacyMerge ? decision.duplicateOfTxId : undefined);
    const refs: InboxLedgerRef[] = decision.ledgerRefs ?? (linkedId ? [{
      kind: rows.has(keyOf('transfer', linkedId)) ? 'transfer' : 'tx', id: linkedId,
    }] : []);
    return [{ decision, outcome, refs }];
  }).sort((a, b) => (b.decision.completedAt ?? b.decision.ts) - (a.decision.completedAt ?? a.decision.ts));
  const missingTxIds = new Set<string>();
  const missingTransferIds = new Set<string>();
  for (const { refs } of bookings) {
    for (const ref of refs) {
      if (!rows.has(keyOf(ref.kind, ref.id))) (ref.kind === 'tx' ? missingTxIds : missingTransferIds).add(ref.id);
    }
  }
  const [moreTx, moreTransfers] = await Promise.all([
    db.transactions.bulkGet([...missingTxIds]), db.transfers.bulkGet([...missingTransferIds]),
  ]);
  for (const row of moreTx) {
    if (row && !row.deletedAt && !row.transferId) rows.set(keyOf('tx', row.id), { kind: 'tx', row, outcomes: [], recordedAt: row.createdAt, details: [] });
  }
  for (const row of moreTransfers) {
    if (row && !row.deletedAt) rows.set(keyOf('transfer', row.id), { kind: 'transfer', row, outcomes: [], recordedAt: row.createdAt, details: [] });
  }
  for (const { decision, outcome, refs } of bookings) {
    for (const [index, ref] of refs.entries()) {
      const item = rows.get(keyOf(ref.kind, ref.id));
      if (!item) continue;
      if (!item.outcomes.includes(outcome)) item.outcomes.push(outcome);
      item.recordedAt = Math.max(item.recordedAt, decision.completedAt ?? decision.ts);
      // 混合轉帳與支出時，依照寫入帳目的原始草稿序號找規則。
      const draftIndex = /^inbox-\d+-(\d+)$/.exec(ref.id)?.[1];
      const fields = decision.bookedRuleIds ?? (outcome === 'merged' ? undefined : decision.appliedRuleIds);
      item.details.push({ outcome, decision, appliedRules: fields?.[draftIndex === undefined ? index : Number(draftIndex)] });
    }
  }
  return [...rows.values()].sort((a, b) => b.recordedAt - a.recordedAt);
}
