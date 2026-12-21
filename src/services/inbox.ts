/**
 * 自動記帳收件匣（App 端）。
 *
 * 流程：iPhone 捷徑（Apple Pay 交易、銀行簡訊、Siri 一句話）→ POST /api/hook/inbox（捷徑專用權杖）
 * → 伺服器暫存 → App 開啟時取回、解析成帳目草稿 → 使用者確認（或開啟「自動入帳」）→ 記帳並從伺服器刪除。
 *
 * - 入帳成功後才清除通知；固定來源 ID 與本機收據讓失敗重試不重複扣款
 * - 帳戶：學到的卡片對應 → 文字裡的帳戶名稱 → 規則／商家記憶 → 收件匣預設帳戶 → 上次使用的帳戶
 * - 暫存在伺服器上的內容沒有端對端加密（捷徑沒有你的加密密碼）；處理後立即刪除，7 天未處理自動清除
 */
import { INBOX_ENTRIES_CACHE, INBOX_PENDING_SNAPSHOT, useInboxCount, type InboxPendingSnapshot } from "./inboxCount";
import { TEMPLATE_VERSION } from "@/domain/sourceTemplates";
import { db } from "@/db/schema";
import { useSettings } from "@/stores/settings";
import { notifyUser } from "./notify";
import { AUTH_ENABLED } from "@/stores/auth";
import { recordDecision } from "./decisionLog";
import { fallbackAccount, parseContext } from "./quickentry";
import type { InboxEntry } from "./inbox/types";
import { updateChannelHealth as persistChannelHealth } from "./inbox/channelHealth";
import { ackInbox, fetchInbox, getEntriesCacheEpoch, getInboxRoCache, isAttentionSnapshotEntry, setInboxRoCache, syncInboxBlockRulesToServer } from "./inbox/storage";
import { itemEventMs } from "./inbox/parsers";
import { evaluateInboxAutoBook } from "./inbox/policy";
import { enrichInboxEntriesWithAi } from "./inbox/aiEnrich";
import { attachDecisionContext, markDuplicates, prepareInboxEntries } from "./inbox/matching";
import { bookInboxEntries, mergeDuplicate, prepareInboxAutoBook } from "./inbox/actions";

export { useInboxCount };
export { effectiveChannelSource, getChannelHealthAlerts, getChannelHealthSummary } from "./inbox/channelHealth";
export * from "./inbox/types";
export * from "./inbox/blocklist";
export * from "./inbox/links";
export { readCachedInboxEntries, getInboxSyncState, fetchInbox, ackInbox, syncInboxBlockRulesToServer, invalidateInboxReadOnly, clearInboxBookingReceipt } from "./inbox/storage";
export { needsInboxAccountConfirmation, inboxExpiresAt, inboxExpiresSoon, noticeMerchant, itemDate, cardAccount, extractPreferredNoticeAmount, stripNoticeFooter, draftsFromItem, itemEventMs, learnCard } from "./inbox/parsers";
export { meetsAutoConfidence, evaluateInboxAutoBook } from "./inbox/policy";
export { type InboxAiPatch, enrichInboxEntriesWithAi, enrichAmbiguousInboxWithAi } from "./inbox/aiEnrich";
export { matchInboxDebts, settleInboxEntryWithDebt, matchInboxRefunds, offsetInboxEntryAsRefund } from "./inbox/refunds";
export { markDuplicates } from "./inbox/matching";
export { getPendingInboxPair, mergePendingInboxPair, mergeDuplicate, bookInboxEntries, type ConfirmInboxEntryOptions, confirmInboxEntry, skipInboxEntry, finishInboxItem, previewAutoBook } from "./inbox/actions";

let inflightLoad: Promise<InboxEntry[]> | null = null;

export async function loadInbox(): Promise<InboxEntry[]> {
  if (inflightLoad) return inflightLoad;
  inflightLoad = (async () => {
    const database = db;
    const config = useSettings.getState().inbox;
    void syncInboxBlockRulesToServer(config);
    const [items, ctx, fallback] = await Promise.all([fetchInbox(), parseContext(), fallbackAccount()]);
    const out: InboxEntry[] = [];
    const dropped: InboxEntry[] = [];
    for (const entry of await prepareInboxEntries(items, ctx, fallback, true, { deferAi: true })) {
      const decision = evaluateInboxAutoBook(entry, config);
      if (decision.action !== 'skip') {
        out.push(entry);
        continue;
      }
      const { item } = entry;
      dropped.push({ ...entry, drafts: [], review: '已忽略，但通知尚未清除，請重新整理或略過' });
      await recordDecision({
        source: item.source,
        sourceEventId: item.source_event_id ?? undefined,
        inboxItemId: String(item.id),
        outcome: 'skipped_non_tx',
        inboxDisposition: decision,
        parserVersion: TEMPLATE_VERSION,
        rawText: [item.merchant, item.text].filter(Boolean).join('\n'),
        skipPrune: true,
      }).catch(() => undefined);
    }
    if (dropped.length) {
      try { await ackInbox(dropped.map((e) => e.item.id)); }
      catch { out.push(...dropped); }
    }
    const cacheEpoch = getEntriesCacheEpoch();
    await attachDecisionContext(out.filter((e) => e.noticeVerdict?.trust !== 'drop'), ctx, { persist: true }).catch(() => undefined);
    void updateChannelHealth(out).catch(() => undefined);
    if (db === database && getEntriesCacheEpoch() === cacheEpoch && out.length > 0) {
      const attentionCount = out.filter(isAttentionSnapshotEntry).length;
      void database.meta.put({ key: INBOX_ENTRIES_CACHE, value: out }).catch(() => undefined);
      void database.meta.where('key').equals(INBOX_PENDING_SNAPSHOT).modify((row) => {
        const snapshot = row.value as InboxPendingSnapshot;
        row.value = { ...snapshot, ids: out.map((e) => e.item.id), attentionCount };
      }).catch(() => undefined);
    }
    if (out.length > 0) {
      void enrichInboxEntriesWithAi(structuredClone(out), ctx, { emit: true, database, cacheEpoch }).catch(() => undefined);
    }
    return out;
  })().finally(() => {
    inflightLoad = null;
  });
  return inflightLoad;
}


async function updateChannelHealth(entries: InboxEntry[], nowMs = Date.now()): Promise<void> {
  await persistChannelHealth(entries, itemEventMs, nowMs);
}

/**
 * 給操作助手預覽用的收件匣：和 loadInbox 一樣解析、標重複，但「唯讀」——
 * 不認領刪除任何項目（包括 LINE 雜訊），因為預覽不該改動伺服器狀態；真的執行時才走 bookInboxEntries／ackInbox。
 * 短時間內重複呼叫（同一份計畫反覆預覽）用快取，避免一直打伺服器。
 */

export async function loadInboxReadOnly(): Promise<InboxEntry[]> {
  if (!AUTH_ENABLED) return [];
  void syncInboxBlockRulesToServer(useSettings.getState().inbox);
  const policy = JSON.stringify(useSettings.getState().inbox);
  const cached = getInboxRoCache();
  if (cached && cached.dbName === db.name && cached.policy === policy && Date.now() - cached.at < 30_000) return structuredClone(cached.entries);
  const [items, ctx, fallback] = await Promise.all([fetchInbox(), parseContext(), fallbackAccount()]);
  const out = (await prepareInboxEntries(items, ctx, fallback, false, { deferAi: true }))
    .filter((e) => e.noticeVerdict?.trust !== 'drop' || e.item.merge_with_id);
  await attachDecisionContext(out, ctx, { persist: false }).catch(() => undefined);
  setInboxRoCache({ at: Date.now(), dbName: db.name, policy, entries: structuredClone(out) });
  return out;
}

/** 開啟 App 時：開啟「自動入帳」就直接記下看得懂的項目；白名單發送者即使沒開全域自動入帳也直接記；其餘留在收件匣 */
export async function processInboxOnStartup(): Promise<{ booked: number; pending: number; merged: number } | null> {
  if (!AUTH_ENABLED) return null;
  const entries = structuredClone(await loadInbox());
  if (!entries.length) return { booked: 0, pending: 0, merged: 0 };
  const autoReady = await prepareInboxAutoBook(entries, await parseContext(), { alreadyPrepared: true });
  const config = useSettings.getState().inbox;
  for (const e of autoReady) {
    if (!e.decisionId) continue;
    const appliedRuleIds = e.drafts.map((draft) => draft.appliedRuleIds ?? {});
    await db.auto_decisions.where('id').equals(e.decisionId).modify((saved) => {
      if (saved.txId) return;
      saved.inboxDisposition = evaluateInboxAutoBook(e, config);
      saved.appliedRuleIds = appliedRuleIds;
      saved.matchedRuleId = appliedRuleIds[0]?.category;
      saved.matchedAccountRuleId = appliedRuleIds[0]?.account;
    }).catch(() => undefined);
  }
  const r = await bookInboxEntries(autoReady, { skipDuplicates: true, auto: true });
  const clearedSet = new Set(r.clearedItemIds);
  const remaining = entries.filter((e) => !clearedSet.has(e.item.id));
  let merged = 0;
  const amountlessRemaining = remaining.filter((e) => e.drafts.length === 0 && !e.item.merge_with_id);
  if (amountlessRemaining.length) {
    await markDuplicates(remaining).catch(() => undefined);
    for (const e of amountlessRemaining) {
      if (e.dup?.level === 'strong' && e.dup.from === 'ledger' && e.dup.txId) {
        if (await mergeDuplicate(e).catch(() => false)) {
          clearedSet.add(e.item.id);
          merged++;
        }
      }
    }
  }
  const pending = entries.filter((e) => !clearedSet.has(e.item.id)).length;
  useInboxCount.getState().set(pending);
  return { booked: r.count, pending, merged };
}

/** 下拉刷新／回到前景：和開啟 App 一樣處理收件匣（自動入帳、合併重複），有入帳就提示 */
export async function refreshInbox(): Promise<void> {
  const r = await processInboxOnStartup();
  if (r?.booked || r?.merged) notifyUser({ text: `收件匣：自動記下 ${r.booked} 筆${r.merged ? `、合併 ${r.merged} 筆重複通知` : ''}${r.pending ? `，${r.pending} 筆待確認` : ''}` });
}
