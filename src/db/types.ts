/**
 * 資料模型型別（對應 docs/DESIGN.md 第 3 節）。
 * 慣例：*Minor = 最小單位整數金額；*Dec = decimal 字串；date = 本地 'YYYY-MM-DD'；ts / *At = epoch ms。
 */

export interface BaseRow {
  id: string;
  createdAt: number;
  updatedAt: number;
  deletedAt?: number | null;
  isSample?: boolean;
}

export type AccountType = 'cash' | 'bank' | 'epay' | 'credit' | 'stored' | 'brokerage' | 'loan' | 'other';

export interface CreditCardInfo {
  limitMinor: number;
  /** 結帳日（1–31，超過月底以月底計） */
  statementDay: number;
  /** 繳款日 */
  dueDay: number;
  autoPayAccountId?: string;
}

export interface BrokerageInfo {
  settlementAccountId?: string;
}

/** 貸款（房貸、車貸…）：用來產生攤還表、記錄每期還款 */
export interface LoanInfo {
  kind: 'mortgage' | 'car' | 'personal' | 'student' | 'other';
  /** 原始貸款本金（帳戶幣別最小單位） */
  principalMinor: number;
  /** 年利率（%） */
  aprDec: string;
  termMonths: number;
  /** 第一期還款日 */
  firstPaymentDate: string;
  /** 預設扣款帳戶 */
  payFromAccountId?: string;
}

export interface Account extends BaseRow {
  name: string;
  icon: string;
  color: string;
  type: AccountType;
  currency: string;
  initialBalanceMinor: number;
  /** 快取餘額：由 repo 層在同一個 DB 交易中維護，健康檢查可重算 */
  balanceMinor: number;
  includeInNetWorth: boolean;
  isLiability: boolean;
  credit?: CreditCardInfo;
  brokerage?: BrokerageInfo;
  loan?: LoanInfo;
  sort: number;
  archived: 0 | 1;
  groupId?: string;
  note?: string;
  /** 帳號／卡號末四碼（可填 4–5 碼，供自動記帳辨識「轉出到自己其他帳戶」） */
  last4?: string;
}

export type CategoryKind = 'expense' | 'income';
export type SystemCategory = 'dividend' | 'interest' | 'stock_fee' | 'adjust' | 'transfer_fee' | 'stock_buy' | 'stock_sell' | 'debt_out' | 'debt_in';

export interface Category extends BaseRow {
  kind: CategoryKind;
  /** '' 代表主分類（IndexedDB 索引不能用 null） */
  parentId: string;
  name: string;
  icon: string;
  color: string;
  sort: number;
  archived: 0 | 1;
  system?: SystemCategory;
}

export type TxType = 'expense' | 'income' | 'adjust' | 'transfer_fee';

export interface Transaction extends BaseRow {
  type: TxType;
  accountId: string;
  categoryId: string;
  /** 原幣金額（正數；adjust 可為負，代表調降餘額） */
  amountMinor: number;
  currency: string;
  /** 原幣 → 帳戶幣別匯率（同幣別時省略） */
  fxRateDec?: string;
  /** 實際影響帳戶的金額（帳戶幣別，正數；adjust 帶正負號） */
  accountAmountMinor: number;
  /** 換算主幣別金額（報表用） */
  baseAmountMinor: number;
  date: string;
  ts: number;
  note: string;
  merchant?: string;
  /** 電子發票號碼（例如 AB12345678），匯入時用來避免重複 */
  invoiceNo?: string;
  tagIds: string[];
  projectId?: string;
  attachmentIds: string[];
  recurringRuleId?: string;
  installmentId?: string;
  installmentNo?: number;
  transferId?: string;
  stockTradeId?: string;
  dividendId?: string;
  accountSource?: string;
  categorySource?: string;
  reconcileTargetId?: string;
  refundOfTxId?: string;
  decisionId?: string;
  split?: { myShareMinor: number; debtIds: string[] };
  /** 已存在的收入被用於分帳結清，解除連結時還原原有統計設定。 */
  splitReceipt?: { excludeFromStats?: boolean; excludeFromBudget?: boolean };
  undoSettledDebts?: Array<{ debtId: string; settledAt?: number }>;
  excludeFromBudget?: boolean;
  excludeFromStats?: boolean;
}

export interface Transfer extends BaseRow {
  fromAccountId: string;
  toAccountId: string;
  fromAmountMinor: number;
  toAmountMinor: number;
  fxRateDec?: string;
  feeMinor: number;
  baseFeeMinor?: number;
  feeAccountId?: string;
  feeTransactionId?: string;
  date: string;
  ts: number;
  note: string;
  tagIds: string[];
  projectId?: string;
}

export interface Attachment {
  id: string;
  transactionId: string;
  blob: Blob;
  thumb: Blob;
  mime: string;
  width: number;
  height: number;
  createdAt: number;
}

export interface Template extends BaseRow {
  name: string;
  payload: Partial<Pick<Transaction, 'type' | 'accountId' | 'categoryId' | 'amountMinor' | 'currency' | 'note' | 'tagIds' | 'projectId'>>;
  sort: number;
  useCount: number;
}

export interface Tag extends BaseRow {
  name: string;
  color: string;
  sort: number;
}

export interface Project extends BaseRow {
  note?: string;
  name: string;
  icon: string;
  color: string;
  start: string;
  end?: string;
  currency: string;
  budgetMinor?: number;
  status: 'active' | 'done' | 'archived';
  isTravel?: boolean;
}

export interface Budget extends BaseRow {
  name: string;
  periodType: 'month' | 'week' | 'custom';
  customDays?: number;
  startDate: string;
  amountMinor: number;
  currency: string;
  categoryId: string; // '' = 總預算
  projectId: string; // '' = 不限
  rollover: boolean;
  alertPercents: number[];
  active: 0 | 1;
}

export interface BudgetPeriod {
  id: string;
  budgetId: string;
  start: string;
  end: string;
  limitMinor: number;
  spentMinor: number;
  carryOverMinor: number;
}

export interface SavedFilter extends BaseRow {
  name: string;
  sort: number;
  filter: TxFilter;
}

export interface TxFilter {
  start?: string;
  end?: string;
  types?: TxType[];
  accountIds?: string[];
  categoryIds?: string[];
  projectIds?: string[];
  tagIds?: string[];
  tagMode?: 'any' | 'all';
  minMinor?: number;
  maxMinor?: number;
  keyword?: string;
}

export interface RecurrenceRule {
  freq: 'day' | 'week' | 'month' | 'year';
  interval: number;
  byWeekday?: number[];
  byMonthDay?: number;
  monthEndPolicy?: 'clamp' | 'skip';
  until?: string;
  count?: number;
}

export interface RecurringRule extends BaseRow {
  kind: 'normal' | 'subscription';
  name: string;
  template: Partial<Transaction>;
  rule: RecurrenceRule;
  /** 第一次發生日（規則錨點） */
  startDate: string;
  nextDue: string;
  /** 已產生（或已略過）的期數 */
  doneCount: number;
  /** confirm 模式下等待使用者確認的日期 */
  pendingDates: string[];
  mode: 'auto' | 'confirm';
  remindDaysBefore: number;
  /** 單次排程（rule.count === 1）當天要提醒的時間 HH:MM；沒有就是早上 9 點。其他週期帳目不用 */
  at?: string;
  subscription?: { service: string; logo?: string; priceHistory: { date: string; amountMinor: number }[] };
  active: 0 | 1;
}

export interface InstallmentScheduleItem {
  no: number;
  date: string;
  principalMinor: number;
  interestMinor: number;
  feeMinor: number;
  transactionId?: string;
}

export interface Installment extends BaseRow {
  name: string;
  accountId: string;
  categoryId: string;
  principalMinor: number;
  currency: string;
  periods: number;
  aprDec: string;
  feeMinor: number;
  feeMode: 'first' | 'spread';
  firstDate: string;
  schedule: InstallmentScheduleItem[];
  status: 'active' | 'done';
}

export interface Person extends BaseRow {
  name: string;
}

export interface Debt extends BaseRow {
  /** 一次分帳產生的多筆債務共用同一個 groupId */
  groupId?: string;
  personId: string;
  direction: 'they_owe_me' | 'i_owe_them';
  /** 我欠對方、還款時要記入的支出分類 */
  categoryId?: string;
  amountMinor: number;
  currency: string;
  transactionId?: string;
  /** 借出／借入時實際動到帳戶的那筆帳目（有值代表現金已經流動，結清時不計入收支） */
  loanTxId?: string;
  date: string;
  note: string;
  settled: 0 | 1;
  settledAt?: number;
  settleTransferId?: string;
}

export interface Goal extends BaseRow {
  start: string;
  name: string;
  icon: string;
  color: string;
  targetMinor: number;
  currency: string;
  deadline?: string;
  linkedAccountIds: string[];
  manualSavedMinor: number;
  status: 'active' | 'done' | 'archived';
}

export interface ExchangeRate {
  base: string;
  quote: string;
  rateDec: string;
  source: 'api' | 'manual';
  updatedAt: number;
}

export type Market = 'TWSE' | 'TPEX' | 'EMERGING' | 'US' | 'HK';

export interface Stock extends BaseRow {
  market: Market;
  symbol: string;
  name: string;
  currency: string;
  assetType: 'stock' | 'etf' | 'bond_etf';
  industry?: string;
  lotSize: number;
  taxRateDec?: string;
}

export interface StockTrade extends BaseRow {
  stockId: string;
  accountId: string;
  type: 'buy' | 'sell' | 'stock_dividend' | 'split';
  date: string;
  ts: number;
  sharesDec: string;
  priceDec: string;
  feeMinor: number;
  taxMinor: number;
  fxRateDec: string;
  isDCA: boolean;
  isDayTrade?: boolean;
  costMethodSnapshot?: 'avg' | 'fifo';
  realizedPnlMinor?: number;
  cashAccountId?: string;
  transactionId?: string;
  /** 手續費＋稅另記一筆支出（計入收支統計） */
  feeTransactionId?: string;
  syncToLedger: boolean;
  note: string;
}

export interface Dividend extends BaseRow {
  stockId: string;
  accountId: string;
  kind: 'cash' | 'stock';
  exDate: string;
  payDate: string;
  perShareDec: string;
  sharesHeldDec: string;
  grossMinor: number;
  withholdingTaxMinor: number;
  nhiSupplementMinor: number;
  feeMinor: number;
  netMinor: number;
  currency: string;
  stockTradeId?: string;
  transactionId?: string;
  status: 'announced' | 'paid';
}

export interface PriceCache {
  stockId: string;
  priceDec: string;
  prevCloseDec: string;
  changeDec: string;
  changePctDec: string;
  openDec?: string;
  highDec?: string;
  lowDec?: string;
  volume?: number;
  marketTime: number;
  source: string;
  updatedAt: number;
  isManual: boolean;
}

export interface PriceHistory {
  stockId: string;
  date: string;
  closeDec: string;
}

export interface PortfolioSnapshot {
  date: string;
  netWorthMinor: number;
  assetsMinor: number;
  liabilitiesMinor: number;
  investMarketValueMinor: number;
  investCostMinor: number;
  unrealizedPnlMinor: number;
  realizedPnlCumMinor: number;
  dividendCumMinor: number;
  byAccount: Record<string, number>;
  byStock: Record<string, { sharesDec: string; priceDec: string; mvMinor: number }>;
  filled: 'live' | 'backfill';
}

export interface WatchItem extends BaseRow {
  stockId: string;
  sort: number;
  /** triggered：目前價格是否正處於「已觸發」狀態；要先回到條件之外才會重新武裝，再次穿越才會通知 */
  alerts: { op: '>=' | '<='; priceDec: string; enabled: boolean; lastTriggeredAt?: number; triggered?: boolean }[];
}

export interface Reminder {
  id: string;
  kind: 'daily_log' | 'card_due' | 'budget' | 'subscription' | 'price_alert' | 'backup' | 'sync' | 'insight' | 'invoice' | 'inbox';
  refId: string;
  dueAt: number;
  done: 0 | 1;
  /** 使用者按「清除通知」後隱藏；資料列保留，才不會被同一天的檢查重新通知 */
  cleared?: 1;
  notifiedAt?: number;
  title: string;
  body: string;
}

export type RuleStatus = 'candidate' | 'shadow' | 'active' | 'paused' | 'retired';

export interface RuleStats {
  shown: number;
  autoBooked: number;
  cleanAccepted: number;
  editedCategory: number;
  editedAccount: number;
  editedAmount: number;
  rejected: number;
  lastMatchedAt?: number;
}

/** 自動分類規則（見 domain/rules.ts） */
export interface CategoryRule extends BaseRow {
  keyword: string;
  match: 'contains' | 'equals' | 'regex';
  kind: CategoryKind | 'any';
  /** 選填：排除關鍵字（以逗號／頓號分隔，命中則不套用此規則） */
  excludeKeyword?: string;
  /** 選填：金額下限／上限（原幣數值） */
  minAmount?: number;
  maxAmount?: number;
  /** 選填：命中後自動改寫的名稱／備註（例如將冗長店家代碼改為「牛肉麵」） */
  renameNote?: string;
  categoryId: string;
  tagIds?: string[];
  /** 選填：同時指定帳戶（例如「全聯」→ 全支付）；電子發票、對帳單匯入時用來判斷記到哪個帳戶 */
  accountId?: string;
  priority: number;
  enabled: boolean;
  /** 命中次數（統計用） */
  hits: number;
  /** 規則生命週期狀態（舊規則未設時視為 'active'） */
  status?: RuleStatus;
  /** 規則效能統計 */
  stats?: RuleStats;
  /** 規則版本號 */
  version?: number;
  /** 狀態變更原因（例如自動啟用或自動暫停原因） */
  statusReason?: string;
  /** 來源限定（例如 'notify' | 'email' | 'applepay' | 'line'） */
  source?: string;
  /** 卡片／末四碼限定 */
  card?: string;
  /** 幣別限定 */
  currency?: string;
  /** 選填：自動指定專案 */
  projectId?: string;
  /** 選填：正規化後的商家別名 */
  merchantAlias?: string;
}

export interface SettingRow {
  key: string;
  value: unknown;
}

/** 耐用物品：3C、家電、機車、名牌包等大額消費，追蹤「每日持有成本」與「每次使用成本」 */
export interface Durable extends BaseRow {
  name: string;
  icon: string;
  purchaseDate: string;
  /** 購入價（currency 的最小單位） */
  costMinor: number;
  currency: string;
  /** 預計使用幾年（用來畫進度與目標每日成本）；沒設定就不畫 */
  lifeYears?: number;
  /** 使用次數（單車、相機這類用「次」比用「天」有意義的物品才記） */
  uses?: number;
  trackUses?: boolean;
  status: 'active' | 'sold' | 'retired';
  /** 賣掉／淘汰的日期 */
  endDate?: string;
  /** 二手賣出金額 */
  saleMinor?: number;
  /** 購入時記的支出帳目、賣出時記的收入帳目 */
  txId?: string;
  saleTxId?: string;
  /** 賣出收入的帳目被刪除時暫存原本的處置資訊，復原那筆收入時才能還原成「已賣出」 */
  undoSale?: { status: 'sold' | 'retired'; endDate?: string; saleMinor?: number };
  note?: string;
}

/** 心願清單：想買的非必需品先放冷靜期，到期再決定買或不買 */
export interface Wish extends BaseRow {
  name: string;
  priceMinor: number;
  currency: string;
  coolDays: number;
  addedOn: string;
  /** 冷靜期結束日 */
  decideAt: string;
  status: 'waiting' | 'bought' | 'abandoned';
  decidedAt?: number;
  transactionId?: string;
  categoryId?: string;
  note?: string;
  url?: string;
}

/** 本機未捕捉錯誤日誌（非同步寫入 IndexedDB，僅保存在本機） */
export interface AppErrorLog {
  id?: number;
  ts: number;
  type: 'error' | 'unhandledrejection';
  message: string;
  stack?: string;
  url?: string;
}

export type ConfidenceLevel = 'high' | 'medium' | 'low';

export type RuleField = 'category' | 'account' | 'note' | 'tags';
export type AppliedRuleIds = Partial<Record<RuleField, string>>;

export interface InboxDisposition {
  action: 'auto_book' | 'review' | 'skip';
  reason: string;
}

export type InboxBookingOutcome = 'auto_booked' | 'manual_booked' | 'merged';
export interface InboxLedgerRef {
  kind: 'tx' | 'transfer';
  id: string;
  /** 自動入帳時的欄位摘要，用於辨識修改與撤銷。 */
  bookedValues?: string;
}

export type AutoDecisionOutcome =
  | InboxBookingOutcome
  | 'merged_secondary'
  | 'review'
  | 'skipped_non_tx'
  | 'skipped_duplicate'
  | 'skipped_ignored'
  | 'failed'
  | string;

export interface AutoDecisionCandidate {
  ruleId?: string;
  categoryId?: string;
  accountId?: string;
  score?: number;
  confidence?: ConfidenceLevel;
  source?: string;
  reason?: string;
}

/** 自動記帳決策日誌（僅保存本機，不跨裝置同步；不存完整原文，僅存雜湊與 <= 160 字元摘要） */
export interface AutoDecision {
  id: string;
  ts: number;
  source: string;
  sourceEventId?: string;
  txId?: string;
  inboxItemId?: string;
  outcome: AutoDecisionOutcome;
  parserVersion?: string;
  rawHash: string;
  snippet: string;
  matchedRuleId?: string;
  matchedAccountRuleId?: string;
  /** 依草稿順序記下各欄位來源。已入帳版本可再包含人工覆寫。 */
  appliedRuleIds?: AppliedRuleIds[];
  bookedRuleIds?: AppliedRuleIds[];
  inboxDisposition?: InboxDisposition;
  completedAt?: number;
  ledgerRefs?: InboxLedgerRef[];
  duplicateSuggested?: boolean;
  confidence?: number;
  confidenceLevel?: ConfidenceLevel;
  candidates?: AutoDecisionCandidate[];
  chosen?: {
    type?: TxType;
    categoryId?: string;
    accountId?: string;
    amountMinor?: number;
    currency?: string;
    date?: string;
    merchant?: string;
  };
  duplicateOfTxId?: string;
}

export type FeedbackSignalType =
  | 'confirm_clean'
  | 'edit_field'
  | 'skip_non_tx'
  | 'skip_duplicate'
  | 'skip_ignore'
  | 'merge_duplicate'
  | 'undo_delete'
  | 'external_reconcile'
  | 'external_einvoice';

export type FeedbackField =
  | 'category'
  | 'account'
  | 'amount'
  | 'currency'
  | 'date'
  | 'merchant'
  | 'note'
  | 'type'
  | string;

/** 使用者或外部對帳回饋訊號（僅保存本機） */
export interface FeedbackSignal {
  id: string;
  ts: number;
  decisionId?: string;
  ruleId?: string;
  txId?: string;
  signalType: FeedbackSignalType;
  field?: FeedbackField;
  weight: number;
  beforeValue?: string;
  afterValue?: string;
  note?: string;
}

/** 商家別名對照（本機學習快取） */
export interface MerchantAlias {
  id: string;
  rawKey: string;
  alias: string;
  categoryId?: string;
  accountId?: string;
  hits?: number;
  createdAt: number;
  updatedAt: number;
}

/** 載具／電子發票消費明細品項 */
export interface CarrierInvoiceItem {
  name: string;
  qty: number;
  price: number;
}

/** 載具消費明細倉儲紀錄（保存至該期領獎截止日後自動清理） */
export interface CarrierInvoiceRow {
  number: string;
  date: string;
  time?: string;
  amount: number;
  sellerId?: string;
  sellerName: string;
  status: string;
  items: CarrierInvoiceItem[];
  period: string;
  claimTo: string;
  matchedTxId?: string;
  importedAt: number;
  updatedAt: number;
}

