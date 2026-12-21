/**
 * 操作助手（Agent）的「計畫 → 預覽」層，全部是純函式，不碰資料庫、不呼叫 AI。
 *
 * 流程：AI 只產出「工具＋參數」的步驟（伺服器已先做白名單驗證）→ 這裡再驗證一次、把名稱換成 id，
 * 並在「記憶體裡的工作副本」上依序模擬每一步（後面的步驟看得到前面步驟的結果），算出影響預覽
 * （受影響筆數、預算變化、帳戶餘額是否變動）。使用者確認後，才由 services/agent.ts 把同樣的操作真的寫入。
 *
 * 安全：工具白名單；每個工具的參數都重新驗證；一次最多改 MAX_AFFECTED 筆帳目。
 * v4.1.12：新增 edit_transaction（改單筆帳目）與 delete_transaction（刪帳目）。刪除是軟刪除、整包可一鍵還原，一次最多 MAX_DELETE 筆；
 * 改金額／帳戶／日期必須明確指到「一筆」（符合多筆就擋下，請使用者說得更具體），不會把一堆帳目改成同一個金額。
 * v4.1.0 起動作圖譜擴大到「記帳、轉帳（含還款）、結清欠款、存入目標、買進股票」，預覽會在帳戶餘額的工作副本上依序模擬
 * （後面的步驟看得到前面步驟的結果）。
 * 這幾個會動到帳戶的工具目前只支援主幣別帳戶（外幣需要匯率，請用記帳面板）。
 */
import { addInstallmentTool, addRecurring, addRule, manageRecurringTool, prepayment, setBudget } from './plan/budgetTools';
import {
  addAccountTool,
  addCategoryTool,
  addDebtTool,
  addGoal,
  addProjectTool,
  editGoalTool,
  goalDepositTool,
  manageDebtTool,
  manageDurableTool,
  setTravelModeTool,
  settleDebtTool,
} from './plan/entityTools';
import { manageInboxTool } from './plan/inboxTool';
import { addDividendTool, tradeStockTool } from './plan/investTools';
import { addTransactionTool, deleteTransferTool, deleteTxTool, editTxTool, reclassify, transferTool } from './plan/txTools';
import { MAX_STEPS, opsOf, type AgentData, type PlanDiff, type RawStep, type ResolvedStep, type ToolHandler, type ToolName, type Work } from './plan/types';

export type {
  AgentData,
  InboxDraftItem,
  InboxEntryItem,
  Op,
  PlanDeps,
  PlanDiff,
  RawStep,
  ResolvedStep,
  StepPreview,
  ToolName,
} from './plan/types';
export { MAX_AFFECTED, MAX_DELETE, MAX_STEPS, opsOf } from './plan/types';
export { budgetCovers, findAccount, findCategory, spentInMonth } from './plan/helpers';

// ───────────── 入口 ─────────────

const TOOL_REGISTRY: Record<ToolName, ToolHandler> = {
  reclassify: (a, d, _W, work) => reclassify(a, d, work),
  set_budget: (a, d, _W, work, draftBudgets) => setBudget(a, d, work, draftBudgets),
  add_recurring: (a, d) => addRecurring(a, d),
  prepayment_sim: (a, d) => prepayment(a, d),
  add_goal: (a, d, W) => {
    const r = addGoal(a, d);
    if (r.op?.kind === 'goal') W.draftGoals.set(r.op.input.name, r.op);
    return r;
  },
  add_rule: (a, d, _W, work) => addRule(a, d, work),
  add_transaction: (a, d, W, work) => addTransactionTool(a, d, W, work),
  transfer: (a, d, W) => transferTool(a, d, W),
  add_debt: (a, d, W) => addDebtTool(a, d, W),
  settle_debt: (a, d, W) => settleDebtTool(a, d, W),
  goal_deposit: (a, d, W) => goalDepositTool(a, d, W),
  buy_stock: (a, d, W) => tradeStockTool('buy', a, d, W),
  sell_stock: (a, d, W) => tradeStockTool('sell', a, d, W),
  edit_transaction: (a, d, W, work) => editTxTool(a, d, work, W),
  delete_transaction: (a, d, W, work) => deleteTxTool(a, d, work, W),
  add_category: (a, d, W) => addCategoryTool(a, d, W),
  add_account: (a, d, W) => addAccountTool(a, d, W),
  add_project: (a, d, W) => addProjectTool(a, d, W),
  set_travel_mode: (a, d) => setTravelModeTool(a, d),
  manage_recurring: (a, d, W) => manageRecurringTool(a, d, W),
  manage_inbox: (a, d, W) => manageInboxTool(a, d, W),
  add_installment: (a, d, W) => addInstallmentTool(a, d, W),
  add_dividend: (a, d, W) => addDividendTool(a, d, W),
  manage_durable: (a, d, W) => manageDurableTool(a, d, W),
  delete_transfer: (a, d, W) => deleteTransferTool(a, d, W),
  manage_debt: (a, d, W) => manageDebtTool(a, d, W),
  edit_goal: (a, d, W) => editGoalTool(a, d, W),
};

/** 驗證並模擬整份計畫。回傳每一步的預覽與要執行的操作；不修改傳入的資料（在複本上模擬） */
export function resolvePlan(steps: RawStep[], data: AgentData): ResolvedStep[] {
  // 工作副本：這份計畫裡新建的分類／帳戶／專案直接加進清單，後面的步驟用名稱就找得到（執行時再把草稿 id 換成真的 id）
  const d: AgentData = {
    ...data,
    categories: [...data.categories],
    accounts: [...data.accounts],
    goals: data.goals?.map((g) => ({ ...g })),
    trades: data.trades ? [...data.trades] : undefined,
    recurring: data.recurring.map((r) => ({ ...r, pendingDates: [...r.pendingDates], template: { ...r.template } })),
    debts: (data.debts ?? []).map((x) => ({ ...x })),
    projects: [...(data.projects ?? [])],
    durables: (data.durables ?? []).map((x) => ({ ...x })),
  };
  const work = data.txs.map((t) => ({ ...t }));
  const draftBudgets = data.budgets.map((b) => ({ ...b }));
  const W: Work = { balances: new Map(data.accounts.map((a) => [a.id, a.balanceMinor])), draftGoals: new Map(), settled: new Set(), shares: new Map(), draftProjects: new Map(), removedDebts: new Set(), settleEffects: new Map(), draftSeq: 0 };
  const out: ResolvedStep[] = [];
  for (const s of steps.slice(0, MAX_STEPS)) {
    const a = (s.args && typeof s.args === 'object' ? s.args : {}) as Record<string, unknown>;
    const handler = Object.prototype.hasOwnProperty.call(TOOL_REGISTRY, s.tool) ? TOOL_REGISTRY[s.tool as ToolName] : undefined;
    if (handler) out.push(handler(a, d, W, work, draftBudgets));
    else out.push({ op: null, preview: { tool: 'reclassify', title: '不支援的操作', lines: [], warnings: [], blocked: `不支援的操作「${String(s.tool).slice(0, 20)}」` } });
  }
  if (data.snapshot) for (const step of out) step.snapshot = data.snapshot;
  return out;
}

/** 影響彙總（執行預覽卡最上面那排） */
export function summarizePlan(steps: ResolvedStep[]): PlanDiff {
  const d: PlanDiff = { affectedTx: 0, budgetChanges: 0, rulesCreated: 0, goalsCreated: 0, autoRulesCreated: 0, txCreated: 0, accountsTouched: 0, debtsSettled: 0, debtsCreated: 0, executable: 0, blocked: 0, readonly: 0 };
  const accountIds = new Set<string>();
  for (const s of steps) {
    if (s.preview.blocked) { d.blocked++; continue; }
    if (opsOf(s).length) d.executable++; else if (s.preview.readonly) d.readonly++;
    d.affectedTx += s.preview.affectedTx ?? 0;
    d.budgetChanges += s.preview.budgetChanges ?? 0;
    d.rulesCreated += s.preview.rulesCreated ?? 0;
    d.goalsCreated += s.preview.goalsCreated ?? 0;
    d.autoRulesCreated += s.preview.autoRulesCreated ?? 0;
    d.txCreated += s.preview.txCreated ?? 0;
    for (const id of s.preview.accountIds ?? []) accountIds.add(id);
    d.debtsSettled += s.preview.debtsSettled ?? 0;
    d.debtsCreated += s.preview.debtsCreated ?? 0;
  }
  d.accountsTouched = accountIds.size;
  return d;
}
