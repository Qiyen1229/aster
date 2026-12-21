/**
 * 記帳畫布共用的型別、常數與儲存提交流程（支出／收入／轉帳／應收應付／還款收款／餘額調整）。
 */
import type Decimal from 'decimal.js';
import { db } from '@/db/schema';
import type { Account, Category, Debt, Person } from '@/db/types';
import {
  addTransaction, addTransfer, deleteTransactions, deleteTransfers, restoreTransactions,
  undoCreatedTransaction, undoPartialDebtSettlement, updateTransaction, updateTransfer,
} from '@/db/repo/ledger';
import { addDebts, addLoan, findOrCreatePerson, removeLoan, settleDebt, unsettleDebt } from '@/db/repo/plan';
import { addDurable, durableOfTx, syncTxDurable } from '@/db/repo/durables';
import { evaluate } from '@/domain/calc-expr';
import { formatMoney, fromMinor, scaleMinor, toMinor } from '@/domain/money';
import { pad2 } from '@/domain/period';
import { countRuleHit, learnImplicitMapping, type CategorySuggestion } from '@/services/autocat';
import { recordFeedback } from '@/services/decisionLog';
import { commitManualEntry } from '@/services/quickentry';
import type { Settings } from '@/db/repo/settings';
import { snackUndo, useUI, type AddMode, type AddPrefill } from '@/stores/ui';
import { computeSplit, type SplitState } from './SplitSheet';

/** 頂部只有 4 格：借貸裡再分借出（應收）／借入（應付）；餘額調整不是日常記帳，從帳戶頁的「調整餘額」進來才會多出一格 */
export const MODES: { value: AddMode | 'loan'; label: string }[] = [
  { value: 'expense', label: '支出' },
  { value: 'income', label: '收入' },
  { value: 'transfer', label: '轉帳' },
  { value: 'loan', label: '借貸' },
];

export const isLoanMode = (m: AddMode): m is 'receivable' | 'payable' => m === 'receivable' || m === 'payable';

export type Picker = null | 'account' | 'toAccount' | 'currency' | 'tags' | 'project' | 'photo' | 'split' | 'durable' | 'date' | 'time';

export const nowTime = () => {
  const d = new Date();
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};

export interface AddEditOrigin {
  type: string;
  categoryId: string;
  accountId: string;
  amountMinor: number;
  currency: string;
  date: string;
  note: string;
  merchant?: string;
  decisionId?: string;
}

export interface SubmitAddEntryParams {
  v: Decimal;
  mode: AddMode;
  loan: boolean;
  loanViaAccount: boolean;
  loanSettle: boolean;
  selectedDebt?: Debt;
  personMap: Map<string, Person>;
  personName: string;
  account?: Account;
  toAccount?: Account;
  txCurrency: string;
  needRate: boolean;
  fxRate: string;
  toAmount: string | null;
  computedToAmount: string;
  fee: string;
  date: string;
  ts: number;
  note: string;
  tagIds: string[];
  projectId: string;
  attachmentIds: string[];
  categoryId: string;
  skipBudget: boolean;
  split: SplitState;
  catMap: Map<string, Category>;
  durableYears: number;
  durableLinked: boolean;
  editing: boolean;
  editTxId?: string;
  editTransferId?: string;
  linkedLock: string | null;
  editOrigin: AddEditOrigin | null;
  prefill?: AddPrefill;
  baseCurrency: Settings['baseCurrency'];
  autoCat: (CategorySuggestion & { prev: string }) | null;
  adjustBaseline: (acc: { id: string; balanceMinor: number }) => number;
}

export interface SubmitAddEntryResult {
  created: boolean;
  notify: () => void;
}

export async function submitAddEntry(p: SubmitAddEntryParams): Promise<SubmitAddEntryResult> {
  const {
    v, mode, loan, loanViaAccount, loanSettle, selectedDebt, personMap, personName,
    account, toAccount, txCurrency, needRate, fxRate, toAmount, computedToAmount, fee,
    date, ts, note, tagIds, projectId, attachmentIds, categoryId, skipBudget, split,
    catMap, durableYears, durableLinked, editing, editTxId, editTransferId, linkedLock,
    editOrigin, prefill, baseCurrency, autoCat, adjustBaseline,
  } = p;

  let notify = () => {};
  const pendingEdits: Array<{ field: 'category' | 'account' | 'amount' | 'date' | 'type'; beforeValue: string; afterValue: string }> = [];
  let pendingLearn: Parameters<typeof learnImplicitMapping>[0] | null = null;
  const sourceId = !editing && prefill?.inboxId ? `inbox-${prefill.inboxId}` : undefined;
  const manualSplit = mode === 'expense' && !editing && split.people.length ? computeSplit(toMinor(v, txCurrency), split, txCurrency) : null;
  if (manualSplit?.error) throw new Error(manualSplit.error);
  const shape = loan ? (loanViaAccount ? ['transactions', 'debts'] : ['debts']) : mode === 'transfer' ? ['transfers']
    : manualSplit && split.payer !== undefined ? ['debts']
      : ['transactions', ...(manualSplit?.shares.some((s) => s.minor > 0) ? [`split:${manualSplit.shares.filter((s) => s.minor > 0).length}`] : []), ...(mode === 'expense' && durableYears > 0 ? ['durable'] : [])];

  const created = await commitManualEntry(sourceId, async () => {
    if (loan && loanSettle && selectedDebt) {
      const amt = toMinor(v, txCurrency);
      const who = personMap.get(selectedDebt.personId)?.name ?? '';
      const paidAmt = Math.min(amt, selectedDebt.amountMinor);
      const targetId = await settleDebt(selectedDebt.id, loanViaAccount ? account!.id : undefined, {
        date, ts, note: note.trim() || undefined, amountMinor: paidAmt, currency: txCurrency,
      });
      if (editTxId) {
        await deleteTransactions([editTxId], { skipUndoFeedback: true });
        if (editOrigin?.decisionId) pendingEdits.push({ field: 'type', beforeValue: editOrigin.type, afterValue: mode });
      }
      const isPartial = paidAmt < selectedDebt.amountMinor;
      notify = () => snackUndo(
        `${selectedDebt.direction === 'they_owe_me' ? '已收回' : '已還給'} ${who} ${formatMoney(paidAmt, selectedDebt.currency)}${isPartial ? '（部分還款）' : ''}`,
        async () => {
          if (isPartial) {
            await undoPartialDebtSettlement(targetId, selectedDebt.id);
          } else {
            await unsettleDebt(targetId);
          }
          if (editTxId) await restoreTransactions([editTxId]);
        },
      );
    } else if (loan) {
      const amt = toMinor(v, txCurrency);
      const res = await addLoan({
        id: sourceId ? `${sourceId}-0` : undefined,
        direction: mode === 'receivable' ? 'they_owe_me' : 'i_owe_them', personName: personName.trim(),
        amountMinor: amt, currency: txCurrency, date, ts, note, accountId: loanViaAccount ? account!.id : undefined,
      });
      if (editTxId) {
        await deleteTransactions([editTxId], { skipUndoFeedback: true });
        if (editOrigin?.decisionId) pendingEdits.push({ field: 'type', beforeValue: editOrigin.type, afterValue: mode });
      }
      const who = personName.trim();
      notify = () => snackUndo(mode === 'receivable' ? `已記下 ${who} 欠你 ${formatMoney(amt, txCurrency)}` : `已記下你欠 ${who} ${formatMoney(amt, txCurrency)}`,
        async () => { await removeLoan(res.debtId); if (editTxId) await restoreTransactions([editTxId]); });
    } else if (mode === 'transfer') {
      if (!toAccount) throw new Error('請選擇轉入帳戶');
      if (toAccount.id === account!.id) throw new Error('轉出與轉入帳戶不能相同');
      const fromMinorAmt = toMinor(v, account!.currency);
      const toStr = needRate ? ((toAmount !== null ? toAmount : computedToAmount)) : v.toString();
      if (needRate && !toStr) throw new Error('請輸入匯率或轉入金額');
      const input = {
        id: prefill?.inboxId ? `inbox-${prefill.inboxId}-0` : undefined,
        fromAccountId: account!.id, toAccountId: toAccount.id, fromAmountMinor: fromMinorAmt,
        toAmountMinor: toMinor(toStr, toAccount.currency), fxRateDec: needRate ? fxRate : undefined,
        feeMinor: fee ? toMinor(evaluate(fee) ?? 0, account!.currency) : 0,
        date, ts, note, tagIds, projectId,
      };
      if (editTransferId) await updateTransfer(editTransferId, input);
      else {
        const tr = await addTransfer(input);
        if (editTxId) {
          await deleteTransactions([editTxId], { skipUndoFeedback: true });
          if (editOrigin?.decisionId) pendingEdits.push({ field: 'type', beforeValue: editOrigin.type, afterValue: 'transfer' });
        }
        notify = () => snackUndo('已新增轉帳', async () => { await deleteTransfers([tr.id]); if (editTxId) await restoreTransactions([editTxId]); });
      }
    } else {
      const acc = account!;
      const type = mode as 'expense' | 'income' | 'adjust';
      let amt = toMinor(v, txCurrency);
      let catId = categoryId;
      if (mode === 'adjust') {
        catId = 'sys-adjust';
        // 輸入的永遠是「調整後餘額」；差額 = 目標 − 基準（編輯時基準需扣回這筆原本的差額）
        amt = toMinor(v, acc.currency) - adjustBaseline(acc);
        if (amt === 0) throw new Error(editTxId ? '差額為 0，若不需要這筆調整請直接刪除' : '餘額沒有變化');
      } else if (!catId) throw new Error('請選擇分類');
      const input = {
        id: prefill?.inboxId ? `inbox-${prefill.inboxId}-0` : undefined,
        type, accountId: acc.id, categoryId: catId, amountMinor: amt,
        currency: mode === 'adjust' ? acc.currency : txCurrency,
        fxRateDec: needRate && mode !== 'adjust' ? fxRate || undefined : undefined,
        date, ts, note, tagIds, projectId, attachmentIds,
        ...(mode === 'expense' ? { excludeFromBudget: skipBudget } : {}),
        ...(editTxId ? {} : { merchant: prefill?.merchant, invoiceNo: prefill?.invoiceNo }),
      };
      const sp = mode === 'expense' && !editTxId && split.people.length ? computeSplit(amt, split, txCurrency) : null;
      if (sp?.error) throw new Error(sp.error);
      const editSplit = mode === 'expense' && editTxId && !linkedLock && split.people.length
        ? computeSplit(amt, split, txCurrency)
        : null;
      if (editSplit?.error) throw new Error(editSplit.error);
      if (editTxId) {
        const splitOpts = mode === 'expense' && !linkedLock
          ? {
              splitShares: editSplit
                ? editSplit.shares.map((s) => ({ personName: s.name, amountMinor: s.minor, debtId: s.debtId }))
                : [],
            }
          : undefined;
        const savedTx = await updateTransaction(editTxId, input, splitOpts);
        if (mode === 'expense') {
          const cat = catMap.get(catId);
          // 已連結但原本沒設期限、這次也沒選：只更新成本與購入日（-1），不要把物品刪掉
          await syncTxDurable(savedTx, durableYears > 0 ? durableYears : durableLinked ? -1 : 0, { name: note.trim() || cat?.name || '耐用品', icon: cat?.icon || '📦' });
        }
        if (editOrigin?.decisionId) {
          if (editOrigin.categoryId !== catId) pendingEdits.push({ field: 'category', beforeValue: editOrigin.categoryId, afterValue: catId });
          if (editOrigin.accountId !== acc.id) pendingEdits.push({ field: 'account', beforeValue: editOrigin.accountId, afterValue: acc.id });
          if (editOrigin.amountMinor !== amt) pendingEdits.push({ field: 'amount', beforeValue: String(editOrigin.amountMinor), afterValue: String(amt) });
          if (editOrigin.date !== date) pendingEdits.push({ field: 'date', beforeValue: editOrigin.date, afterValue: date });
          if (editOrigin.type !== type) pendingEdits.push({ field: 'type', beforeValue: editOrigin.type, afterValue: type });
        }
        const learnKey = (editOrigin?.merchant || editOrigin?.note || note.trim()).trim();
        if (editOrigin && learnKey && (mode === 'expense' || mode === 'income')
          && (editOrigin.categoryId !== catId || editOrigin.accountId !== acc.id || editOrigin.note.trim() !== note.trim())) {
          pendingLearn = {
            rawKeyword: learnKey,
            note: note.trim(),
            categoryId: catId,
            kind: mode,
            accountId: acc.id,
          };
        }
      } else if (sp && split.payer !== undefined) {
        // 別人先付：不動我的帳戶，只記一筆「我欠先付的人」我的份額；還款時才記為支出（分類沿用這筆的分類）
        if (sp.myShare <= 0) throw new Error('你的份額是 0，不用記這筆');
        const payer = await findOrCreatePerson(split.payer);
        const debtIds = await addDebts([{
          id: input.id, personId: payer.id, direction: 'i_owe_them', amountMinor: sp.myShare, currency: txCurrency, categoryId: catId,
          groupId: input.id ?? crypto.randomUUID(), date, note: note || catMap.get(catId)?.name || '分帳',
        }]);
        notify = () => snackUndo(`已記下欠 ${payer.name} ${formatMoney(sp.myShare, txCurrency)}（還款時記為支出）`, async () => { await db.debts.bulkDelete(debtIds); });
      } else {
        const tx = await addTransaction(sp ? { ...input, split: { myShareMinor: sp.myShare, debtIds: [] } } : input);
        if (sp) {
          // 其他人各產生一筆「對方欠我」
          const rows = [];
          for (const [i, sh] of sp.shares.filter((x) => x.minor > 0).entries()) {
            const person = await findOrCreatePerson(sh.name);
            rows.push({ id: `${tx.id}-debt-${i}`, personId: person.id, direction: 'they_owe_me' as const, amountMinor: sh.minor, currency: txCurrency, transactionId: tx.id, groupId: tx.id, date, note: note || catMap.get(catId)?.name || '分帳' });
          }
          const debtIds = await addDebts(rows);
          await db.transactions.update(tx.id, { split: { myShareMinor: sp.myShare, debtIds } });
        }
        // 標記為耐用品：用這筆支出的購入日與金額（分帳只算我的份額）建立一筆耐用品，開始算每日持有成本
        let durableId = '';
        if (mode === 'expense' && durableYears > 0) {
          const cat = catMap.get(catId);
          const d = await addDurable({
            id: `durable-${tx.id}`, name: note.trim() || cat?.name || '耐用品', icon: cat?.icon || '📦', purchaseDate: date, currency: baseCurrency, lifeYears: durableYears, txId: tx.id,
            costMinor: sp ? scaleMinor(tx.baseAmountMinor, sp.myShare, Math.max(1, tx.amountMinor)) : tx.baseAmountMinor,
          });
          durableId = d.id;
        }
        notify = () => snackUndo(mode === 'adjust' ? '已調整餘額' : `已記下 ${formatMoney(tx.amountMinor, tx.currency)}${sp ? `（我的份額 ${formatMoney(sp.myShare, tx.currency)}）` : ''}${durableId ? '，已加入耐用品追蹤' : ''}`,
          () => undoCreatedTransaction(tx.id, { durableId }));
      }
      if (!editing && autoCat?.ruleId && autoCat.categoryId === catId) await countRuleHit(autoCat.ruleId);
    }
  }, shape);

  if (created) {
    const origDecisionId = editOrigin?.decisionId;
    if (editTxId && origDecisionId && pendingEdits.length > 0) {
      for (const ed of pendingEdits) {
        await recordFeedback({ decisionId: origDecisionId, txId: editTxId, signalType: 'edit_field', field: ed.field, beforeValue: ed.beforeValue, afterValue: ed.afterValue }).catch(() => undefined);
      }
    }
    if (pendingLearn) {
      await learnImplicitMapping(pendingLearn).catch(() => undefined);
    }
  } else {
    useUI.getState().showSnack({ text: '這則通知已入帳，本次未重複新增' });
  }

  return { created, notify };
}

export interface LoadedEditData {
  kind: 'tx' | 'transfer';
  origin?: AddEditOrigin;
  linkedLock?: string | null;
  editMeta?: { source: string; createdAt: number; updatedAt: number };
  mode: AddMode;
  expr: string;
  editAdjust?: { accountId: string; deltaMinor: number };
  catUpdate?: { kind: 'expense' | 'income'; categoryId: string; mainOpen: string };
  accountId: string;
  toAccountId?: string;
  toAmount?: string;
  fee?: string;
  currency?: string;
  fxRate: string;
  date: string;
  time: string;
  note: string;
  tagIds: string[];
  projectId: string;
  skipBudget?: boolean;
  durableLinked?: boolean;
  durableYears?: number;
  durableCustom?: number;
  attachmentIds?: string[];
  split?: SplitState;
}

export async function loadAddEditData(editTxId?: string, editTransferId?: string): Promise<LoadedEditData | null> {
  if (editTxId) {
    const t = await db.transactions.get(editTxId);
    if (!t) return null;
    const origin: AddEditOrigin = {
      type: t.type, categoryId: t.categoryId, accountId: t.accountId, amountMinor: t.amountMinor,
      currency: t.currency, date: t.date, note: t.note, merchant: t.merchant, decisionId: t.decisionId,
    };
    const linkedLock = t.stockTradeId ? '股票交易連動' : t.dividendId ? '股利連動' : t.transferId ? '轉帳手續費連動' : null;
    const editMeta = {
      source: linkedLock ?? (t.recurringRuleId ? '週期自動入帳' : t.installmentId ? '分期帳目' : t.invoiceNo ? `電子發票（${t.invoiceNo}）` : t.merchant ? `商家／通知（${t.merchant}）` : '手動記帳'),
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
    };
    let expr = fromMinor(t.amountMinor, t.currency).toString();
    let editAdjust: { accountId: string; deltaMinor: number } | undefined;
    if (t.type === 'adjust') {
      const acc = await db.accounts.get(t.accountId);
      editAdjust = { accountId: t.accountId, deltaMinor: t.accountAmountMinor };
      if (acc) expr = fromMinor(acc.balanceMinor, acc.currency).toString();
    }
    let catUpdate: LoadedEditData['catUpdate'];
    if (t.type === 'income' || t.type === 'expense') {
      const c = await db.categories.get(t.categoryId);
      catUpdate = { kind: t.type, categoryId: t.categoryId, mainOpen: c?.parentId || t.categoryId };
    }
    const d = new Date(t.ts);
    const dur = await durableOfTx(editTxId);
    let split: SplitState = { mode: 'equal', people: [] };
    if (t.type === 'expense' && t.split) {
      const byIds = t.split.debtIds.length ? (await db.debts.bulkGet(t.split.debtIds)).filter((x): x is Debt => !!x && !x.deletedAt) : [];
      const byTx = await db.debts.where('transactionId').equals(t.id).filter((x) => !x.deletedAt).toArray();
      const dMap = new Map<string, Debt>();
      for (const x of [...byIds, ...byTx]) dMap.set(x.id, x);
      const linkedDebts = [...dMap.values()];
      const pRows = await db.people.bulkGet(linkedDebts.map((x) => x.personId));
      const pNameById = new Map(pRows.filter(Boolean).map((p) => [p!.id, p!.name]));
      split = {
        mode: 'custom',
        people: linkedDebts.map((x) => ({
          name: pNameById.get(x.personId) ?? '對象',
          amount: fromMinor(x.amountMinor, x.currency).toString(),
          debtId: x.id,
          locked: x.settled === 1,
        })),
      };
    }
    return {
      kind: 'tx',
      origin,
      linkedLock,
      editMeta,
      mode: t.type === 'transfer_fee' ? 'expense' : t.type,
      expr,
      editAdjust,
      catUpdate,
      accountId: t.accountId,
      currency: t.currency,
      fxRate: t.fxRateDec ?? '',
      date: t.date,
      time: `${pad2(d.getHours())}:${pad2(d.getMinutes())}`,
      note: t.note,
      tagIds: t.tagIds,
      projectId: t.projectId ?? '',
      skipBudget: !!t.excludeFromBudget,
      durableLinked: !!dur && !dur.lifeYears,
      durableYears: dur?.lifeYears || undefined,
      durableCustom: dur?.lifeYears ? ([1, 2, 3, 5, 7, 10].includes(dur.lifeYears) ? 0 : dur.lifeYears) : undefined,
      attachmentIds: t.attachmentIds,
      split,
    };
  }
  if (editTransferId) {
    const tr = await db.transfers.get(editTransferId);
    if (!tr) return null;
    const from = await db.accounts.get(tr.fromAccountId);
    const to = await db.accounts.get(tr.toAccountId);
    const d = new Date(tr.ts);
    return {
      kind: 'transfer',
      mode: 'transfer',
      accountId: tr.fromAccountId,
      toAccountId: tr.toAccountId,
      expr: fromMinor(tr.fromAmountMinor, from?.currency ?? 'TWD').toString(),
      toAmount: fromMinor(tr.toAmountMinor, to?.currency ?? 'TWD').toString(),
      fxRate: tr.fxRateDec ?? '',
      fee: tr.feeMinor ? fromMinor(tr.feeMinor, from?.currency ?? 'TWD').toString() : '',
      date: tr.date,
      time: `${pad2(d.getHours())}:${pad2(d.getMinutes())}`,
      note: tr.note,
      tagIds: tr.tagIds,
      projectId: tr.projectId ?? '',
    };
  }
  return null;
}
