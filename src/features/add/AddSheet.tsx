/**
 * 記帳畫布（全螢幕 100dvh）：支出／收入／轉帳／應收／應付／餘額調整。
 * - 從底部靈動島「＋」位置平滑展開淡入全螢幕，關閉時平滑收合回去
 * - 自訂計算機鍵盤（四則運算，decimal 精確計算）
 * - 兩層分類、帳戶、日期時間、備註（語音輸入）、標籤、專案、收據照片、外幣與匯率
 * - 再記一筆（連續模式）、常用範本、複製上一筆
 * - 新增與編輯共用；儲存後提供「復原」
 * - 自動分類：輸入備註時依「自動分類規則」與過去的記帳（商家記憶）帶入分類；手動選過分類就不再自動改
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '@/db/schema';
import type { Attachment, Debt } from '@/db/types';
import {
  addTransaction, addTransfer, deleteTransactions, deleteTransfers, lastTransaction, restoreTransactions, restoreTransfers,
  undoCreatedTransaction, undoPartialDebtSettlement, updateTransaction, updateTransfer,
} from '@/db/repo/ledger';
import { buildTree } from '@/db/repo/categories';
import { evaluate, hasOperator, pressKey } from '@/domain/calc-expr';
import { addThousands, convertMinor, currencyInfo, formatMoney, fromMinor, scaleMinor, toMinor } from '@/domain/money';
import { pad2, todayKey } from '@/domain/period';
import { getRate } from '@/services/fx';
import { discardAttachments, saveImageAttachment } from '@/services/attachments';
import { useAccounts, useCategories, useProjects, useTags } from '@/app/hooks';
import { lockBodyScroll } from '@/app/viewport';
import { useSettings } from '@/stores/settings';
import { askConfirm, snackUndo, useUI, type AddMode } from '@/stores/ui';
import { deleteWarning, withTransferBase } from '../ledger/deleteGuard';
import { Sheet } from '@/ui/Sheet';
import { activateModalFocus } from '@/ui/focusTrap';
import { EmptyState, Segmented, Switch } from '@/ui/controls';
import { CatIcon, Icon } from '@/ui/Icon';
import { Keypad } from './Keypad';
import { AccountPicker, CurrencyPicker, DatePickerSheet, DurablePicker, ProjectPicker, TagPicker, TimePickerSheet } from './pickers';
import { computeSplit, SplitSheet, type SplitState } from './SplitSheet';
import { lifeLabel } from '@/domain/durable';
import { LifeSpanSheet } from '../plan/LifeSpanSheet';
import { addDebts, addLoan, decideWish, findOrCreatePerson, removeLoan, settleDebt, unsettleDebt } from '@/db/repo/plan';
import { addDurable, durableOfTx, syncTxDurable } from '@/db/repo/durables';
import { countRuleHit, learnImplicitMapping, recentNoteSuggestions, suggestAccount, suggestCategory, type CategorySuggestion } from '@/services/autocat';
import { recordFeedback } from '@/services/decisionLog';
import { findPinned, listPinned, pinTransaction, touchPinned, unpin } from '@/db/repo/pinned';
import { haptic } from '@/services/haptics';
import type { NoteSuggestion } from '@/domain/notesuggest';
import { commitManualEntry, type ResolvedDraft } from '@/services/quickentry';
import { QuickEntry } from './QuickEntry';

/** 頂部只有 4 格：借貸裡再分借出（應收）／借入（應付）；餘額調整不是日常記帳，從帳戶頁的「調整餘額」進來才會多出一格 */
const MODES: { value: AddMode | 'loan'; label: string }[] = [
  { value: 'expense', label: '支出' },
  { value: 'income', label: '收入' },
  { value: 'transfer', label: '轉帳' },
  { value: 'loan', label: '借貸' },
];

const isLoanMode = (m: AddMode): m is 'receivable' | 'payable' => m === 'receivable' || m === 'payable';
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

type Picker = null | 'account' | 'toAccount' | 'currency' | 'tags' | 'project' | 'photo' | 'split' | 'durable' | 'date' | 'time';

const nowTime = () => { const d = new Date(); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };

export function AddSheet() {
  const add = useUI((s) => s.add);
  const close = useUI((s) => s.closeAdd);
  return (
    <AddSheetInner key={add.seq} open={add.open} onClose={close}
      prefill={add.prefill} editTxId={add.editTxId} editTransferId={add.editTransferId} />
  );
}

function AddSheetInner({ open, onClose, prefill, editTxId, editTransferId }: {
  open: boolean; onClose: () => void; prefill?: import('@/stores/ui').AddPrefill; editTxId?: string; editTransferId?: string;
}) {
  const settings = useSettings();
  const selectedDate = useUI((s) => s.selectedDate);
  const { list: accounts, map: accMap } = useAccounts();
  const { all: allCats, map: catMap } = useCategories();
  const { list: tags, map: tagMap } = useTags();
  const { list: projects, map: projMap } = useProjects();
  const peopleRaw = useLiveQuery(() => db.people.toArray(), []);
  const people = useMemo(() => peopleRaw ?? [], [peopleRaw]);

  const editing = !!(editTxId || editTransferId);
  const [loaded, setLoaded] = useState(!editing);
  const [editMeta, setEditMeta] = useState<{ source: string; createdAt: number; updatedAt: number } | null>(null);
  const [linkedLock, setLinkedLock] = useState<string | null>(null);
  const [mode, setMode] = useState<AddMode>(prefill?.mode ?? 'expense');
  const [expr, setExpr] = useState(prefill?.amount ?? '');
  const [catByKind, setCatByKind] = useState<{ expense: string; income: string }>({ expense: '', income: '' });
  const [mainOpen, setMainOpen] = useState<string>('');
  const [accountId, setAccountId] = useState(prefill?.accountId ?? '');
  const [toAccountId, setToAccountId] = useState(prefill?.toAccountId ?? '');
  const [currency, setCurrency] = useState(prefill?.currency ?? '');
  const [fxRate, setFxRate] = useState('');
  const [toAmount, setToAmount] = useState<string | null>(null);
  const [fee, setFee] = useState('');
  const [date, setDate] = useState(prefill?.date ?? (selectedDate || todayKey()));
  const [time, setTime] = useState(prefill?.time ?? nowTime());
  const [note, setNote] = useState(prefill?.note ?? '');
  const [tagIds, setTagIds] = useState<string[]>(prefill?.tagIds ?? []);
  const [projectId, setProjectId] = useState(prefill?.projectId ?? (!editing && settings.travelModeProjectId ? settings.travelModeProjectId : ''));
  /** 標記為耐用品（預計用幾年）；0＝不追蹤 */
  const [durableYears, setDurableYears] = useState(0);
  /** 不計入預算（仍計入收支統計）：預算進度與「今日還可花」都不算這一筆 */
  const [skipBudget, setSkipBudget] = useState(prefill?.skipBudget ?? (!editing && !!settings.travelModeProjectId));
  /** 耐用品「自訂期限」彈窗與目前的自訂值（年；0＝沒有自訂） */
  const [lifeOpen, setLifeOpen] = useState(false);
  const [durableCustom, setDurableCustom] = useState(0);
  /** 編輯時：這筆帳目已有關聯的耐用品，但那件物品沒設預計使用期限 */
  const [durableLinked, setDurableLinked] = useState(false);
  const [atts, setAtts] = useState<{ id: string; url: string; fresh: boolean }[]>([]);
  const [split, setSplit] = useState<SplitState>({ mode: 'equal', people: [] });
  /** 應收／應付：對象、是否同時動到帳戶（借出／借入）、以及從記一筆直接還款／收款 */
  const [personName, setPersonName] = useState('');
  const [loanViaAccount, setLoanViaAccount] = useState(true);
  const [loanSettle, setLoanSettle] = useState(false);
  const [settleDebtId, setSettleDebtId] = useState('');
  const openDebtsLive = useLiveQuery(() => db.debts.filter((d) => !d.deletedAt && !d.settled).toArray(), []);
  const sortedOpenDebts = useMemo(() => [...(openDebtsLive ?? [])].sort((a, b) => (a.date < b.date ? 1 : -1)), [openDebtsLive]);
  const personMap = useMemo(() => new Map(people.map((p) => [p.id, p])), [people]);
  const selectedDebt = useMemo(() => sortedOpenDebts.find((d) => d.id === settleDebtId), [sortedOpenDebts, settleDebtId]);
  /** 編輯「餘額調整」時記住原本的帳戶與差額，用來還原調整前的基準餘額 */
  const [editAdjust, setEditAdjust] = useState<{ accountId: string; deltaMinor: number } | null>(null);
  const [picker, setPicker] = useState<Picker>(null);
  const [viewer, setViewer] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [quickOpen, setQuickOpen] = useState(false);
  const [catPicking, setCatPicking] = useState(!editing && !prefill?.categoryId);
  const [mounted, setMounted] = useState(open);
  const [phase, setPhase] = useState<'entering' | 'open' | 'closing'>(open ? 'entering' : 'closing');
  const [origin, setOrigin] = useState<{ x: string; y: string } | null>(null);
  const screenRef = useRef<HTMLDivElement>(null);
  const requestCloseRef = useRef<() => void>(() => {});
  /** 使用者是否已手動選過分類（是的話不再自動分類） */
  const catTouched = useRef(!!prefill?.categoryId);
  const accTouched = useRef(!!prefill?.accountId);
  const catPickedByKind = useRef<{ expense: boolean; income: boolean }>({
    expense: !!(editing || prefill?.categoryId),
    income: !!(editing || prefill?.categoryId),
  });
  const [autoCat, setAutoCat] = useState<(CategorySuggestion & { prev: string }) | null>(null);
  const saved = useRef(false);
  const editOriginRef = useRef<{
    type: string; categoryId: string; accountId: string; amountMinor: number;
    currency: string; date: string; note: string; merchant?: string; decisionId?: string;
  } | null>(null);
  const subRowRef = useRef<HTMLDivElement>(null);

  useIsomorphicLayoutEffect(() => {
    if (!open) return;
    const fab = document.querySelector<HTMLElement>('.dynamic-fab');
    if (fab) {
      const r = fab.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        setOrigin({ x: `${Math.round(r.left + r.width / 2)}px`, y: `${Math.round(r.top + r.height / 2)}px` });
        return;
      }
    }
    setOrigin(null);
  }, [open]);

  useEffect(() => {
    if (open) {
      setMounted(true);
      setPhase('entering');
      let raf2 = 0;
      const raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => setPhase('open'));
      });
      return () => { cancelAnimationFrame(raf1); cancelAnimationFrame(raf2); };
    } else if (mounted) {
      setPhase('closing');
      const t = window.setTimeout(() => setMounted(false), 185);
      return () => window.clearTimeout(t);
    }
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!mounted || !open) return;
    const unlockScroll = lockBodyScroll();
    let releaseFocus = () => {};
    // 等開啟滑入動畫結束後再將 #root 設為 inert，避免首幀重算整個背景 DOM 造成卡頓
    const focusTrapTimer = window.setTimeout(() => {
      releaseFocus = activateModalFocus(screenRef.current);
    }, 230);
    const prevFocus = document.activeElement as HTMLElement | null;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('.sheet, .dlg-wrap')) {
        e.preventDefault();
        requestCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    const t = window.setTimeout(() => screenRef.current?.focus({ preventScroll: true }), 260);
    return () => {
      window.clearTimeout(focusTrapTimer);
      unlockScroll();
      releaseFocus();
      window.removeEventListener('keydown', onKeyDown);
      window.clearTimeout(t);
      if (prevFocus?.isConnected) prevFocus.focus({ preventScroll: true });
    };
  }, [mounted, open]);

  const kind = mode === 'income' ? 'income' : 'expense';
  const tree = useMemo(() => buildTree(allCats, kind), [allCats, kind]);
  const categoryId = catByKind[kind];
  const account = accMap.get(accountId);
  const toAccount = accMap.get(toAccountId);
  const loan = isLoanMode(mode);
  // 借出／借入直接以帳戶幣別記錄；結清欠款強制使用債務幣別，避免跨幣別最小單位錯比
  const txCurrency = loan && loanSettle && selectedDebt
    ? selectedDebt.currency
    : loan && loanViaAccount && account
      ? account.currency
      : currency || account?.currency || settings.baseCurrency;
  const exp = currencyInfo(txCurrency).exp;

  // ── 初始值：預設帳戶、深層連結分類、編輯載入 ──
  useEffect(() => {
    if (!accounts.length || accountId) return;
    const last = settings.lastAccountId && accMap.get(settings.lastAccountId) && !accMap.get(settings.lastAccountId)!.archived ? settings.lastAccountId : '';
    setAccountId(last || accounts[0].id);
  }, [accounts]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (editing || prefill?.currency || currency) return;
    const curProj = projectId ? projMap.get(projectId) : (settings.travelModeProjectId ? projMap.get(settings.travelModeProjectId) : undefined);
    if (curProj?.currency && curProj.currency !== settings.baseCurrency) {
      setCurrency(curProj.currency);
    }
  }, [editing, prefill?.currency, projectId, settings.travelModeProjectId, projMap, currency, settings.baseCurrency]);

  useEffect(() => {
    if (!allCats.length || editing) return;
    const resolve = (raw?: string): string => {
      if (!raw) return '';
      if (catMap.has(raw)) return raw;
      for (const p of ['exp-', 'inc-']) if (catMap.has(p + raw)) return p + raw;
      // 同名時（例如每個主分類都有「其他」）優先對應主分類
      return (allCats.find((c) => c.name === raw && !c.parentId) ?? allCats.find((c) => c.name === raw))?.id ?? '';
    };
    const fromPrefill = resolve(prefill?.categoryId);
    const firstOf = (k: 'expense' | 'income') => buildTree(allCats, k)[0]?.main.id ?? '';
    const pk = fromPrefill ? catMap.get(fromPrefill)!.kind : null;
    setCatByKind({
      expense: pk === 'expense' ? fromPrefill : firstOf('expense'),
      income: pk === 'income' ? fromPrefill : firstOf('income'),
    });
    if (pk && !prefill?.mode) setMode(pk);
    setMainOpen(fromPrefill ? catMap.get(fromPrefill)!.parentId || fromPrefill : firstOf(pk ?? (prefill?.mode === 'income' ? 'income' : 'expense')));
  }, [allCats.length]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!editing || !open) return;
    (async () => {
      if (editTxId) {
        const t = await db.transactions.get(editTxId);
        if (!t) { onClose(); return; }
        editOriginRef.current = {
          type: t.type,
          categoryId: t.categoryId,
          accountId: t.accountId,
          amountMinor: t.amountMinor,
          currency: t.currency,
          date: t.date,
          note: t.note,
          merchant: t.merchant,
          decisionId: t.decisionId,
        };
        const linkedReason = t.stockTradeId
          ? '股票交易連動'
          : t.dividendId
            ? '股利連動'
            : t.transferId
              ? '轉帳手續費連動'
              : null;
        setLinkedLock(linkedReason);
        setEditMeta({
          source: linkedReason ?? (t.recurringRuleId ? '週期自動入帳' : t.installmentId ? '分期帳目' : t.invoiceNo ? `電子發票（${t.invoiceNo}）` : t.merchant ? `商家／通知（${t.merchant}）` : '手動記帳'),
          createdAt: t.createdAt,
          updatedAt: t.updatedAt,
        });
        setMode(t.type === 'transfer_fee' ? 'expense' : t.type);
        setExpr(fromMinor(t.amountMinor, t.currency).toString());
        if (t.type === 'adjust') {
          // 顯示「調整後餘額」：基準餘額（目前餘額 − 這筆差額）＋ 這筆差額 ＝ 目前餘額
          const acc = await db.accounts.get(t.accountId);
          setEditAdjust({ accountId: t.accountId, deltaMinor: t.accountAmountMinor });
          if (acc) setExpr(fromMinor(acc.balanceMinor, acc.currency).toString());
        }
        if (t.type === 'income' || t.type === 'expense') {
          setCatByKind((c) => ({ ...c, [t.type]: t.categoryId }));
          const c = await db.categories.get(t.categoryId);
          setMainOpen(c?.parentId || t.categoryId);
        }
        setAccountId(t.accountId);
        setCurrency(t.currency);
        setFxRate(t.fxRateDec ?? '');
        setDate(t.date);
        const d = new Date(t.ts);
        setTime(`${pad2(d.getHours())}:${pad2(d.getMinutes())}`);
        setNote(t.note);
        setTagIds(t.tagIds);
        setProjectId(t.projectId ?? '');
        setSkipBudget(!!t.excludeFromBudget);
        // 這筆若已標記為耐用品：帶出目前的期限，改金額或日期時耐用品的成本與購入日會一起更新
        const dur = await durableOfTx(editTxId);
        setDurableLinked(!!dur && !dur.lifeYears);
        if (dur?.lifeYears) { setDurableYears(dur.lifeYears); setDurableCustom([1, 2, 3, 5, 7, 10].includes(dur.lifeYears) ? 0 : dur.lifeYears); }
        const rows = await db.attachments.bulkGet(t.attachmentIds);
        setAtts(rows.filter(Boolean).map((r) => ({ id: r!.id, url: URL.createObjectURL(r!.thumb), fresh: false })));
        if (t.type === 'expense' && t.split) {
          const byIds = t.split.debtIds.length
            ? (await db.debts.bulkGet(t.split.debtIds)).filter((d): d is Debt => !!d && !d.deletedAt)
            : [];
          const byTx = await db.debts.where('transactionId').equals(t.id).filter((d) => !d.deletedAt).toArray();
          const dMap = new Map<string, Debt>();
          for (const d of [...byIds, ...byTx]) dMap.set(d.id, d);
          const linkedDebts = [...dMap.values()];
          const pRows = await db.people.bulkGet(linkedDebts.map((d) => d.personId));
          const pNameById = new Map(pRows.filter(Boolean).map((p) => [p!.id, p!.name]));
          setSplit({
            mode: 'custom',
            people: linkedDebts.map((d) => ({
              name: pNameById.get(d.personId) ?? '對象',
              amount: fromMinor(d.amountMinor, d.currency).toString(),
              debtId: d.id,
              locked: d.settled === 1,
            })),
          });
        } else {
          setSplit({ mode: 'equal', people: [] });
        }
      } else if (editTransferId) {
        const tr = await db.transfers.get(editTransferId);
        if (!tr) { onClose(); return; }
        const from = await db.accounts.get(tr.fromAccountId);
        const to = await db.accounts.get(tr.toAccountId);
        setMode('transfer');
        setAccountId(tr.fromAccountId);
        setToAccountId(tr.toAccountId);
        setExpr(fromMinor(tr.fromAmountMinor, from?.currency ?? 'TWD').toString());
        setToAmount(fromMinor(tr.toAmountMinor, to?.currency ?? 'TWD').toString());
        setFxRate(tr.fxRateDec ?? '');
        setFee(tr.feeMinor ? fromMinor(tr.feeMinor, from?.currency ?? 'TWD').toString() : '');
        setDate(tr.date);
        const d = new Date(tr.ts);
        setTime(`${pad2(d.getHours())}:${pad2(d.getMinutes())}`);
        setNote(tr.note);
        setTagIds(tr.tagIds);
        setProjectId(tr.projectId ?? '');
      }
      setLoaded(true);
    })();
  }, [editing, open]); // eslint-disable-line react-hooks/exhaustive-deps

  // 外幣：自動帶入匯率（帳目幣別 → 帳戶幣別；或轉帳 轉出帳戶 → 轉入帳戶）
  const rateFrom = mode === 'transfer' ? account?.currency : txCurrency;
  const rateTo = mode === 'transfer' ? toAccount?.currency : account?.currency;
  const needRate = !loan && !!rateFrom && !!rateTo && rateFrom !== rateTo;
  useEffect(() => {
    if (!needRate || !loaded) return;
    if (editing && fxRate) return;
    let alive = true;
    getRate(rateFrom!, rateTo!).then((r) => { if (alive && r) setFxRate(r.toSignificantDigits(8).toString()); });
    return () => { alive = false; };
  }, [rateFrom, rateTo, needRate, loaded]); // eslint-disable-line react-hooks/exhaustive-deps

  const value = evaluate(expr);
  const amountMinor = value ? toMinor(value, mode === 'transfer' ? account?.currency ?? txCurrency : txCurrency) : 0;
  const computedToAmount = useMemo(() => {
    if (mode !== 'transfer' || !needRate || !fxRate || !value) return '';
    try { return fromMinor(convertMinor(amountMinor, account!.currency, toAccount!.currency, fxRate), toAccount!.currency).toString(); }
    catch { return ''; }
  }, [mode, needRate, fxRate, amountMinor]); // eslint-disable-line react-hooks/exhaustive-deps

  const onKey = useCallback((k: string) => setExpr((e) => pressKey(e, k, exp)), [exp]);

  const reset = () => {
    setExpr(''); setNote(''); setAtts([]); setFee(''); setToAmount(null); setPersonName(''); setSettleDebtId(''); setDurableYears(0); setDurableCustom(0); setDurableLinked(false); setSkipBudget(false);
    setTime(nowTime());
  };

  const dirty = !saved.current && (expr !== '' || note !== '' || atts.some((a) => a.fresh));
  const confirmClose = () => !dirty || askConfirm({
    title: editing ? '放棄修改？' : '放棄這筆記帳？',
    message: editing ? '已修改的內容尚未儲存，確定要放棄變更？' : '已輸入的內容還沒儲存，離開後就不會保留。',
    confirmText: '放棄',
    cancelText: '繼續編輯',
    danger: true,
  });
  const handleClose = () => {
    if (!saved.current) void discardAttachments(atts.filter((a) => a.fresh).map((a) => a.id));
    onClose();
  };
  const requestClose = () => {
    void Promise.resolve(confirmClose()).then((ok) => { if (ok) handleClose(); });
  };
  requestCloseRef.current = requestClose;
  const handleDelete = async () => {
    const kind = editTxId ? 'tx' : 'transfer';
    const id = (editTxId ?? editTransferId)!;
    const row = kind === 'tx' ? await db.transactions.get(id) : await db.transfers.get(id);
    const warn = row
      ? deleteWarning(await withTransferBase(kind === 'tx' ? { tx: row as import('@/db/types').Transaction } : { tr: row as import('@/db/types').Transfer }))
      : null;
    const message = warn ? `${warn}\n刪除後可以在提示上按「復原」。` : '刪除後可以在提示上按「復原」。';
    if (!(await askConfirm({ title: '確定要刪除這筆帳目嗎？', message, confirmText: '刪除', danger: true }))) return;
    try {
      if (editTxId) { await deleteTransactions([editTxId]); snackUndo('已刪除', () => restoreTransactions([editTxId])); }
      if (editTransferId) { await deleteTransfers([editTransferId]); snackUndo('已刪除轉帳', () => restoreTransfers([editTransferId])); }
      saved.current = true;
      window.dispatchEvent(new CustomEvent('aster:home-scroll-top'));
      onClose();
    } catch (e) { useUI.getState().showSnack({ text: (e as Error).message }); }
  };

  /** 餘額調整的基準餘額：編輯同一帳戶時扣回原本的差額 */
  const adjustBaseline = (acc: { id: string; balanceMinor: number }) =>
    acc.balanceMinor - (editAdjust && editAdjust.accountId === acc.id ? editAdjust.deltaMinor : 0);

  // ── 儲存 ──
  const submit = useCallback(async () => {
    if (busy) return;
    if (hasOperator(expr)) { // 先算出結果
      const v = evaluate(expr);
      if (!v) { useUI.getState().showSnack({ text: '運算式有誤' }); return; }
      setExpr(v.toDecimalPlaces(exp).toString());
      return;
    }
    // 空白不可視為 0：餘額調整按「完成」若沒有輸入，會把餘額誤設為 0
    if (!expr.trim() || expr === '-') { useUI.getState().showSnack({ text: mode === 'adjust' ? '請輸入調整後餘額' : '請輸入金額' }); return; }
    const v = evaluate(expr);
    if (!v) { useUI.getState().showSnack({ text: '請輸入金額' }); return; }
    if (!account && !(loan && !loanViaAccount)) { useUI.getState().showSnack({ text: '請先新增帳戶' }); return; }
    if (loan && loanSettle && !selectedDebt) { useUI.getState().showSnack({ text: '請先選取要還款或收款的欠款項目' }); return; }
    if (loan && !loanSettle && !personName.trim()) { useUI.getState().showSnack({ text: mode === 'receivable' ? '請輸入欠款人（誰欠你）' : '請輸入債權人（你欠誰）' }); return; }
    if (mode !== 'adjust' && v.lte(0)) { useUI.getState().showSnack({ text: '金額需大於 0' }); return; }
    const ts = new Date(`${date}T${time || '12:00'}:00`).getTime();
    setBusy(true);
    try {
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
          const orig = editOriginRef.current;
          if (orig?.decisionId) pendingEdits.push({ field: 'type', beforeValue: orig.type, afterValue: mode });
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
          const orig = editOriginRef.current;
          if (orig?.decisionId) pendingEdits.push({ field: 'type', beforeValue: orig.type, afterValue: mode });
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
            const orig = editOriginRef.current;
            if (orig?.decisionId) pendingEdits.push({ field: 'type', beforeValue: orig.type, afterValue: 'transfer' });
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
          date, ts, note, tagIds, projectId, attachmentIds: atts.map((a) => a.id),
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
          const saved = await updateTransaction(editTxId, input, splitOpts);
          if (mode === 'expense') {
            const cat = catMap.get(catId);
            // 已連結但原本沒設期限、這次也沒選：只更新成本與購入日（-1），不要把物品刪掉
            await syncTxDurable(saved, durableYears > 0 ? durableYears : durableLinked ? -1 : 0, { name: note.trim() || cat?.name || '耐用品', icon: cat?.icon || '📦' });
          }
          const orig = editOriginRef.current;
          if (orig?.decisionId) {
            if (orig.categoryId !== catId) pendingEdits.push({ field: 'category', beforeValue: orig.categoryId, afterValue: catId });
            if (orig.accountId !== acc.id) pendingEdits.push({ field: 'account', beforeValue: orig.accountId, afterValue: acc.id });
            if (orig.amountMinor !== amt) pendingEdits.push({ field: 'amount', beforeValue: String(orig.amountMinor), afterValue: String(amt) });
            if (orig.date !== date) pendingEdits.push({ field: 'date', beforeValue: orig.date, afterValue: date });
            if (orig.type !== type) pendingEdits.push({ field: 'type', beforeValue: orig.type, afterValue: type });
          }
          const learnKey = (orig?.merchant || orig?.note || note.trim()).trim();
          if (orig && learnKey && (mode === 'expense' || mode === 'income')
            && (orig.categoryId !== catId || orig.accountId !== acc.id || orig.note.trim() !== note.trim())) {
            pendingLearn = {
              rawKeyword: learnKey,
              note: note.trim(),
              categoryId: catId,
              kind: mode,
              accountId: acc.id,
            };
          }
        }
        else if (sp && split.payer !== undefined) {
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
              id: `durable-${tx.id}`, name: note.trim() || cat?.name || '耐用品', icon: cat?.icon || '📦', purchaseDate: date, currency: settings.baseCurrency, lifeYears: durableYears, txId: tx.id,
              costMinor: sp ? scaleMinor(tx.baseAmountMinor, sp.myShare, Math.max(1, tx.amountMinor)) : tx.baseAmountMinor,
            });
            durableId = d.id;
          }
          const wishId = mode === 'expense' ? prefill?.wishId : undefined;
          if (wishId) await decideWish(wishId, 'bought', tx.id);
          notify = () => snackUndo(mode === 'adjust' ? '已調整餘額' : `已記下 ${formatMoney(tx.amountMinor, tx.currency)}${sp ? `（我的份額 ${formatMoney(sp.myShare, tx.currency)}）` : ''}${durableId ? '，已加入耐用品追蹤' : ''}`,
            () => undoCreatedTransaction(tx.id, { durableId, wishId }));
        }
        if (!editing && autoCat?.ruleId && autoCat.categoryId === catId) await countRuleHit(autoCat.ruleId);
      }
      }, shape);
      if (created) {
        notify();
        if (!editing) setSplit({ mode: split.mode, people: [] });
        const origDecisionId = editOriginRef.current?.decisionId;
        if (editTxId && origDecisionId && pendingEdits.length > 0) {
          for (const ed of pendingEdits) {
            await recordFeedback({ decisionId: origDecisionId, txId: editTxId, signalType: 'edit_field', field: ed.field, beforeValue: ed.beforeValue, afterValue: ed.afterValue }).catch(() => undefined);
          }
        }
        if (pendingLearn) {
          await learnImplicitMapping(pendingLearn).catch(() => undefined);
        }
      } else useUI.getState().showSnack({ text: '這則通知已入帳，本次未重複新增' });
      if (account) settings.set('lastAccountId', account.id);
      if (prefill?.inboxId && !editing) {
        void import('@/services/inbox').then((m) => m.finishInboxItem(prefill.inboxId!, {
          card: prefill.inboxCard,
          accountId: account?.id,
          rawKeyword: prefill.merchant || prefill.note,
          note: note.trim(),
          categoryId,
          kind: mode === 'income' ? 'income' : mode === 'expense' ? 'expense' : undefined,
        })).catch(() => useUI.getState().showSnack({ text: '帳目已儲存，通知尚未清除；重新整理後可重試，不會重複入帳' }));
      }
      if (!editing && settings.continuousAdd && !prefill?.inboxId) {
        // 再記一筆：保留分類／帳戶／日期，清空金額與備註
        atts.forEach((a) => URL.revokeObjectURL(a.url));
        reset();
        haptic('success');
      } else {
        saved.current = true;
        haptic('success');
        if (editing) useUI.getState().showSnack({ text: '已更新' });
        window.dispatchEvent(new CustomEvent('aster:home-scroll-top'));
        onClose();
      }
    } catch (e) {
      useUI.getState().showSnack({ text: `儲存失敗：${(e as Error).message}` });
    } finally {
      setBusy(false);
    }
  }, [busy, expr, exp, account, toAccount, mode, loan, loanViaAccount, personName, date, time, note, tagIds, projectId, atts, categoryId, txCurrency, fxRate, fee, toAmount, computedToAmount, needRate, editTxId, editTransferId, editing, settings, split, catMap, editAdjust, durableYears, durableLinked, skipBudget]); // eslint-disable-line react-hooks/exhaustive-deps

  // 選取的子分類自動捲到可見位置
  useEffect(() => {
    const row = subRowRef.current;
    const el = row?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (row && el) row.scrollTo?.({ left: el.offsetLeft - row.clientWidth / 2 + el.clientWidth / 2, behavior: 'smooth' });
  }, [categoryId, mainOpen]);

  // ── 自動分類與帳戶規則：備註停止輸入 300ms 後查詢 ──
  useEffect(() => {
    if (editing || (mode !== 'expense' && mode !== 'income')) return;
    const text = note.trim();
    if (text.length < 2) return;
    let alive = true;
    const hour = new Date().getHours();
    const t = setTimeout(() => {
      if (!accTouched.current) {
        void suggestAccount(text, kind).then((acc) => {
          if (!alive || accTouched.current || !acc || acc.source !== 'rule' || !accMap.has(acc.accountId)) return;
          setAccountId(acc.accountId);
        }).catch(() => undefined);
      }
      if (catTouched.current) return;
      void suggestCategory(text, kind, undefined, undefined, { hour }).then(async (sug) => {
        if (!alive || catTouched.current) return;
        let finalSug = sug && catMap.has(sug.categoryId) ? sug : null;
        if ((!prefill?.inboxId || useSettings.getState().inbox.aiAutoParse)
          && (!finalSug || !finalSug.categoryId || finalSug.categoryId === 'exp-other_exp' || finalSug.categoryId === 'inc-other_inc')) {
          const { aiCategorizeNotes } = await import('@/services/ai');
          const candidates = [...catMap.values()].filter((c) => c.kind === kind && !c.archived && !c.deletedAt && !c.system && c.name !== '其他');
          const res = await aiCategorizeNotes([text], candidates.map((c) => c.name), kind, hour);
          const aiName = res.get(0);
          const aiCat = aiName ? candidates.find((c) => c.name === aiName) : undefined;
          if (aiCat && alive && !catTouched.current) {
            finalSug = { categoryId: aiCat.id, tagIds: [], source: 'memory' };
          }
        }
        if (!alive || !finalSug || catTouched.current || !catMap.has(finalSug.categoryId)) return;
        const c = catMap.get(finalSug.categoryId)!;
        if (c.kind !== kind) return;
        setCatByKind((cur) => {
          if (cur[kind] !== finalSug!.categoryId) setAutoCat({ ...finalSug!, prev: cur[kind] });
          return { ...cur, [kind]: finalSug!.categoryId };
        });
        setMainOpen(c.parentId || c.id);
        catPickedByKind.current[kind] = true;
        setCatPicking(false);
        if (finalSug.tagIds.length) setTagIds((ids) => [...new Set([...ids, ...finalSug!.tagIds.filter((x) => tagMap.has(x))])]);
      }).catch(() => undefined);
    }, 300);
    return () => { alive = false; clearTimeout(t); };
  }, [note, mode]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── 最近常記：備註欄下方列出過去同名的備註，點一下帶入金額、分類、帳戶、標籤 ──
  const [noteSugs, setNoteSugs] = useState<NoteSuggestion[]>([]);
  const [quickSugs, setQuickSugs] = useState<NoteSuggestion[]>([]);
  // 釘選的常用項目（v4.1.8）：排在建議最前面，不受「近 90 天」「最近 800 筆」限制；釘選有變動就重新整理建議
  const pinsLive = useLiveQuery(() => listPinned(), []);
  const pins = useMemo(() => pinsLive ?? [], [pinsLive]);
  useEffect(() => {
    if (editing || (mode !== 'expense' && mode !== 'income')) { setNoteSugs([]); return; }
    let alive = true;
    const t = setTimeout(() => {
      void recentNoteSuggestions(note, mode, txCurrency).then((r) => { if (alive) setNoteSugs(r); }).catch(() => undefined);
    }, 260);
    return () => { alive = false; clearTimeout(t); };
  }, [note, mode, txCurrency, editing, pins]);
  useEffect(() => {
    if (!quickOpen || (mode !== 'expense' && mode !== 'income')) { setQuickSugs([]); return; }
    let alive = true;
    void recentNoteSuggestions('', mode, txCurrency).then((r) => { if (alive) setQuickSugs(r); }).catch(() => undefined);
    return () => { alive = false; };
  }, [quickOpen, mode, txCurrency, pins]);
  const pinnedSugs = useMemo(() => quickSugs.filter((x) => !!x.pinnedId), [quickSugs]);
  const recentSugs = useMemo(() => quickSugs.filter((x) => !x.pinnedId), [quickSugs]);
  const applyNoteSuggestion = (sg: NoteSuggestion, overwriteAmount = false) => {
    catTouched.current = true;
    setAutoCat(null);
    const c = catMap.get(sg.categoryId);
    if (c && c.kind === kind && !c.archived) { setCatByKind((cur) => ({ ...cur, [c.kind]: c.id })); setMainOpen(c.parentId || c.id); catPickedByKind.current[kind] = true; setCatPicking(false); }
    const acc = accMap.get(sg.accountId);
    if (acc && !acc.archived && acc.currency === txCurrency) setAccountId(acc.id);
    if (overwriteAmount || !expr) setExpr(fromMinor(sg.amountMinor, sg.currency).toString());
    setNote(sg.note);
    if (sg.pinnedId) void touchPinned(sg.pinnedId);
    if (sg.tagIds.length) setTagIds((ids) => [...new Set([...ids, ...sg.tagIds.filter((x) => tagMap.has(x))])]);
    navigator.vibrate?.(8);
  };

  // ── 釘選：把這一筆存成常用，之後在建議最前面一點就套用（新增與編輯皆可釘選／更新） ──
  const pinType = mode === 'expense' || mode === 'income' ? mode : null;
  // 沒寫備註也能釘選：用分類名稱當名稱（例如「晚餐」），套用時備註就會帶入這個名稱
  const pinName = note.trim() || catMap.get(categoryId)?.name || '';
  const curPin = pinType ? findPinned(pins, { type: pinType, note: pinName, currency: txCurrency }) : undefined;
  const canPin = !!pinType && !!pinName && amountMinor > 0 && !!categoryId && !!accountId;
  const pinChanged = !!curPin && (curPin.payload.amountMinor !== amountMinor || curPin.payload.categoryId !== categoryId || curPin.payload.accountId !== accountId);
  /** 釘選鈕：還沒釘→釘選；釘過但內容改了→更新；釘過且沒改→取消釘選。缺金額時說明原因，不是靜默沒反應 */
  const doPin = async () => {
    if (!pinType) return;
    if (!canPin) { useUI.getState().showSnack({ text: amountMinor > 0 ? '先選好分類與帳戶，再釘選' : '先輸入金額，再釘選這一筆' }); return; }
    if (curPin && !pinChanged) { await unpin(curPin.id); useUI.getState().showSnack({ text: `已取消釘選「${pinName}」` }); return; }
    try {
      const r = await pinTransaction({ type: pinType, note: pinName, amountMinor, currency: txCurrency, categoryId, accountId, tagIds, projectId: projectId || undefined });
      useUI.getState().showSnack({ text: r.created ? `已釘選「${pinName}」：之後在記帳面板的最前面一點就能套用` : `已更新「${pinName}」的釘選內容` });
      navigator.vibrate?.(8);
    } catch (e) { useUI.getState().showSnack({ text: (e as Error).message }); }
  };
  const duplicateAsNew = () => {
    if (mode !== 'expense' && mode !== 'income') return;
    setQuickOpen(false);
    useUI.getState().openAdd({
      mode,
      amount: expr || (amountMinor > 0 ? fromMinor(amountMinor, txCurrency).toString() : undefined),
      currency: txCurrency,
      categoryId: categoryId || undefined,
      accountId: accountId || undefined,
      note,
      tagIds,
      projectId: projectId || undefined,
      skipBudget,
    });
    useUI.getState().showSnack({ text: '已複製為新的一筆，可直接調整並儲存' });
  };
  const sugActions = (x: NoteSuggestion) => useUI.getState().showActions(x.note, x.pinnedId
    ? [{ label: '取消釘選', icon: '📌', onSelect: () => void unpin(x.pinnedId!).then(() => useUI.getState().showSnack({ text: `已取消釘選「${x.note}」` })) }]
    : [{ label: '釘選這個常用項目', icon: '📌', onSelect: () => void pinTransaction({ type: pinType ?? 'expense', note: x.note, amountMinor: x.amountMinor, currency: x.currency, categoryId: x.categoryId, accountId: x.accountId, tagIds: x.tagIds })
        .then(() => useUI.getState().showSnack({ text: `已釘選「${x.note}」` }), (e: Error) => useUI.getState().showSnack({ text: e.message })) }]);

  // ── 複製上一筆 ──
  const copyLast = async () => {
    const t = await lastTransaction();
    if (!t) { useUI.getState().showSnack({ text: '還沒有上一筆' }); return; }
    catTouched.current = true;
    setMode(t.type === 'transfer_fee' ? 'expense' : t.type);
    setCatByKind((s) => ({ ...s, [t.type]: t.categoryId }));
    const c = catMap.get(t.categoryId);
    setMainOpen(c?.parentId || t.categoryId);
    if (t.type === 'expense' || t.type === 'income') catPickedByKind.current[t.type] = true;
    setCatPicking(false);
    setAccountId(t.accountId);
    setCurrency(t.currency);
    setExpr(fromMinor(t.amountMinor, t.currency).toString());
    setNote(t.note);
    setTagIds(t.tagIds);
    setPicker(null);
  };

  // ── 一句話記帳：把解析結果帶入面板 ──
  const applyDraft = (d: ResolvedDraft) => {
    setMode(d.kind);
    setExpr(String(d.amount));
    setDate(d.date);
    if (accMap.has(d.accountId)) setAccountId(d.accountId);
    if (d.kind === 'transfer' && d.toAccountId) setToAccountId(d.toAccountId);
    setCurrency(d.currency && d.currency !== accMap.get(d.accountId)?.currency ? d.currency : '');
    setFxRate('');
    if (d.categoryId && catMap.has(d.categoryId)) {
      const c = catMap.get(d.categoryId)!;
      catTouched.current = true;
      setAutoCat(null);
      setCatByKind((s) => ({ ...s, [c.kind]: c.id }));
      setMainOpen(c.parentId || c.id);
      catPickedByKind.current[c.kind] = true;
      setCatPicking(false);
    }
    setNote(d.note);
    if (d.tagIds.length) setTagIds((ids) => [...new Set([...ids, ...d.tagIds.filter((x) => tagMap.has(x))])]);
  };

  // ── 照片 ──
  const onPhoto = async (files: FileList | null) => {
    if (!files?.length) return;
    for (const f of Array.from(files).slice(0, 4)) {
      try {
        const a: Attachment = await saveImageAttachment(f);
        setAtts((s) => [...s, { id: a.id, url: URL.createObjectURL(a.thumb), fresh: true }]);
      } catch (e) {
        useUI.getState().showSnack({ text: `照片處理失敗：${(e as Error).message}` });
      }
    }
  };
  const openViewer = async (id: string) => {
    const a = await db.attachments.get(id);
    if (a) setViewer(URL.createObjectURL(a.blob));
  };

  // ── 畫面 ──
  const display = (() => {
    if (!expr) return '0';
    const v = evaluate(expr);
    if (!hasOperator(expr) && v) {
      const [i, f] = expr.split('.');
      return addThousands(i) + (f !== undefined ? `.${f}` : '');
    }
    return v ? addThousands(v.toDecimalPlaces(exp).toFixed()) : '—';
  })();
  const amountColor = mode === 'income' ? 'var(--cf-in)' : mode === 'expense' ? 'var(--cf-out)' : 'var(--text)';
  const dateLabel = date === todayKey() ? '今天' : `${Number(date.slice(5, 7))}/${Number(date.slice(8))}`;
  const selCat = catMap.get(categoryId);
  const mainTree = tree.find((t) => t.main.id === mainOpen);
  const adjustDiff = mode === 'adjust' && account && value ? toMinor(value, account.currency) - adjustBaseline(account) : null;

  const title = editing ? '編輯' : '記一筆';
  const advCount =
    (tagIds.length > 0 ? 1 : 0) +
    (projectId ? 1 : 0) +
    (mode === 'expense' && durableYears > 0 ? 1 : 0) +
    (mode === 'expense' && skipBudget ? 1 : 0) +
    (mode === 'expense' && !editing && split.people.length > 0 ? 1 : 0) +
    (atts.length > 0 ? 1 : 0);
  const showAdvanced = moreOpen && (mode === 'expense' || mode === 'income');

  if (!mounted) return null;

  return createPortal(
    <>
      <div
        ref={screenRef}
        className={`add-screen${phase === 'open' ? ' open' : phase === 'closing' ? ' closing' : ''}`}
        style={origin ? { ['--add-ox' as string]: origin.x, ['--add-oy' as string]: origin.y } : undefined}
        role="dialog"
        aria-modal="true"
        tabIndex={-1}
        aria-label={title}
      >
        <div className="add-shell">
          {/* 精簡頂列：左側關閉、中間緊湊類型切換（或編輯標題）、右側 ⚡ 常用／釘選與編輯刪除 */}
          <header className={`add-topbar${editing && (mode === 'expense' || mode === 'income') ? ' has-two' : ''}`}>
            <button type="button" className="add-top-btn" onClick={requestClose} aria-label="關閉">
              <Icon name="close" size={19} />
            </button>

            {!editTransferId && !(editTxId && mode === 'adjust') ? (
              <Segmented
                value={isLoanMode(mode) ? 'loan' : mode}
                onChange={(m) => {
                  const next = (m === 'loan' ? 'receivable' : m) as AddMode;
                  setMode(next);
                  if (next === 'transfer' && !toAccountId) {
                    const other = accounts.find((a) => a.id !== accountId);
                    if (other) setToAccountId(other.id);
                  }
                  if (next === 'adjust') setExpr('');
                  if (next !== 'expense' && next !== 'income') setMoreOpen(false);
                  if (next === 'expense' || next === 'income') {
                    const c = catMap.get(catByKind[next]);
                    setMainOpen(c?.parentId || c?.id || '');
                    setCatPicking(!catPickedByKind.current[next]);
                  }
                }}
                options={editing && linkedLock ? MODES.filter((m) => m.value === 'expense' || m.value === 'income') : mode === 'adjust' ? [...MODES, { value: 'adjust', label: '調整' }] : MODES}
                ariaLabel="記帳類型"
              />
            ) : (
              <h2 className="add-top-title">{editTransferId ? '編輯轉帳' : '編輯餘額調整'}</h2>
            )}

            {editing ? (
              <div className="add-top-actions">
                {(mode === 'expense' || mode === 'income') && (
                  <LongPressButton
                    className={`add-top-btn${pins.length > 0 || curPin ? ' on' : ''}`}
                    onClick={() => setQuickOpen(true)}
                    onLongPress={() => setQuickOpen(true)}
                    aria-label="常用與釘選"
                  >
                    <Icon name="zap" size={18} />
                  </LongPressButton>
                )}
                <button type="button" className="add-top-btn danger" onClick={() => void handleDelete()} aria-label="刪除">
                  <Icon name="trash" size={18} />
                </button>
              </div>
            ) : (mode === 'expense' || mode === 'income') ? (
              <LongPressButton
                className={`add-top-btn${pins.length > 0 || curPin ? ' on' : ''}`}
                onClick={() => setQuickOpen(true)}
                onLongPress={() => setQuickOpen(true)}
                aria-label="常用與釘選"
              >
                <Icon name="zap" size={18} />
              </LongPressButton>
            ) : (
              <span aria-hidden="true" />
            )}
          </header>

          {/* 上半部可捲動、下半部為數字鍵盤或進階選項列表 */}
          <div className="add-layout">
            <div className="add-scroll">
              {!editing && prefill?.quickText && (
                <QuickEntry initialText={prefill?.quickText} sourceId={prefill?.inboxId ? `inbox-${prefill.inboxId}` : undefined} accMap={accMap} catMap={catMap} onApply={applyDraft}
                  onBooked={() => {
                    saved.current = true;
                    if (prefill?.inboxId) void import('@/services/inbox').then((m) => m.finishInboxItem(prefill.inboxId!, {})).catch(() => useUI.getState().showSnack({ text: '帳目已儲存，通知尚未清除；重新整理後可重試，不會重複入帳' }));
                    onClose();
                  }} />
              )}
              {!editTransferId && !(editTxId && mode === 'adjust') && isLoanMode(mode) && (
                <div style={{ marginBottom: 6 }}>
                  <Segmented
                    value={loanSettle ? 'settle' : mode}
                    onChange={(m) => {
                      if (m === 'settle') setLoanSettle(true);
                      else { setLoanSettle(false); setSettleDebtId(''); setMode(m as AddMode); }
                    }}
                    ariaLabel="借貸方向"
                    options={[
                      { value: 'receivable', label: '借出' },
                      { value: 'payable', label: '借入' },
                      { value: 'settle', label: sortedOpenDebts.length ? `還款／收款 (${sortedOpenDebts.length})` : '還款／收款' },
                    ]}
                  />
                </div>
              )}

              {/* 金額（展開進階選項時，點擊金額區可立刻叫回數字鍵盤） */}
              <div className="add-amount" onClick={() => { if (moreOpen) setMoreOpen(false); }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  {mode === 'adjust' ? (
                    <span className="muted" style={{ fontSize: '0.8rem' }}>調整後餘額</span>
                  ) : mode === 'transfer' ? (
                    <span className="muted" style={{ fontSize: '0.8rem' }}>轉出金額 {account?.currency}</span>
                  ) : loan && loanSettle ? (
                    <span className="muted" style={{ fontSize: '0.8rem' }}>
                      {selectedDebt ? (selectedDebt.direction === 'they_owe_me' ? '收回金額' : '還款金額') : '還款／收款'} {txCurrency}
                    </span>
                  ) : loan && loanViaAccount ? (
                    <span className="muted" style={{ fontSize: '0.8rem' }}>{mode === 'receivable' ? '借出金額' : '借入金額'} {txCurrency}</span>
                  ) : (
                    <button type="button" className="cur-btn" onClick={(e) => { e.stopPropagation(); setPicker('currency'); }} aria-label={`幣別 ${txCurrency}`}>{txCurrency} ▾</button>
                  )}
                </div>
                <div style={{ minWidth: 0 }}>
                  <div className="expr num" aria-hidden="true">{hasOperator(expr) ? expr : ''}</div>
                  <div className="value num" style={{ color: amountColor }} aria-live="polite">
                    {currencyInfo(mode === 'transfer' || mode === 'adjust' ? account?.currency ?? txCurrency : txCurrency).symbol}{display}
                  </div>
                </div>
              </div>

              {adjustDiff !== null && (
                <p className="muted" style={{ margin: '-6px 4px 8px', fontSize: '0.8rem', textAlign: 'right' }}>
                  {editTxId ? '調整前餘額' : '目前餘額'} {formatMoney(adjustBaseline(account!), account!.currency)} → 差額{' '}
                  <b className={adjustDiff >= 0 ? 'cf-in' : 'cf-out'}>{formatMoney(adjustDiff, account!.currency, { sign: 'always' })}</b>
                </p>
              )}

              {/* 外幣匯率 */}
              {needRate && mode !== 'adjust' && (
                <div className="list" style={{ marginBottom: 8 }}>
                  <div className="field">
                    <span className="label">匯率</span>
                    <span className="muted num" style={{ fontSize: '0.85rem' }}>1 {rateFrom} =</span>
                    <input inputMode="decimal" autoComplete="off" style={{ minWidth: 0, flex: '1 1 5em' }} value={fxRate} onChange={(e) => setFxRate(e.target.value.replace(/[^0-9.]/g, ''))} aria-label="匯率" placeholder="取得中…" />
                    <span className="muted num">{rateTo}</span>
                  </div>
                  {mode === 'transfer' ? (
                    <div className="field">
                      <span className="label">轉入金額</span>
                      <input inputMode="decimal" autoComplete="off" style={{ minWidth: 0, flex: '1 1 5em' }} value={toAmount !== null ? toAmount : computedToAmount} onChange={(e) => setToAmount(e.target.value.replace(/[^0-9.]/g, ''))} aria-label="轉入金額" />
                      <span className="muted num">{rateTo}</span>
                    </div>
                  ) : value && fxRate && account ? (
                    <div className="field">
                      <span className="label">入帳金額</span>
                      <span className="row-main num" style={{ textAlign: 'right' }}>
                        {(() => { try { return formatMoney(convertMinor(amountMinor, txCurrency, account.currency, fxRate), account.currency); } catch { return '—'; } })()}
                      </span>
                    </div>
                  ) : null}
                </div>
              )}

              {/* 分類：未選／重選顯示 5×2 大類別網格；選中含子項的大類後收合為單行返回列，讓出空間以大格顯示子項目 */}
              {(mode === 'expense' || mode === 'income') && (() => {
                const showSubGrid = !catPicking && !!mainTree && mainTree.subs.length > 0;
                return showSubGrid ? (
                  <div className="cat-stage" ref={subRowRef}>
                    <button
                      type="button"
                      className="cat-back-bar"
                      onClick={() => setCatPicking(true)}
                      aria-label={`已選大類 ${mainTree.main.name}，點此重選`}
                    >
                      <Icon name="chevronL" size={16} />
                      <span className="cat-icon xs" style={{ ['--c' as string]: mainTree.main.color }}><CatIcon icon={mainTree.main.icon} size={13} /></span>
                      <span className="cat-back-name">{mainTree.main.name}</span>
                      <span className="cat-back-hint">（點此重選）</span>
                    </button>
                    <div className="sub-grid" role="radiogroup" aria-label="子分類">
                      <button
                        type="button"
                        className="sub-cell"
                        role="radio"
                        aria-checked={categoryId === mainTree.main.id}
                        aria-pressed={categoryId === mainTree.main.id}
                        onClick={() => { catTouched.current = true; setAutoCat(null); setCatByKind((s) => ({ ...s, [kind]: mainTree.main.id })); }}
                      >
                        <span className="cat-icon sm" style={{ ['--c' as string]: mainTree.main.color }}><CatIcon icon={mainTree.main.icon} size={17} /></span>
                        <span>全部{mainTree.main.name}</span>
                      </button>
                      {mainTree.subs.map((s) => (
                        <button
                          type="button"
                          key={s.id}
                          className="sub-cell"
                          role="radio"
                          aria-checked={categoryId === s.id}
                          aria-pressed={categoryId === s.id}
                          onClick={() => { catTouched.current = true; setAutoCat(null); setCatByKind((c) => ({ ...c, [kind]: s.id })); }}
                        >
                          <span className="cat-icon sm" style={{ ['--c' as string]: s.color }}><CatIcon icon={s.icon} size={17} /></span>
                          <span>{s.name}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="cat-grid" role="radiogroup" aria-label="分類">
                    {tree.map(({ main, subs }) => {
                      const active = selCat ? (selCat.id === main.id || selCat.parentId === main.id) : false;
                      return (
                        <button type="button" key={main.id} className="cat-cell" role="radio" aria-checked={active} aria-pressed={active}
                          onClick={() => {
                            catTouched.current = true;
                            catPickedByKind.current[kind] = true;
                            setAutoCat(null);
                            setCatByKind((s) => ({ ...s, [kind]: main.id }));
                            setMainOpen(main.id);
                            if (subs.length > 0) setCatPicking(false);
                          }}>
                          <span className="cat-icon sm" style={{ ['--c' as string]: main.color }}><CatIcon icon={main.icon} size={16} /></span>
                          {main.name}
                        </button>
                      );
                    })}
                  </div>
                );
              })()}

              {/* 應收／應付：新增借貸 或 選取現有欠款進行還款／收款 */}
              {loan && loanSettle ? (
                <div style={{ marginBottom: 8 }}>
                  {sortedOpenDebts.length === 0 ? (
                    <EmptyState emoji="🤝" title="目前沒有未結清的欠款" text="所有應收／應付帳款都已結清；可切到「借出」或「借入」新增。" />
                  ) : (
                    <>
                      <div className="loan-debt-list" role="radiogroup" aria-label="未結清欠款列表">
                        {sortedOpenDebts.map((d: Debt) => {
                          const who = personMap.get(d.personId)?.name ?? '對象';
                          const picked = settleDebtId === d.id;
                          const theyOwe = d.direction === 'they_owe_me';
                          return (
                            <button
                              key={d.id}
                              type="button"
                              role="radio"
                              aria-checked={picked}
                              className={`loan-debt-item${picked ? ' selected' : ''}`}
                              onClick={() => {
                                setSettleDebtId(d.id);
                                setExpr(fromMinor(d.amountMinor, d.currency).toString());
                                setCurrency(d.currency);
                                setNote(`${theyOwe ? '收回' : '還給'} ${who}${d.note ? `：${d.note}` : ''}`);
                                if (d.loanTxId) {
                                  void db.transactions.get(d.loanTxId).then((tx) => {
                                    if (tx && accMap.has(tx.accountId)) setAccountId(tx.accountId);
                                  });
                                }
                              }}
                            >
                              <span className={`loan-dir-tag ${theyOwe ? 'cf-in' : 'cf-out'}`}>
                                {theyOwe ? `${who} 欠我` : `我欠 ${who}`}
                              </span>
                              <span className="loan-debt-meta">
                                <strong>{d.note || (theyOwe ? '別人欠款' : '我的欠債')}</strong>
                                <span>{d.date}</span>
                              </span>
                              <span className="loan-debt-amt num">{formatMoney(d.amountMinor, d.currency)}</span>
                            </button>
                          );
                        })}
                      </div>
                      <div className="list" style={{ marginTop: 8 }}>
                        <label className="field" style={{ cursor: 'pointer' }}>
                          <span className="row-main">入帳到帳戶（更新帳戶餘額）</span>
                          <Switch checked={loanViaAccount} onChange={setLoanViaAccount} label="入帳到帳戶" />
                        </label>
                      </div>
                      <p className="muted" style={{ fontSize: '0.75rem', margin: '4px 4px 0' }}>
                        {selectedDebt
                          ? '可調整上方金額進行全額或部分還款；完成後會自動更新該筆欠款狀態。'
                          : '點選一筆目前的欠債或應收款即可帶入金額與備註進行還款／收款。'}
                      </p>
                    </>
                  )}
                </div>
              ) : loan && (
                <div style={{ marginBottom: 8 }}>
                  <div className="list" style={{ marginBottom: 8 }}>
                    <div className="field">
                      <span className="label">{mode === 'receivable' ? '誰欠你' : '你欠誰'}</span>
                      <input autoComplete="off" value={personName} onChange={(e) => setPersonName(e.target.value)} placeholder="名字" maxLength={30}
                        aria-label={mode === 'receivable' ? '欠款人' : '債權人'} />
                    </div>
                    <label className="field" style={{ cursor: 'pointer' }}>
                      <span className="row-main">{mode === 'receivable' ? '從帳戶借出（帳戶扣款）' : '存入帳戶（帳戶入帳）'}</span>
                      <Switch checked={loanViaAccount} onChange={setLoanViaAccount} label={mode === 'receivable' ? '從帳戶借出' : '存入帳戶'} />
                    </label>
                  </div>
                  {people.length > 0 && (
                    <div className="sub-row" aria-label="常用對象">
                      {people.map((p) => (
                        <button type="button" key={p.id} className="pill" aria-pressed={personName.trim() === p.name} onClick={() => setPersonName(p.name)}>{p.name}</button>
                      ))}
                    </div>
                  )}
                  <p className="muted" style={{ fontSize: '0.75rem', margin: '4px 4px 0' }}>
                    {loanViaAccount
                      ? '借出／借入不算支出或收入，不影響收支統計與預算；收回或還款時可切到上方「還款／收款」或到「專案 → 應收應付」結清。'
                      : '只記錄欠款、不動帳戶餘額；之後可切到「還款／收款」或到「專案 → 應收應付」結清。'}
                  </p>
                </div>
              )}

              {/* 核心屬性列：帳戶／日期時間／單一「進階」按鈕 */}
              <div className="meta-row">
                {!(loan && !loanViaAccount) && (
                  accounts.length === 0 ? (
                    <button type="button" className="pill accent-pill" onClick={() => { onClose(); window.history.pushState({}, '', '/accounts'); window.dispatchEvent(new PopStateEvent('popstate')); }}>
                      ＋ 先建立第一個帳戶
                    </button>
                  ) : (
                    <button type="button" className="pill" onClick={() => setPicker('account')}>
                      {account ? <><CatIcon icon={account.icon} size={15} style={{ verticalAlign: -2, marginRight: 4 }} />{account.name}</> : '選擇帳戶'}
                    </button>
                  )
                )}
                {mode === 'transfer' && (
                  <>
                    <span className="muted" style={{ alignSelf: 'center' }}>→</span>
                    <button type="button" className="pill" onClick={() => setPicker('toAccount')} aria-pressed={!toAccount}>
                      {toAccount ? <><CatIcon icon={toAccount.icon} size={15} style={{ verticalAlign: -2, marginRight: 4 }} />{toAccount.name}</> : '轉入帳戶'}
                    </button>
                  </>
                )}
                <button type="button" className="pill" onClick={() => { haptic('light'); setPicker('date'); }} aria-label="日期" data-date={date}>
                  <Icon name="calendar" size={16} /> {dateLabel}
                </button>
                <button type="button" className="pill num" onClick={() => { haptic('light'); setPicker('time'); }} aria-label="時間">
                  <Icon name="clock" size={16} /> {time}
                </button>
                {mode === 'transfer' && (
                  <span className="pill">
                    手續費
                    <input inputMode="decimal" autoComplete="off" value={fee} onChange={(e) => setFee(e.target.value.replace(/[^0-9.]/g, ''))}
                      placeholder="0" aria-label="轉帳手續費" style={{ width: 56, border: 0, background: 'transparent', outline: 'none' }} />
                  </span>
                )}
                {(mode === 'expense' || mode === 'income') && (
                  <button type="button" className="pill" onClick={() => setMoreOpen((v) => !v)} aria-expanded={showAdvanced} aria-pressed={showAdvanced}>
                    <Icon name="slidersHorizontal" size={15} />
                    進階
                    {advCount > 0 && <span className="adv-badge" aria-label={`已選 ${advCount} 項`}>{advCount}</span>}
                  </button>
                )}
              </div>

              {/* 備註 */}
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <input className="input" autoComplete="off" placeholder={mode === 'transfer' ? '備註（例如：提款）' : loan ? '備註（例如：代墊車資）' : '備註、店家…'} value={note}
                  onChange={(e) => setNote(e.target.value)} maxLength={200} aria-label="備註"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      e.preventDefault();
                      void submit();
                    }
                  }} />
                {autoCat && catByKind[kind] === autoCat.categoryId && (
                  <button type="button" className="autocat-chip" role="status"
                    aria-label={`已自動分類為「${catMap.get(autoCat.categoryId)?.name}」${autoCat.source === 'rule' ? '（規則）' : '（依過去記帳）'}，點擊還原`}
                    title={`依${autoCat.source === 'rule' ? '自動分類規則' : '過去記帳'}選了「${catMap.get(autoCat.categoryId)?.name}」，點擊還原`}
                    onClick={() => {
                      catTouched.current = true;
                      setCatByKind((c) => ({ ...c, [kind]: autoCat.prev }));
                      const p = catMap.get(autoCat.prev);
                      if (p) setMainOpen(p.parentId || p.id);
                      setAutoCat(null);
                    }}>🪄 自動分類 ✕</button>
                )}
              </div>
              {!editing && note.trim().length > 0 && noteSugs.length > 0 && (
                <div className="sub-row" aria-label="備註聯想" style={{ marginTop: 4 }}>
                  {noteSugs.slice(0, 3).map((x) => {
                    const c = catMap.get(x.categoryId);
                    return (
                      <button type="button" key={`inline-${x.pinnedId ?? 'r'}:${x.note}`} className="pill"
                        onClick={() => applyNoteSuggestion(x)}>
                        {x.note} · {formatMoney(x.amountMinor, x.currency)}{c ? ` · ${c.name}` : ''}
                      </button>
                    );
                  })}
                </div>
              )}
              {atts.length > 0 && (
                <div className="thumbs">
                  {atts.map((a) => (
                    <div key={a.id} className="thumb">
                      <img src={a.url} alt="收據" onClick={() => void openViewer(a.id)} />
                      <button type="button" aria-label="移除照片" onClick={() => setAtts((s) => s.filter((x) => x.id !== a.id))}><Icon name="close" /></button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* 下半部：進階選項原地展開垂直列表，或底部數字鍵盤 */}
            {showAdvanced ? (
              <div className="add-advanced-dock" role="region" aria-label="進階選項">
                <div className="add-adv-head">
                  <h3>進階選項</h3>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                    <button type="button" className="add-adv-close" onClick={() => setMoreOpen(false)}>收起</button>
                    <button type="button" className="pill accent-pill" onClick={() => void submit()} disabled={busy || !loaded}>
                      {editing ? '儲存' : '完成'}
                    </button>
                  </div>
                </div>
                <div className="add-adv-list">
                  <button type="button" className="add-adv-row" onClick={() => setPicker('tags')}>
                    <Icon name="tag" size={18} />
                    <span className="adv-label">標籤</span>
                    <span className={`adv-val${tagIds.length ? ' on' : ''}`}>
                      {tagIds.length ? tagIds.map((id) => tagMap.get(id)?.name).filter(Boolean).join('、') : '未選擇'}
                    </span>
                    <Icon name="chevronR" size={16} className="muted" />
                  </button>
                  {projects.length > 0 && (
                    <button type="button" className="add-adv-row" onClick={() => setPicker('project')}>
                      <Icon name="folder" size={18} />
                      <span className="adv-label">專案</span>
                      <span className={`adv-val${projectId ? ' on' : ''}`}>{projMap.get(projectId)?.name ?? '未選擇'}</span>
                      <Icon name="chevronR" size={16} className="muted" />
                    </button>
                  )}
                  {mode === 'expense' && !linkedLock && (
                    <button type="button" className="add-adv-row" onClick={() => setPicker('split')}>
                      <Icon name="users" size={18} />
                      <span className="adv-label">分帳</span>
                      <span className={`adv-val${split.people.length ? ' on' : ''}`}>
                        {split.people.length ? `分帳 ${split.people.length + 1} 人` : '未啟用'}
                      </span>
                      <Icon name="chevronR" size={16} className="muted" />
                    </button>
                  )}
                  {mode === 'expense' && (
                    <button type="button" className="add-adv-row" onClick={() => setPicker('durable')}>
                      <Icon name="chart" size={18} />
                      <span className="adv-label">耐用品</span>
                      <span className={`adv-val${durableYears > 0 ? ' on' : ''}`}>
                        {durableYears > 0 ? lifeLabel(durableYears) : '未啟用'}
                      </span>
                      <Icon name="chevronR" size={16} className="muted" />
                    </button>
                  )}
                  <label className="add-adv-row">
                    <Icon name="camera" size={18} />
                    <span className="adv-label">收據照片</span>
                    <span className={`adv-val${atts.length ? ' on' : ''}`}>
                      {atts.length ? `${atts.length} 張` : '新增照片'}
                    </span>
                    <Icon name="chevronR" size={16} className="muted" />
                    <input type="file" accept="image/*" multiple className="sr-only" onChange={(e) => { void onPhoto(e.target.files); e.target.value = ''; }} />
                  </label>
                  {mode === 'expense' && (
                    <label className="add-adv-row">
                      <Icon name="chart" size={18} />
                      <span className="adv-label">不計入預算</span>
                      <Switch checked={skipBudget} onChange={setSkipBudget} label="不計入預算" />
                    </label>
                  )}
                  {!editing && (
                    <button type="button" className="add-adv-row" onClick={() => { void copyLast(); setMoreOpen(false); }}>
                      <Icon name="copy" size={18} />
                      <span className="adv-label">複製上一筆</span>
                      <span className="adv-val">帶入內容</span>
                      <Icon name="chevronR" size={16} className="muted" />
                    </button>
                  )}
                  {!editing && (
                    <label className="add-adv-row">
                      <Icon name="repeat" size={18} />
                      <span className="adv-label">再記一筆</span>
                      <Switch checked={settings.continuousAdd} onChange={(v) => settings.set('continuousAdd', v)} label="再記一筆模式" />
                    </label>
                  )}
                  {editMeta && (
                    <div className="add-adv-row" style={{ cursor: 'default', flexDirection: 'column', alignItems: 'flex-start', gap: 4 }}>
                      <span className="adv-label" style={{ fontSize: '0.8rem', color: 'var(--text-2)' }}>
                        來源：{editMeta.source}
                      </span>
                      {linkedLock && (
                        <span className="muted" style={{ fontSize: '0.75rem', color: 'var(--warn, var(--neg))' }}>
                          此筆為{linkedLock}帳目，金額、幣別、帳戶與收支類型需回原來源修改。
                        </span>
                      )}
                      <span className="muted" style={{ fontSize: '0.75rem' }}>
                        建立 {new Date(editMeta.createdAt).toLocaleString('zh-TW')} · 最後修改 {new Date(editMeta.updatedAt).toLocaleString('zh-TW')}
                      </span>
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <div className="keypad-dock">
                <Keypad onKey={onKey} onSubmit={() => void submit()} disabled={busy || !loaded}
                  submitLabel={hasOperator(expr) ? '=' : editing ? '儲存' : '完成'} />
              </div>
            )}
          </div>
        </div>
      </div>

      {/* ⚡ 常用與釘選捷徑選單（獨立分區：操作卡片 / 📌 已釘選 / 🕘 最近常用） */}
      <Sheet open={quickOpen} onClose={() => setQuickOpen(false)} title="常用與釘選">
        {pinType && (
          <div className="quick-hero">
            <button
              type="button"
              className={`quick-pin-hero${curPin && !pinChanged ? ' active' : ''}`}
              onClick={() => void doPin()}
            >
              <span className="quick-pin-ico" aria-hidden="true"><Icon name="pin" size={18} /></span>
              <span className="quick-pin-main">
                <strong>
                  {curPin && !pinChanged ? `取消釘選「${pinName}」` : curPin ? `更新釘選「${pinName}」` : '釘選目前這筆'}
                </strong>
                <span>
                  {canPin
                    ? `${catMap.get(categoryId)?.name ?? ''}${account ? ` · ${account.name}` : ''}`
                    : '輸入金額並選好分類與帳戶即可固定為常用'}
                </span>
              </span>
              <span className="quick-pin-badge">
                {canPin ? formatMoney(amountMinor, txCurrency) : '需先填金額'}
              </span>
            </button>
            {editing && (
              <div className="quick-secondary-actions">
                <button type="button" className="quick-sub-act" onClick={duplicateAsNew}>
                  <Icon name="copy" size={15} />
                  <span>複製為新的一筆</span>
                </button>
              </div>
            )}
          </div>
        )}

        {pinnedSugs.length === 0 && recentSugs.length === 0 ? (
          <EmptyState emoji="⚡" title="還沒有常用或釘選項目" text="常記的項目會自動出現在這裡，也可以把目前的記帳釘選起來。" />
        ) : (
          <div className="quick-sections" aria-label="常用與釘選列表">
            <section className="quick-section" aria-label="已釘選項目">
              <div className="quick-sec-head">
                <span className="quick-sec-title">📌 已釘選</span>
                <span className="quick-sec-count">{pinnedSugs.length}</span>
              </div>
              {pinnedSugs.length > 0 ? (
                <div className="quick-list is-pinned">
                  {pinnedSugs.map((x) => {
                    const c = catMap.get(x.categoryId);
                    const acc = accMap.get(x.accountId);
                    return (
                      <div key={`pin:${x.pinnedId ?? x.note}`} className="quick-item is-pinned">
                        <LongPressButton
                          className="quick-item-tap"
                          onClick={() => { applyNoteSuggestion(x, true); setQuickOpen(false); }}
                          onLongPress={() => sugActions(x)}
                          aria-label={`釘選的 ${x.note}，${formatMoney(x.amountMinor, x.currency)}，${c?.name ?? ''}`}
                        >
                          <span className="cat-icon sm" style={{ ['--c' as string]: c?.color ?? 'var(--accent)' }}>
                            <CatIcon icon={c?.icon ?? '📌'} size={17} />
                          </span>
                          <span className="quick-item-main">
                            <strong>{x.note}</strong>
                            <span className="quick-item-meta">
                              {c?.name ?? '未分類'}{acc ? ` · ${acc.name}` : ''}
                            </span>
                          </span>
                          <span className="quick-item-amt num">{formatMoney(x.amountMinor, x.currency)}</span>
                        </LongPressButton>
                        <button
                          type="button"
                          className="quick-item-act is-pinned"
                          title={`取消釘選「${x.note}」`}
                          aria-label={`取消釘選「${x.note}」`}
                          onClick={() => void unpin(x.pinnedId!).then(() => useUI.getState().showSnack({ text: `已取消釘選「${x.note}」` }))}
                        >
                          <Icon name="pin" size={15} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="quick-empty-pin">尚未釘選項目，可點擊上方「釘選目前這筆」或下方圖釘快速固定</div>
              )}
            </section>

            {recentSugs.length > 0 && (
              <section className="quick-section" aria-label="最近常用項目">
                <div className="quick-sec-head">
                  <span className="quick-sec-title">🕘 最近常用</span>
                  <span className="quick-sec-count">{recentSugs.length}</span>
                </div>
                <div className="quick-list">
                  {recentSugs.map((x) => {
                    const c = catMap.get(x.categoryId);
                    const acc = accMap.get(x.accountId);
                    return (
                      <div key={`rec:${x.note}:${x.categoryId}`} className="quick-item">
                        <LongPressButton
                          className="quick-item-tap"
                          onClick={() => { applyNoteSuggestion(x, true); setQuickOpen(false); }}
                          onLongPress={() => sugActions(x)}
                          aria-label={`${x.note}，${formatMoney(x.amountMinor, x.currency)}，${c?.name ?? ''}`}
                        >
                          <span className="cat-icon sm" style={{ ['--c' as string]: c?.color ?? '#8E8E93' }}>
                            <CatIcon icon={c?.icon ?? '🕘'} size={17} />
                          </span>
                          <span className="quick-item-main">
                            <strong>{x.note}</strong>
                            <span className="quick-item-meta">
                              {c?.name ?? '未分類'}{acc ? ` · ${acc.name}` : ''}
                            </span>
                          </span>
                          <span className="quick-item-amt num">{formatMoney(x.amountMinor, x.currency)}</span>
                        </LongPressButton>
                        <button
                          type="button"
                          className="quick-item-act"
                          title={`釘選「${x.note}」`}
                          aria-label={`釘選「${x.note}」`}
                          onClick={() => void pinTransaction({
                            type: pinType ?? 'expense', note: x.note, amountMinor: x.amountMinor, currency: x.currency,
                            categoryId: x.categoryId, accountId: x.accountId, tagIds: x.tagIds,
                          }).then(
                            () => useUI.getState().showSnack({ text: `已釘選「${x.note}」` }),
                            (e: Error) => useUI.getState().showSnack({ text: e.message }),
                          )}
                        >
                          <Icon name="pin" size={15} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}
          </div>
        )}
      </Sheet>

      <AccountPicker open={picker === 'account'} onClose={() => setPicker(null)} accounts={accounts} value={accountId}
        title={mode === 'transfer' ? '轉出帳戶' : mode === 'receivable' ? '從哪個帳戶借出' : mode === 'payable' ? '存入哪個帳戶' : '選擇帳戶'} onPick={(id) => { accTouched.current = true; setAccountId(id); if (!editing) setFxRate(''); }} />
      <AccountPicker open={picker === 'toAccount'} onClose={() => setPicker(null)} accounts={accounts} value={toAccountId}
        title="轉入帳戶" exclude={accountId} onPick={(id) => { setToAccountId(id); setFxRate(''); setToAmount(null); }} />
      <CurrencyPicker open={picker === 'currency'} onClose={() => setPicker(null)} value={txCurrency} onPick={(c) => { setCurrency(c); setFxRate(''); }} />
      <DurablePicker open={picker === 'durable'} onClose={() => setPicker(null)} value={durableYears} custom={durableCustom}
        onPick={(y) => setDurableYears(y)} onCustom={() => setLifeOpen(true)} />
      <LifeSpanSheet open={lifeOpen} initialYears={durableCustom || durableYears} onClose={() => setLifeOpen(false)} onConfirm={(y) => { setDurableCustom(y); setDurableYears(y); }} />
      <SplitSheet open={picker === 'split'} onClose={() => setPicker(null)} value={split} onChange={setSplit}
        totalMinor={value && value.gt(0) ? toMinor(value, txCurrency) : 0} currency={txCurrency} editing={!!editTxId} />
      <TagPicker open={picker === 'tags'} onClose={() => setPicker(null)} tags={tags} value={tagIds} onChange={setTagIds} />
      <ProjectPicker open={picker === 'project'} onClose={() => setPicker(null)} projects={projects} value={projectId} onPick={setProjectId} />
      <DatePickerSheet open={picker === 'date'} onClose={() => setPicker(null)} value={date} onPick={setDate} />
      <TimePickerSheet open={picker === 'time'} onClose={() => setPicker(null)} value={time} onPick={setTime} />
      <Sheet open={!!viewer} onClose={() => { if (viewer) URL.revokeObjectURL(viewer); setViewer(null); }} title="收據" full>
        {viewer && <img src={viewer} alt="收據照片" style={{ width: '100%', borderRadius: 12 }} />}
      </Sheet>
    </>,
    document.body,
  );
}


/**
 * 支援長按（約 0.45 秒）的按鈕：長按成立後放開不會再觸發點擊，手指移動超過 8px 視為捲動、取消長按。
 */
function LongPressButton({ children, onClick, onLongPress, ...rest }: Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'onClick'> & {
  onClick: () => void;
  onLongPress: () => void;
}) {
  const timer = useRef<number | undefined>(undefined);
  const fired = useRef(false);
  const start = useRef<{ x: number; y: number } | null>(null);
  const clear = useCallback(() => { window.clearTimeout(timer.current); timer.current = undefined; }, []);
  useEffect(() => clear, [clear]);
  return (
    <button
      type="button"
      {...rest}
      onPointerDown={(e) => {
        fired.current = false;
        start.current = { x: e.clientX, y: e.clientY };
        clear();
        timer.current = window.setTimeout(() => { fired.current = true; navigator.vibrate?.(12); onLongPress(); }, 450);
      }}
      onPointerMove={(e) => { if (start.current && Math.hypot(e.clientX - start.current.x, e.clientY - start.current.y) > 8) clear(); }}
      onPointerUp={clear} onPointerLeave={clear} onPointerCancel={clear}
      onContextMenu={(e) => e.preventDefault()}
      onClick={() => { if (fired.current) { fired.current = false; return; } onClick(); }}
    >
      {children}
    </button>
  );
}
