/**
 * 收件匣自動入帳決策政策（純函式，供預覽、載入與背景自動入帳共用）。
 */
import type { ConfidenceLevel, InboxDisposition } from "@/db/types";
import type { InboxSettings } from "@/db/repo/settings";
import { AUTH_ENABLED } from "@/stores/auth";
import type { InboxEntry } from "./types";
import { isBlockedInboxNotice, matchesWhitelist } from "./blocklist";
import { needsInboxAccountConfirmation } from "./parsers";

export function meetsAutoConfidence(
  confidence: ConfidenceLevel | undefined,
  min: 'high' | 'medium' | 'any' | undefined,
): boolean {
  if (!min || min === 'any') return true;
  if (min === 'high') return confidence === 'high';
  return confidence === 'high' || confidence === 'medium';
}

export function inboxAutoBookPolicy(entry: InboxEntry, config: InboxSettings): InboxDisposition {
  const whitelisted = matchesWhitelist(entry.item, config.whitelist ?? []);
  if (!config.autoBook && !whitelisted) return { action: 'review', reason: '未開啟自動入帳，這個來源也未加入白名單' };
  if (!meetsAutoConfidence(entry.confidence, config.autoBookMinConfidence)) {
    return { action: 'review', reason: '信心度未達自動入帳門檻，請確認後入帳' };
  }
  return { action: 'auto_book', reason: whitelisted ? '通知來源符合白名單，並通過入帳檢查' : '已開啟自動入帳，通知通過入帳檢查' };
}

/** 試跑與正式寫入共用同一組處理條件。 */
export function evaluateInboxAutoBook(entry: InboxEntry, config: InboxSettings): InboxDisposition {
  if (entry.item.merge_with_id) return { action: 'review', reason: '通知已登記合併，請處理整組通知' };
  if (isBlockedInboxNotice(entry.item, config)) return { action: 'skip', reason: '通知符合黑名單' };
  if (entry.noticeVerdict?.trust === 'drop') return { action: 'skip', reason: entry.noticeVerdict.reason };
  if (entry.driftWarning && entry.review === entry.driftWarning) {
    return { action: 'review', reason: '通知格式可能有變動，請核對金額與商家' };
  }
  if (entry.review) return { action: 'review', reason: entry.review };
  if (!entry.drafts.length) return { action: 'review', reason: '通知沒有可辨識的交易金額，請手動補填' };
  if (entry.ambiguous) return { action: 'review', reason: '金額或折抵不明確，請確認後再入帳' };
  if (entry.dup) return { action: 'review', reason: `可能與「${entry.dup.label}」重複，請確認是否為同一筆交易` };
  if (needsInboxAccountConfirmation(entry.drafts, config.defaultAccountId)) {
    return { action: 'review', reason: '無法判斷付款帳戶，請確認或更改帳戶' };
  }
  const hasActiveRule = entry.drafts.some((d) => Object.values(d.appliedRuleIds ?? {}).some(Boolean)
    || d.categorySource === 'rule' || d.accountSource === 'rule');
  if (entry.shadowMatch && !hasActiveRule) return { action: 'review', reason: '觀察期規則建議，請確認後入帳' };
  if (!AUTH_ENABLED) return { action: 'review', reason: '本機模式未啟用通知收件匣' };
  return inboxAutoBookPolicy(entry, config);
}
