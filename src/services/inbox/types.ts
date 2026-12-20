import type { ConfidenceLevel } from '@/db/types';
import type { ResolvedDraft } from '../quickentry';

export interface InboxRaw {
  id: number;
  source: 'auto' | 'voice' | 'applepay' | 'notify' | 'sms' | 'siri' | 'clipboard' | 'share' | 'quick' | 'email' | 'other';
  text: string;
  amount: string;
  merchant: string;
  card: string;
  occurred: string;
  currency?: string | null;
  source_event_id?: string | null;
  event_at?: string | null;
  created_at: string;
  expires_at?: string | null;
  merge_with_id?: number | null;
}

/** 這則可能和已有的帳目、或收件匣裡的另一則是同一次消費 */
export interface InboxDup {
  /** strong：同一天且商家相近或同帳戶；weak：只有金額相同、日期相差 1 天內 */
  level: 'strong' | 'weak';
  /** ledger：已經記在帳本裡；inbox：收件匣裡另一則（例如 Apple Pay 與簡訊通知同一筆付款） */
  from: 'ledger' | 'inbox';
  txId?: string;
  inboxId?: number;
  /** 顯示用：「今天 全聯 $120」「Apple Pay 那筆」 */
  label: string;
  /** 僅供顯示的重複提示，不據此自動合併或刪除 */
  certain?: boolean;
}

export interface MatchedDebtCandidate {
  debtId: string;
  personId: string;
  personName: string;
  amountMinor: number;
  currency: string;
  date: string;
  note: string;
}

export interface MatchedRefundCandidate {
  txId: string;
  date: string;
  merchant: string;
  note: string;
  amountMinor: number;
  currency: string;
  accountId: string;
  categoryId: string;
  projectId?: string;
  matchKind: 'exact' | 'partial';
  overAmountMinor?: number;
}

export interface InboxEntry {
  item: InboxRaw;
  /** 解析出的帳目（Siri 一句話可能有多筆）；空陣列代表看不懂金額，需要手動記 */
  drafts: ResolvedDraft[];
  dup?: InboxDup;
  /** 比對到的未結清應收帳款（朋友欠我） */
  matchedDebts?: MatchedDebtCandidate[];
  /** 比對到的原消費紀錄（收到退款通知時供一鍵沖銷原分類與帳戶） */
  matchedRefunds?: MatchedRefundCandidate[];
  /** 來源不夠可信（例如 LINE 聊天訊息裡剛好有金額）：只留在收件匣等你確認，絕不自動入帳 */
  review?: string;
  /** 多金額／點數折抵／外幣未換算，需人工確認或由 AI 救援 */
  ambiguous?: boolean;
  /** 本機決策日誌 ID */
  decisionId?: string;
  /** 決策信心等級 */
  confidence?: ConfidenceLevel;
  /** 決策理由清單 */
  decisionReasons?: string[];
  /** 第二順位候選規則 */
  secondCandidate?: { label: string; categoryId?: string; accountId?: string; ruleId?: string };
  /** 觀察期（shadow）規則預測結果（只預覽不自動入帳） */
  shadowMatch?: {
    ruleId: string;
    categoryId?: string;
    accountId?: string;
    renameNote?: string;
    label: string;
  };
  /** 來源模板飄移警告 */
  driftWarning?: string;
  noticeVerdict?: NoticeVerdict;
  merchantAlias?: string;
  /** 規則＋AI 聯手產生的單一第一意見（不覆寫硬性金額/重複安全閘門） */
  unifiedOpinion?: {
    verdict: 'book' | 'review' | 'skip_promo' | 'duplicate_hint';
    reason: string;
    confidence: 'high' | 'medium' | 'low';
  };
}

export type NoticeVerdict = { trust: 'ok' } | { trust: 'review' | 'drop'; reason: string };

export interface InboxToken { id: number; name: string; hint: string; created_at: string; last_used_at: string | null; use_count?: number }

export const SOURCE_LABEL: Record<InboxRaw['source'], { icon: string; label: string }> = {
  auto: { icon: '⚡', label: '自動' },
  voice: { icon: '🎙', label: '隨手記' },
  notify: { icon: '🔔', label: '通知' },
  applepay: { icon: '💳', label: 'Apple Pay' },
  sms: { icon: '💬', label: '簡訊' },
  siri: { icon: '🎙', label: 'Siri' },
  clipboard: { icon: '📋', label: '剪貼簿' },
  share: { icon: '📤', label: '分享' },
  quick: { icon: '⚡', label: '快速記帳' },
  email: { icon: '✉️', label: 'Email' },
  other: { icon: '📥', label: '捷徑' },
};

export interface EmailForwardBinding {
  id: number;
  source_email: string;
  forward_address: string;
  status: 'pending_verify' | 'verified';
  verify_url: string | null;
  verify_code: string | null;
  verify_received_at: string | null;
  last_received_at: string | null;
  received_count: number;
  created_at: string;
  updated_at: string;
}

export interface ChannelHealthAlert {
  source: string;
  label: string;
  kind: 'silent' | 'parse_fail';
  message: string;
}

export interface ChannelHealthSummaryItem {
  source: 'applepay' | 'notify' | 'email' | 'einvoice';
  label: string;
  configured: boolean;
  status: 'healthy' | 'warn' | 'idle';
  lastSeenAt: number | null;
  daysSilent: number | null;
  unparsedCount: number;
  driftedTemplates: string[];
  detail: string;
}

