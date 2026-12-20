/**
 * 自動記帳決策日誌、回饋訊號與規則生命週期管理。
 * 所有紀錄僅保存於本機 IndexedDB（auto_decisions / feedback_signals），不跨裝置同步，
 * 且原始通知只保存雜湊（rawHash）與 <= 160 字元摘要（snippet），不留存完整原文。
 */
import { db, uid } from '@/db/schema';
import { invalidateAutocat } from './autocat';
import type {
  AutoDecision,
  AutoDecisionCandidate,
  AutoDecisionOutcome,
  CategoryRule,
  ConfidenceLevel,
  FeedbackField,
  FeedbackSignal,
  FeedbackSignalType,
  InboxBookingOutcome,
  InboxLedgerRef,
  RuleStats,
  RuleStatus,
  Transaction,
  Transfer,
} from '@/db/types';
import { INBOX_PENDING_SNAPSHOT, type InboxPendingSnapshot } from './inboxCount';

export const SNIPPET_MAX_LEN = 160;
export const DECISION_RETENTION_DAYS = 90;
export const DECISION_MAX_ROWS = 2000;
const DAY_MS = 86_400_000;

export const SIGNAL_WEIGHTS: Record<FeedbackSignalType, number> = {
  confirm_clean: 1.0,
  external_reconcile: 1.2,
  external_einvoice: 1.2,
  edit_field: 1.0,
  undo_delete: 1.5,
  skip_ignore: 0.3,
  skip_non_tx: 0,
  skip_duplicate: 0,
  merge_duplicate: 0,
};

/** 截斷摘要至 <= 160 字元 */
export function truncateSnippet(text: string, maxLen = SNIPPET_MAX_LEN): string {
  if (maxLen <= 0) return '';
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  if (maxLen === 1) return clean.slice(0, 1);
  return clean.slice(0, maxLen - 1) + '…';
}

/** 計算原文雜湊（優先使用 Web Crypto SHA-256，環境不支援時退回 FNV-1a） */
export async function hashRawText(text: string): Promise<string> {
  if (!text) return '';
  try {
    if (typeof crypto !== 'undefined' && crypto.subtle && typeof TextEncoder !== 'undefined') {
      const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
      return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
    }
  } catch {
    // 非安全環境或測試環境不支援 subtle 时退回 FNV-1a
  }
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + i;
    h2 = Math.imul(h2, 0x01000193);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

export interface RecordDecisionInput {
  id?: string;
  ts?: number;
  source: string;
  sourceEventId?: string;
  txId?: string;
  inboxItemId?: string;
  outcome: AutoDecisionOutcome;
  parserVersion?: string;
  /** 僅用於產生 rawHash 與截斷 snippet，不會寫入資料庫 */
  rawText?: string;
  rawHash?: string;
  snippet?: string;
  matchedRuleId?: string;
  matchedAccountRuleId?: string;
  appliedRuleIds?: AutoDecision['appliedRuleIds'];
  inboxDisposition?: AutoDecision['inboxDisposition'];
  duplicateSuggested?: boolean;
  confidence?: number;
  confidenceLevel?: ConfidenceLevel;
  candidates?: AutoDecisionCandidate[];
  chosen?: AutoDecision['chosen'];
  duplicateOfTxId?: string;
  /** 批次寫入時可延後清理，避免逐筆掃描索引 */
  skipPrune?: boolean;
}

/** 清理超過 90 天或超過 2000 筆的舊決策紀錄 */
export async function pruneDecisions(now = Date.now()): Promise<number> {
  const cutoff = now - DECISION_RETENTION_DAYS * DAY_MS;
  let deleted = await db.auto_decisions.where('ts').below(cutoff).delete();
  const total = await db.auto_decisions.count();
  if (total > DECISION_MAX_ROWS) {
    const excess = total - DECISION_MAX_ROWS;
    const oldestKeys = await db.auto_decisions.orderBy('ts').limit(excess).primaryKeys();
    if (oldestKeys.length) {
      await db.auto_decisions.bulkDelete(oldestKeys);
      deleted += oldestKeys.length;
    }
  }
  return deleted;
}

/** 記錄一筆自動記帳決策（含摘要截斷與過期清理） */
export async function recordDecision(input: RecordDecisionInput): Promise<AutoDecision> {
  const ts = input.ts ?? Date.now();
  const rawHash = input.rawHash ?? (input.rawText ? await hashRawText(input.rawText) : '');
  const snippet = truncateSnippet(input.snippet ?? input.rawText ?? '', SNIPPET_MAX_LEN);

  const decision: AutoDecision = {
    id: input.id ?? uid(),
    ts,
    source: input.source,
    sourceEventId: input.sourceEventId,
    txId: input.txId,
    inboxItemId: input.inboxItemId,
    outcome: input.outcome,
    parserVersion: input.parserVersion,
    rawHash,
    snippet,
    matchedRuleId: input.matchedRuleId,
    matchedAccountRuleId: input.matchedAccountRuleId,
    appliedRuleIds: input.appliedRuleIds,
    inboxDisposition: input.inboxDisposition,
    duplicateSuggested: input.duplicateSuggested,
    confidence: input.confidence,
    confidenceLevel: input.confidenceLevel,
    candidates: input.candidates,
    chosen: input.chosen,
    duplicateOfTxId: input.duplicateOfTxId,
  };

  await db.auto_decisions.put(decision);
  if (!input.skipPrune) await pruneDecisions(ts);
  return decision;
}

/** 將已建帳的交易 ID 關聯回決策紀錄 */
export async function attachDecisionToTx(decisionId: string, txId: string): Promise<void> {
  await db.auto_decisions.update(decisionId, { txId });
}

export function inboxLedgerRefs(txIds: string[], transferIds: string[]): InboxLedgerRef[] {
  return [
    ...txIds.map((id): InboxLedgerRef => ({ kind: 'tx', id })),
    ...transferIds.map((id): InboxLedgerRef => ({ kind: 'transfer', id })),
  ];
}

export function inboxBookingOutcome(decision: AutoDecision): InboxBookingOutcome | undefined {
  if (decision.outcome === 'auto_booked' || decision.outcome === 'merged' || decision.outcome === 'manual_booked') return decision.outcome;
  if (decision.outcome === 'confirmed' || (decision.outcome === 'review' && decision.txId)) return 'manual_booked';
}

function inboxBookingValues(row?: Transaction | Transfer): string | undefined {
  if (!row || row.deletedAt) return;
  return 'fromAccountId' in row
    ? JSON.stringify([row.fromAccountId, row.toAccountId, row.fromAmountMinor, row.toAmountMinor, row.feeMinor, row.date, row.projectId])
    : JSON.stringify([row.accountId, row.categoryId, row.type, row.amountMinor, row.currency, row.date, row.projectId]);
}

async function readInboxLedgerRefs(refs: InboxLedgerRef[]): Promise<Map<string, Transaction | Transfer>> {
  const [txs, transfers] = await Promise.all([
    db.transactions.bulkGet(refs.filter((r) => r.kind === 'tx').map((r) => r.id)),
    db.transfers.bulkGet(refs.filter((r) => r.kind === 'transfer').map((r) => r.id)),
  ]);
  const indexed = new Map<string, Transaction | Transfer>();
  for (const row of txs) if (row) indexed.set(`tx:${row.id}`, row);
  for (const row of transfers) if (row) indexed.set(`transfer:${row.id}`, row);
  return indexed;
}

/** 在帳目成功儲存後記下完成方式，清除通知重試時沿用原本的紀錄。 */
export async function completeInboxDecision(input: {
  itemId: number | string;
  source?: string;
  decisionId?: string;
  outcome: InboxBookingOutcome | 'merged_secondary';
  ledgerRefs: InboxLedgerRef[];
  bookedRuleIds?: AutoDecision['bookedRuleIds'];
  disposition?: AutoDecision['inboxDisposition'];
}): Promise<void> {
  await db.transaction('rw', [db.auto_decisions, db.transactions, db.transfers], async () => {
    const inboxItemId = String(input.itemId);
    const existing = (input.decisionId ? await db.auto_decisions.get(input.decisionId) : undefined)
      ?? await db.auto_decisions.where('inboxItemId').equals(inboxItemId).first();
    if (existing?.completedAt) return;
    const now = Date.now();
    const rows = (input.outcome === 'auto_booked' || input.outcome === 'manual_booked')
    ? await readInboxLedgerRefs(input.ledgerRefs)
    : undefined;
    const ledgerRefs = rows ? input.ledgerRefs.map((ref) => ({
      ...ref, bookedValues: inboxBookingValues(rows.get(`${ref.kind}:${ref.id}`)),
    })) : input.ledgerRefs;
    await db.auto_decisions.put({
      id: uid(), ts: now, source: input.source ?? 'inbox', rawHash: '', snippet: '',
      ...existing,
      inboxItemId,
      outcome: existing?.outcome === 'auto_booked' ? 'auto_booked' : input.outcome,
      completedAt: now,
      ledgerRefs,
      txId: input.ledgerRefs[0]?.id ?? existing?.txId,
      bookedRuleIds: input.bookedRuleIds ?? existing?.bookedRuleIds,
      inboxDisposition: input.disposition ?? existing?.inboxDisposition,
    });
  });
}

/** 計算規則信心分數（Laplace 平滑 + 久未命中向先驗 0.5 衰減） */
export function computeRuleConfidence(
  rule: Pick<CategoryRule, 'stats'>,
  now = Date.now(),
): { score: number; level: ConfidenceLevel } {
  const stats = rule.stats;
  if (!stats) {
    return { score: 0.5, level: 'medium' };
  }
  const feedbackTotal =
    stats.cleanAccepted +
    stats.editedCategory +
    stats.editedAccount +
    stats.editedAmount +
    stats.rejected;
  const unconfirmedAuto = Math.max(0, stats.autoBooked - feedbackTotal);
  const positive = stats.cleanAccepted + unconfirmedAuto;
  const effectiveShown = Math.max(stats.shown, feedbackTotal, stats.autoBooked);
  const rawScore = (positive + 2) / (effectiveShown + 4);

  let score = rawScore;
  if (stats.lastMatchedAt !== undefined && now > stats.lastMatchedAt) {
    const daysSince = (now - stats.lastMatchedAt) / DAY_MS;
    if (daysSince > DECISION_RETENTION_DAYS) {
      const decay = Math.pow(0.5, (daysSince - DECISION_RETENTION_DAYS) / 180);
      score = 0.5 + (rawScore - 0.5) * decay;
    }
  }

  const level: ConfidenceLevel = score >= 0.75 ? 'high' : score >= 0.45 ? 'medium' : 'low';
  return { score, level };
}

export interface RecordFeedbackInput {
  id?: string;
  ts?: number;
  decisionId?: string;
  ruleId?: string;
  txId?: string;
  signalType: FeedbackSignalType;
  field?: FeedbackField;
  draftIndex?: number;
  weight?: number;
  beforeValue?: string;
  afterValue?: string;
  note?: string;
}

export interface RecordFeedbackResult {
  signal: FeedbackSignal;
  rule?: CategoryRule;
}

function emptyStats(): RuleStats {
  return {
    shown: 0,
    autoBooked: 0,
    cleanAccepted: 0,
    editedCategory: 0,
    editedAccount: 0,
    editedAmount: 0,
    rejected: 0,
  };
}

/** 累計規則曝光或自動入帳次數（讓信心分數具備正確的曝光分母） */
export async function recordRuleExposure(
  ruleId: string,
  opts: { shown?: boolean; autoBooked?: boolean; ts?: number } = {},
): Promise<void> {
  if (!ruleId || (!opts.shown && !opts.autoBooked)) return;
  const ts = opts.ts ?? Date.now();
  let changed = false;
  await db.transaction('rw', [db.rules], async () => {
    const rule = await db.rules.get(ruleId);
    if (!rule || rule.deletedAt) return;
    const stats: RuleStats = { ...emptyStats(), ...rule.stats };
    if (opts.shown) stats.shown += 1;
    if (opts.autoBooked) stats.autoBooked += 1;
    stats.lastMatchedAt = Math.max(stats.lastMatchedAt ?? 0, ts);
    await db.rules.put({ ...rule, stats });
    changed = true;
  });
  if (changed) invalidateAutocat();
}

/** 記錄回饋訊號，並依規則統計更新規則生命週期（觀察期自動啟用／高修正率自動暫停） */
export async function recordFeedback(input: RecordFeedbackInput): Promise<RecordFeedbackResult> {
  const ts = input.ts ?? Date.now();
  const weight = input.weight ?? SIGNAL_WEIGHTS[input.signalType];

  let outSignal!: FeedbackSignal;
  let outRule: CategoryRule | undefined;
  let ruleChanged = false;
  let prevStatus: RuleStatus | undefined;

  await db.transaction('rw', [db.auto_decisions, db.feedback_signals, db.rules], async () => {
    let ruleId = input.ruleId;
    if (!ruleId && input.decisionId) {
      const decision = await db.auto_decisions.get(input.decisionId);
      const { field } = input;
      if (input.signalType === 'edit_field' && (field === 'account' || field === 'category' || field === 'note' || field === 'tags')
        && decision?.appliedRuleIds) {
        const prefix = `inbox-${decision.inboxItemId}-`;
        const txIndex = input.txId?.startsWith(prefix) ? input.txId.slice(prefix.length) : '';
        const index = input.draftIndex ?? (/^\d+$/.test(txIndex) ? Number(txIndex) : 0);
        ruleId = decision.appliedRuleIds[index]?.[field];
      } else if (input.signalType === 'edit_field' && field === 'account') {
        ruleId = decision?.matchedAccountRuleId;
      } else if (input.signalType === 'edit_field' && field === 'category') {
        if (decision?.matchedRuleId) {
          const catRule = await db.rules.get(decision.matchedRuleId);
          if (catRule?.categoryId) ruleId = decision.matchedRuleId;
        }
      } else if (decision?.matchedRuleId) {
        ruleId = decision.matchedRuleId;
      }
    } else if (ruleId && input.signalType === 'edit_field' && input.field === 'category') {
      const catRule = await db.rules.get(ruleId);
      if (!catRule?.categoryId) ruleId = undefined;
    }

    const signal: FeedbackSignal = {
      id: input.id ?? uid(),
      ts,
      decisionId: input.decisionId,
      ruleId,
      txId: input.txId,
      signalType: input.signalType,
      field: input.field,
      weight,
      beforeValue: input.beforeValue,
      afterValue: input.afterValue,
      note: input.note,
    };
    outSignal = signal;
    await db.feedback_signals.put(signal);

    if (!ruleId) return;
    const rule = await db.rules.get(ruleId);
    if (!rule) return;

    const stats: RuleStats = { ...emptyStats(), ...rule.stats };
    let status: RuleStatus = rule.status ?? 'active';
    prevStatus = status;
    let statusReason = rule.statusReason;
    let statsChanged = false;

    if (
      input.signalType === 'confirm_clean' ||
      input.signalType === 'external_reconcile' ||
      input.signalType === 'external_einvoice'
    ) {
      stats.cleanAccepted += 1;
      stats.lastMatchedAt = ts;
      statsChanged = true;

      const totalEdits = stats.editedCategory + stats.editedAccount + stats.editedAmount;
      if (status === 'shadow' && stats.cleanAccepted >= 2 && totalEdits === 0) {
        status = 'active';
        statusReason = '觀察期通過自動啟用';
      }
    } else if (input.signalType === 'edit_field') {
      if (input.field === 'category') stats.editedCategory += 1;
      else if (input.field === 'account') stats.editedAccount += 1;
      else if (input.field === 'amount') stats.editedAmount += 1;
      stats.lastMatchedAt = ts;
      statsChanged = true;
    } else if (input.signalType === 'undo_delete') {
      stats.rejected += 1;
      stats.lastMatchedAt = ts;
      statsChanged = true;
    }

    if (
      (input.signalType === 'edit_field' || input.signalType === 'undo_delete') &&
      status === 'active'
    ) {
      const recentSince = ts - 30 * DAY_MS;
      const allRuleSignals = await db.feedback_signals.where('ruleId').equals(ruleId).toArray();
      const recentRuleSignals = allRuleSignals.filter((s) => s.ts >= recentSince && s.ts <= ts);
      const hasOlderSignals = allRuleSignals.some((s) => s.ts < recentSince);

      const recentEditsAndRejects = recentRuleSignals.filter(
        (s) => s.signalType === 'edit_field' || s.signalType === 'undo_delete',
      ).length;
      const recentUndoDeletes = recentRuleSignals.filter(
        (s) => s.signalType === 'undo_delete',
      ).length;

      const statsEditsAndRejects =
        stats.editedCategory + stats.editedAccount + stats.editedAmount + stats.rejected;
      const effectiveEditsAndRejects = hasOlderSignals
        ? recentEditsAndRejects
        : Math.max(recentEditsAndRejects, statsEditsAndRejects);
      const effectiveUndoDeletes = hasOlderSignals
        ? recentUndoDeletes
        : Math.max(recentUndoDeletes, stats.rejected);

      const { score } = computeRuleConfidence({ stats }, ts);
      const recentClean = recentRuleSignals.filter(
        (s) =>
          s.signalType === 'confirm_clean' ||
          s.signalType === 'external_reconcile' ||
          s.signalType === 'external_einvoice',
      ).length;
      const recentScore = hasOlderSignals
        ? (recentClean + 2) / (recentClean + recentEditsAndRejects + 4)
        : score;
      const effectiveScore = Math.min(score, recentScore);

      if ((effectiveEditsAndRejects >= 3 && effectiveScore < 0.6) || effectiveUndoDeletes >= 2) {
        status = 'paused';
        statusReason = '近期修正率過高，已轉為待確認';
      }
    }

    if (statsChanged || status !== (rule.status ?? 'active') || statusReason !== rule.statusReason) {
      const updated: CategoryRule = {
        ...rule,
        stats,
        status,
        statusReason,
        updatedAt: ts,
      };
      await db.rules.put(updated);
      outRule = updated;
      ruleChanged = true;
    } else {
      outRule = rule;
    }
  });

  if (ruleChanged) invalidateAutocat();
  if (ruleChanged && outRule && prevStatus && outRule.status && outRule.status !== prevStatus) {
    if (outRule.status === 'active' || outRule.status === 'paused') {
      const label = outRule.keyword || outRule.merchantAlias || outRule.id;
      void import('./opLog').then(({ recordOp }) =>
        recordOp({
          kind: outRule!.status === 'active' ? 'rule_auto_promote' : 'rule_auto_pause',
          title: outRule!.status === 'active' ? `規則自動啟用：「${label}」` : `規則自動暫停：「${label}」`,
          detail: outRule!.statusReason,
          ruleId: outRule!.id,
          path: '/settings/rules',
        }),
      ).catch(() => undefined);
    }
  }
  return { signal: outSignal, rule: outRule };
}

export const CONFIDENCE_MIN_SAMPLE = 20;

export interface ConfidenceCalibrationRow {
  level: ConfidenceLevel;
  totalCount: number;
  correctedCount: number;
  correctionRate: number;
  autoBookedCount: number;
  autoCorrectedCount: number;
  autoCorrectionRate: number;
  manualBookedCount: number;
  manualCorrectedCount: number;
  manualCorrectionRate: number;
  lowSample: boolean;
}

export interface HealthMetrics {
  days: number;
  sinceTs: number;
  totalDecisions: number;
  autoBookedCount: number;
  reviewCount: number;
  manualCompletedCount: number;
  autoCorrectedCount: number;
  skippedCount: number;
  /** North Star：自動記帳後未經使用者修正或撤銷的比例（0–1） */
  uneditedAutoBookRate: number;
  /** 自動記帳覆蓋率（autoBookedCount / totalDecisions） */
  autoCoverageRate: number;
  /** 人工待確認率（reviewCount / totalDecisions） */
  reviewRate: number;
  /** 各欄位修正率 */
  fieldEditRates: {
    amount: number;
    currency: number;
    date: number;
    account: number;
    category: number;
  };
  /** 重複判定誤判率 */
  duplicateFalsePositiveRate: number;
  /** 修正次數最多的規則 */
  mostEditedRules: Array<{
    ruleId: string;
    keyword?: string;
    editCount: number;
    rejectCount: number;
    status?: RuleStatus;
  }>;
  /** 候選規則衝突清單 */
  candidateConflicts: Array<{
    decisionId: string;
    ts: number;
    snippet: string;
    candidateCount: number;
    ruleIds: string[];
    categoryIds: string[];
  }>;
  /** 依信心等級拆分的實際修正率校準 */
  confidenceCalibration: ConfidenceCalibrationRow[];
}

function resolveConfidenceLevel(d: AutoDecision): ConfidenceLevel {
  if (d.confidenceLevel === 'high' || d.confidenceLevel === 'medium' || d.confidenceLevel === 'low') {
    return d.confidenceLevel;
  }
  if (typeof d.confidence === 'number') {
    return d.confidence >= 0.85 ? 'high' : d.confidence >= 0.5 ? 'medium' : 'low';
  }
  return 'low';
}

/** 計算近 N 天的自動記帳健康度指標 */
export async function computeHealthMetrics(
  days = 30,
  now = Date.now(),
): Promise<HealthMetrics> {
  const sinceTs = now - days * DAY_MS;
  const [rows, signals, savedSnapshot] = await Promise.all([
    db.auto_decisions.where('ts').between(sinceTs, now, true, true).toArray(),
    db.feedback_signals.where('ts').between(sinceTs, now, true, true).toArray(),
    db.meta.get(INBOX_PENDING_SNAPSHOT),
  ]);
  const snapshot = savedSnapshot?.value as InboxPendingSnapshot | undefined;
  const activeInboxIds = new Set(snapshot?.ids.map(String));
  const byNotice = new Map<string, AutoDecision>();
  for (const row of rows) {
    const key = row.inboxItemId ? `inbox:${row.inboxItemId}` : row.id;
    const existing = byNotice.get(key);
    const currentOutcome = Boolean(inboxBookingOutcome(row) || row.completedAt);
    const previousOutcome = Boolean(existing && (inboxBookingOutcome(existing) || existing.completedAt));
    if (!existing || (currentOutcome && !previousOutcome)
      || (currentOutcome === previousOutcome && row.ts >= existing.ts)) byNotice.set(key, row);
  }
  const decisions = [...byNotice.values()];

  const totalDecisions = decisions.length;
  const autoBooked = decisions.filter((d) => d.outcome === 'auto_booked');
  const manualBooked = decisions.filter((d) => inboxBookingOutcome(d) === 'manual_booked');
  const manualCompleted = decisions.filter((d) => {
    const outcome = inboxBookingOutcome(d);
    return outcome === 'manual_booked' || outcome === 'merged';
  });
  const review = decisions.filter((d) => {
    if (inboxBookingOutcome(d) || d.completedAt) return false;
    const waiting = !snapshot || !d.inboxItemId || activeInboxIds.has(d.inboxItemId);
    const legacyDuplicate = d.outcome === 'skipped_duplicate' && Boolean(d.inboxItemId && activeInboxIds.has(d.inboxItemId));
    return waiting && (d.outcome === 'review' || legacyDuplicate);
  });
  const reviewIds = new Set(review.map((d) => d.id));
  const skipped = decisions.filter(
    (d) => !reviewIds.has(d.id) && (
      d.outcome === 'skipped_non_tx' ||
      d.outcome === 'skipped_duplicate' ||
      d.outcome === 'skipped_ignored'),
  );

  const autoBookedCount = autoBooked.length;
  const reviewCount = review.length;
  const skippedCount = skipped.length;

  const autoByDecision = new Map(autoBooked.map((d) => [d.id, d]));
  const autoByTx = new Map<string, AutoDecision>();
  for (const d of autoBooked) {
    if (d.txId) autoByTx.set(d.txId, d);
    for (const ref of d.ledgerRefs ?? []) autoByTx.set(ref.id, d);
  }
  const manualByDecision = new Map(manualBooked.map((d) => [d.id, d]));
  const manualByTx = new Map<string, AutoDecision>();
  for (const d of manualBooked) {
    if (d.txId) manualByTx.set(d.txId, d);
    for (const ref of d.ledgerRefs ?? []) manualByTx.set(ref.id, d);
  }
  const editedAutoIds = new Set<string>();
  const editedManualIds = new Set<string>();
  for (const signal of signals) {
    if (signal.signalType !== 'edit_field' && signal.signalType !== 'undo_delete') continue;
    const autoDec = (signal.decisionId ? autoByDecision.get(signal.decisionId) : undefined)
      ?? (signal.txId ? autoByTx.get(signal.txId) : undefined);
    if (autoDec && signal.ts >= (autoDec.completedAt ?? autoDec.ts)) editedAutoIds.add(autoDec.id);

    const manualDec = (signal.decisionId ? manualByDecision.get(signal.decisionId) : undefined)
      ?? (signal.txId ? manualByTx.get(signal.txId) : undefined);
    if (manualDec && signal.ts >= manualDec.ts) editedManualIds.add(manualDec.id);
  }
  // 同步回來的交易修改和轉帳編輯可能沒有本機回饋訊號。
  const bookedRefs = [...autoBooked, ...manualBooked].flatMap((d) =>
    (d.ledgerRefs ?? []).filter((ref) => ref.bookedValues !== undefined),
  );
  if (bookedRefs.length) {
    const live = await readInboxLedgerRefs(bookedRefs);
    for (const d of autoBooked) {
      if (d.ledgerRefs?.some((ref) => ref.bookedValues !== undefined
        && inboxBookingValues(live.get(`${ref.kind}:${ref.id}`)) !== ref.bookedValues)) editedAutoIds.add(d.id);
    }
    for (const d of manualBooked) {
      if (d.ledgerRefs?.some((ref) => ref.bookedValues !== undefined
        && inboxBookingValues(live.get(`${ref.kind}:${ref.id}`)) !== ref.bookedValues)) editedManualIds.add(d.id);
    }
  }

  const calBuckets: Record<ConfidenceLevel, {
    autoBookedCount: number;
    autoCorrectedCount: number;
    manualBookedCount: number;
    manualCorrectedCount: number;
  }> = {
    high: { autoBookedCount: 0, autoCorrectedCount: 0, manualBookedCount: 0, manualCorrectedCount: 0 },
    medium: { autoBookedCount: 0, autoCorrectedCount: 0, manualBookedCount: 0, manualCorrectedCount: 0 },
    low: { autoBookedCount: 0, autoCorrectedCount: 0, manualBookedCount: 0, manualCorrectedCount: 0 },
  };
  for (const d of autoBooked) {
    const lvl = resolveConfidenceLevel(d);
    calBuckets[lvl].autoBookedCount += 1;
    if (editedAutoIds.has(d.id)) calBuckets[lvl].autoCorrectedCount += 1;
  }
  for (const d of manualBooked) {
    const lvl = resolveConfidenceLevel(d);
    calBuckets[lvl].manualBookedCount += 1;
    if (editedManualIds.has(d.id)) calBuckets[lvl].manualCorrectedCount += 1;
  }
  const confidenceCalibration: ConfidenceCalibrationRow[] = (['high', 'medium', 'low'] as const).map((level) => {
    const b = calBuckets[level];
    const totalCount = b.autoBookedCount + b.manualBookedCount;
    const correctedCount = b.autoCorrectedCount + b.manualCorrectedCount;
    return {
      level,
      totalCount,
      correctedCount,
      correctionRate: totalCount > 0 ? correctedCount / totalCount : 0,
      autoBookedCount: b.autoBookedCount,
      autoCorrectedCount: b.autoCorrectedCount,
      autoCorrectionRate: b.autoBookedCount > 0 ? b.autoCorrectedCount / b.autoBookedCount : 0,
      manualBookedCount: b.manualBookedCount,
      manualCorrectedCount: b.manualCorrectedCount,
      manualCorrectionRate: b.manualBookedCount > 0 ? b.manualCorrectedCount / b.manualBookedCount : 0,
      lowSample: totalCount > 0 && totalCount < CONFIDENCE_MIN_SAMPLE,
    };
  });

  const uneditedAutoBookRate =
    autoBookedCount > 0 ? Math.max(0, (autoBookedCount - editedAutoIds.size) / autoBookedCount) : 0;

  const autoCoverageRate = totalDecisions > 0 ? autoBookedCount / totalDecisions : 0;
  const reviewRate = totalDecisions > 0 ? reviewCount / totalDecisions : 0;

  const editableIds = new Set([...autoBooked, ...review, ...manualCompleted].map((d) => d.id));
  const editDenom = editableIds.size;
  const countFieldEdits = (field: string): number => {
    const seen = new Set<string>();
    for (const s of signals) {
      if (s.signalType === 'edit_field' && s.field === field) {
        if (s.decisionId && !editableIds.has(s.decisionId)) {
          continue;
        }
        seen.add(s.decisionId ?? s.id);
      }
    }
    return seen.size;
  };

  const fieldEditRates = {
    amount: editDenom > 0 ? Math.min(1, countFieldEdits('amount') / editDenom) : 0,
    currency: editDenom > 0 ? Math.min(1, countFieldEdits('currency') / editDenom) : 0,
    date: editDenom > 0 ? Math.min(1, countFieldEdits('date') / editDenom) : 0,
    account: editDenom > 0 ? Math.min(1, countFieldEdits('account') / editDenom) : 0,
    category: editDenom > 0 ? Math.min(1, countFieldEdits('category') / editDenom) : 0,
  };

  const flaggedDuplicates = decisions.filter((d) => d.duplicateSuggested || d.outcome === 'skipped_duplicate');
  const flaggedDupIds = new Set(flaggedDuplicates.map((d) => d.id));
  const falsePositiveDupIds = new Set(
    signals
      .filter(
        (s) =>
          s.decisionId &&
          flaggedDupIds.has(s.decisionId) &&
          (s.signalType === 'confirm_clean' || s.signalType === 'undo_delete'),
      )
      .map((s) => s.decisionId as string),
  );
  for (const d of flaggedDuplicates) {
    if (inboxBookingOutcome(d) === 'manual_booked') falsePositiveDupIds.add(d.id);
  }
  const duplicateFalsePositiveRate =
    flaggedDuplicates.length > 0 ? falsePositiveDupIds.size / flaggedDuplicates.length : 0;

  // 統計修正次數最多的規則
  const ruleAgg = new Map<string, { editCount: number; rejectCount: number }>();
  for (const s of signals) {
    if (!s.ruleId) continue;
    if (s.signalType !== 'edit_field' && s.signalType !== 'undo_delete') continue;
    const cur = ruleAgg.get(s.ruleId) ?? { editCount: 0, rejectCount: 0 };
    if (s.signalType === 'edit_field') cur.editCount += 1;
    else cur.rejectCount += 1;
    ruleAgg.set(s.ruleId, cur);
  }

  const ruleIdsToFetch = [...ruleAgg.keys()];
  const fetchedRules = ruleIdsToFetch.length ? await db.rules.bulkGet(ruleIdsToFetch) : [];
  const ruleMap = new Map<string, CategoryRule>();
  for (const r of fetchedRules) {
    if (r) ruleMap.set(r.id, r);
  }

  const mostEditedRules = [...ruleAgg.entries()]
    .map(([ruleId, counts]) => {
      const r = ruleMap.get(ruleId);
      return {
        ruleId,
        keyword: r?.keyword,
        editCount: counts.editCount,
        rejectCount: counts.rejectCount,
        status: r?.status ?? (r ? 'active' : undefined),
      };
    })
    .sort((a, b) => b.editCount + b.rejectCount - (a.editCount + a.rejectCount))
    .slice(0, 10);

  // 候選規則衝突：同一筆決策有多個候選且建議不同分類或帳戶
  const candidateConflicts: HealthMetrics['candidateConflicts'] = [];
  for (const d of decisions) {
    if (!d.candidates || d.candidates.length < 2) continue;
    const catSet = new Set(d.candidates.map((c) => c.categoryId).filter(Boolean) as string[]);
    const accSet = new Set(d.candidates.map((c) => c.accountId).filter(Boolean) as string[]);
    if (catSet.size > 1 || accSet.size > 1) {
      candidateConflicts.push({
        decisionId: d.id,
        ts: d.ts,
        snippet: d.snippet,
        candidateCount: d.candidates.length,
        ruleIds: d.candidates.map((c) => c.ruleId).filter(Boolean) as string[],
        categoryIds: [...catSet],
      });
    }
  }

  return {
    days,
    sinceTs,
    totalDecisions,
    autoBookedCount,
    reviewCount,
    manualCompletedCount: manualCompleted.length,
    autoCorrectedCount: editedAutoIds.size,
    skippedCount,
    uneditedAutoBookRate,
    autoCoverageRate,
    reviewRate,
    fieldEditRates,
    duplicateFalsePositiveRate,
    mostEditedRules,
    candidateConflicts,
    confidenceCalibration,
  };
}
