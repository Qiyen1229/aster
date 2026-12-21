import type { Account, AppliedRuleIds, Budget, Category, CategoryRule, Dividend, Durable, ExchangeRate, Goal, Installment, Project, RecurringRule, StockTrade, Transaction, Transfer } from '@/db/types';
import type { TwFeeConfig } from '@/domain/invest/fees-tw';
import type Decimal from 'decimal.js';

export interface InboxDraftItem {
  kind: 'expense' | 'income' | 'transfer';
  amount: number;
  currency?: string;
  accountId: string;
  toAccountId?: string;
  categoryId?: string;
  projectId?: string;
  note: string;
  date: string;
  time?: string;
  tagIds: string[];
  categorySource: 'rule' | 'default' | 'memory' | 'text';
  accountSource: 'text' | 'rule' | 'memory' | 'default';
  dateGiven: boolean;
  raw: string;
  appliedRuleIds?: AppliedRuleIds;
}

export interface InboxEntryItem {
  item: { id: number; merchant: string; text: string; source?: string; merge_with_id?: number | null };
  needsAccountConfirmation?: boolean;
  ambiguous?: boolean;
  review?: string | boolean;
  dup?: { level: string };
  drafts: InboxDraftItem[];
}

export interface PlanDeps {
  resolveRate?: (rates: Map<string, ExchangeRate>, from: string, to: string) => Decimal | null;
  travelDraftDefaults?: (draft: { currency?: string }, travel: Project | undefined, accCurrency: string, baseCurrency: string) => { currency: string };
}

export const MAX_AFFECTED = 500;
export const MAX_STEPS = 8;
/** 一次最多刪幾筆帳目 */
export const MAX_DELETE = 20;

export type ToolName = 'reclassify' | 'set_budget' | 'add_recurring' | 'prepayment_sim' | 'add_goal' | 'add_rule'
  | 'add_transaction' | 'transfer' | 'add_debt' | 'settle_debt' | 'goal_deposit' | 'buy_stock' | 'sell_stock' | 'edit_transaction' | 'delete_transaction'
  | 'add_installment' | 'add_project' | 'set_travel_mode' | 'manage_recurring' | 'manage_inbox' | 'add_category' | 'add_dividend'
  | 'manage_durable' | 'delete_transfer' | 'manage_debt' | 'edit_goal' | 'add_account';
export interface RawStep { tool: string; args: Record<string, unknown> }

/** 計畫執行時要真的做的事（services/agent.ts 照這個寫入） */
export type Op =
  | { kind: 'recat'; ids: string[]; categoryId: string }
  | { kind: 'budget'; id?: string; input: Omit<Budget, 'id' | 'createdAt' | 'updatedAt'> }
  | { kind: 'recurring'; input: Omit<RecurringRule, 'id' | 'createdAt' | 'updatedAt' | 'nextDue' | 'doneCount' | 'pendingDates'> }
  | { kind: 'tx_edit'; id: string; set: { amountMinor?: number; categoryId?: string; accountId?: string; note?: string; date?: string; projectId?: string; tagNames?: string[]; excludeFromBudget?: boolean; excludeFromStats?: boolean } }
  | { kind: 'tx_delete'; ids: string[] }
  | { kind: 'goal'; input: Omit<Goal, 'id' | 'createdAt' | 'updatedAt'> }
  | { kind: 'rule'; input: Omit<CategoryRule, 'id' | 'createdAt' | 'updatedAt' | 'hits'> }
  | { kind: 'tx'; draftId?: string; input: { type: 'expense' | 'income'; accountId: string; categoryId: string; amountMinor: number; currency: string; date: string; note: string; projectId?: string; tagNames?: string[]; merchant?: string; excludeFromBudget?: boolean; excludeFromStats?: boolean; split?: { myShareMinor: number; personName?: string; shares?: { personName: string; amountMinor: number }[] } } }
  | { kind: 'transfer'; input: { fromAccountId: string; toAccountId: string; amountMinor: number; date: string; note: string } }
  | { kind: 'debt'; input: { direction: 'i_owe_them' | 'they_owe_me'; personName: string; amountMinor: number; currency: string; date: string; note: string; accountId?: string } }
  | { kind: 'settle'; debtId: string; accountId?: string }
  | { kind: 'goal_deposit'; goalId: string; amountMinor: number }
  | { kind: 'trade'; input: { side: 'buy' | 'sell'; stockId: string; accountId: string; date: string; sharesDec: string; priceDec: string; feeMinor: number; taxMinor: number; cashAccountId: string } }
  | { kind: 'category'; draftId: string; input: { name: string; kind: 'expense' | 'income'; parentId: string } }
  | { kind: 'account'; draftId: string; input: { name: string; type: 'bank' | 'cash' | 'credit' | 'epay'; currency: string; initialBalanceMinor: number } }
  | { kind: 'project'; draftId: string; input: Omit<Project, 'id' | 'createdAt' | 'updatedAt'> }
  | { kind: 'travel'; projectId: string | null }
  | { kind: 'installment'; input: Omit<Installment, 'id' | 'createdAt' | 'updatedAt' | 'schedule' | 'status'> }
  | { kind: 'recurring_manage'; ruleId: string; action: 'confirm' | 'skip' | 'pause' | 'resume' | 'delete' | 'edit'; date?: string; amountMinor?: number; day?: number; mode?: 'auto' | 'confirm' }
  | { kind: 'inbox'; action: 'book' | 'skip'; entries: InboxEntryItem[]; travelProjectId?: string }
  | { kind: 'dividend'; input: Omit<Dividend, 'id' | 'createdAt' | 'updatedAt' | 'transactionId' | 'stockTradeId'> & { syncToLedger: boolean } }
  | { kind: 'durable_add'; draftId: string; input: { name: string; costMinor: number; currency: string; purchaseDate: string; lifeYears?: number } }
  | { kind: 'durable_use'; durableId: string }
  | { kind: 'durable_sell'; durableId: string; endDate: string; saleMinor: number; income?: { accountId: string; categoryId: string } }
  | { kind: 'transfer_delete'; ids: string[] }
  | { kind: 'debt_manage'; action: 'delete' | 'unsettle'; debtIds: string[] }
  | { kind: 'goal_edit'; goalId: string; set: { targetMinor?: number; deadline?: string | null; linkedAccountIds?: string[]; status?: 'active' | 'archived' } };

export interface StepPreview {
  tool: ToolName;
  /** 一句話標題，例如「把 23 筆帳目改歸到「通勤」」 */
  title: string;
  /** 影響明細（每行一件事） */
  lines: string[];
  /** 抽樣幾筆讓使用者核對（reclassify） */
  samples?: { date: string; note: string; amountMinor: number; from: string }[];
  warnings: string[];
  /** 有值代表這一步無法執行（原因） */
  blocked?: string;
  /** 只試算、不會寫入任何資料 */
  readonly?: boolean;
  /** 影響統計（彙總成 Diff 卡） */
  affectedTx?: number;
  budgetChanges?: number;
  rulesCreated?: number;
  /** 新增的存錢目標、自動分類規則數 */
  goalsCreated?: number;
  autoRulesCreated?: number;
  /** 動到幾個帳戶的餘額、新增幾筆帳目／交易、結清幾筆欠款 */
  accountsTouched?: number;
  /** 動到餘額的帳戶 id：彙總時同一個帳戶不重複算（轉帳進出同一個帳戶的好幾步只算一個） */
  accountIds?: string[];
  txCreated?: number;
  debtsSettled?: number;
  debtsCreated?: number;
}

/** op＝這一步要做的一件事；ops＝一步要做好幾件事（例如結清同一個人的多筆欠款） */
export interface ResolvedStep { preview: StepPreview; op: Op | null; ops?: Op[]; snapshot?: { dbName: string; revision: string; settings: string } }
export const opsOf = (s: ResolvedStep): Op[] => (s.preview.blocked ? [] : s.ops ?? (s.op ? [s.op] : []));

export interface AgentData {
  today: string;
  baseCurrency: string;
  monthStartDay: number;
  categories: Category[];
  accounts: Account[];
  budgets: Budget[];
  recurring: RecurringRule[];
  goals?: Goal[];
  rules?: CategoryRule[];
  /** 候選帳目（近一年，未刪除）；預覽在這份的複本上模擬 */
  txs: Transaction[];
  defaultAccountId?: string;
  debts?: { id: string; personName: string; direction: 'they_owe_me' | 'i_owe_them'; amountMinor: number; currency: string; note: string; settled: number; loanTxId?: string; settleTransferId?: string }[];
  /** 已有的投資標的（含最新報價）；買進只支援這份清單裡的標的 */
  stocks?: { id: string; symbol: string; name: string; market: string; currency: string; assetType: 'stock' | 'etf' | 'bond_etf'; lotSize: number; priceDec?: string; taxRateDec?: string }[];
  /** 目前各標的的持股股數（標的 id → 股數字串）；賣出用它檢查夠不夠賣 */
  holdings?: Record<string, string>;
  trades?: StockTrade[];
  exchangeRates?: ExchangeRate[];
  snapshot?: ResolvedStep['snapshot'];
  feeConfig?: TwFeeConfig;
  defaultBrokerageId?: string;
  /** v4.1.39 全能助手：專案、耐久財、轉帳、收件匣（預覽用，執行時以資料庫為準） */
  projects?: Project[];
  tags?: { id: string; name: string }[];
  durables?: Durable[];
  transfers?: Transfer[];
  inbox?: InboxEntryItem[];
  travelProjectId?: string | null;
  deps?: PlanDeps;
}

export interface PlanDiff { affectedTx: number; budgetChanges: number; rulesCreated: number; goalsCreated: number; autoRulesCreated: number; txCreated: number; accountsTouched: number; debtsSettled: number; debtsCreated: number; executable: number; blocked: number; readonly: number }

/** 預覽時的工作副本：帳戶餘額、這份計畫裡新建的目標、已結清的欠款（後面的步驟看得到前面步驟的結果） */
export interface Work {
  balances: Map<string, number>;
  draftGoals: Map<string, Extract<Op, { kind: 'goal' }>>;
  settled: Set<string>;
  /** 這份計畫買賣之後的持股股數（標的 id → 股數） */
  shares: Map<string, Decimal>;
  /** 這份計畫裡剛建立的專案（名稱 → op），set_travel_mode 可以直接切換過去 */
  draftProjects: Map<string, Extract<Op, { kind: 'project' }>>;
  /** 這份計畫裡已刪除的欠款 id */
  removedDebts: Set<string>;
  /** 這份計畫裡結清欠款時入帳的金額（欠款 id → 帳戶與增減），後面的取消結清／刪除要能退回 */
  settleEffects: Map<string, { accountId: string; delta: number }>;
  /** 草稿 id 流水號（分類／帳戶／專案／耐久財共用，前綴不同） */
  draftSeq: number;
}

export type ToolHandler = (a: Record<string, unknown>, d: AgentData, W: Work, work: Transaction[], draftBudgets: Budget[]) => ResolvedStep;
