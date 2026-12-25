/**
 * 記帳畫布（全螢幕 100dvh）：支出／收入／轉帳／應收／應付／餘額調整。
 * - 從底部靈動島「＋」位置平滑展開淡入全螢幕，關閉時平滑收合回去
 * - 自訂計算機鍵盤（四則運算，decimal 精確計算）
 * - 兩層分類、帳戶、日期時間、備註（語音輸入）、標籤、專案、收據照片、外幣與匯率
 * - 再記一筆（連續模式）、常用範本、複製上一筆
 * - 新增與編輯共用；儲存後提供「復原」
 * - 自動分類：輸入備註時依「自動分類規則」與過去的記帳（商家記憶）帶入分類；手動選過分類就不再自動改
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '@/db/schema';
import { deleteTransactions, deleteTransfers, lastTransaction, restoreTransactions, restoreTransfers } from '@/db/repo/ledger';
import { buildTree } from '@/db/repo/categories';
import { evaluate, hasOperator, pressKey } from '@/domain/calc-expr';
import { addThousands, convertMinor, currencyInfo, formatMoney, fromMinor, toMinor } from '@/domain/money';
import { todayKey } from '@/domain/period';
import { getRate } from '@/services/fx';
import { useAccounts, useCategories, useProjects, useTags } from '@/app/hooks';
import { useSettings } from '@/stores/settings';
import { askConfirm, snackUndo, useUI, type AddMode } from '@/stores/ui';
import { deleteWarning, withTransferBase } from '../ledger/deleteGuard';
import { Segmented } from '@/ui/controls';
import { Icon } from '@/ui/Icon';
import { Keypad } from './Keypad';
import { type SplitState } from './SplitSheet';
import { haptic } from '@/services/haptics';
import type { ResolvedDraft } from '@/services/quickentry';
import { QuickEntry } from './QuickEntry';
import { AddQuickSheet } from './AddQuickSheet';
import { useAddAttachments } from './useAddAttachments';
import { useAddScreenTransition } from './useAddScreenTransition';
import { useAddSuggestions } from './useAddSuggestions';
import { isLoanMode, loadAddEditData, nowTime, submitAddEntry, type AddEditOrigin, type Picker } from './addSheetSubmit';
import { AddAdvancedList, AddAmountDisplay, AddCategoryPicker, AddFxFields, AddLoanSection, AddMetaRow, AddSheetHeader, AddSheetPickers } from './AddSheetSections';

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
  const [time, setTime] = useState(nowTime);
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
  const [split, setSplit] = useState<SplitState>({ mode: 'equal', people: [] });
  /** 應收／應付：對象、是否同時動到帳戶（借出／借入）、以及從記一筆直接還款／收款 */
  const [personName, setPersonName] = useState('');
  const [loanSettle, setLoanSettle] = useState(false);
  const [settleDebtId, setSettleDebtId] = useState('');
  const openDebtsLive = useLiveQuery(() => db.debts.filter((d) => !d.deletedAt && !d.settled).toArray(), []);
  const sortedOpenDebts = useMemo(() => [...(openDebtsLive ?? [])].sort((a, b) => (a.date < b.date ? 1 : -1)), [openDebtsLive]);
  const personMap = useMemo(() => new Map(people.map((p) => [p.id, p])), [people]);
  const selectedDebt = useMemo(() => sortedOpenDebts.find((d) => d.id === settleDebtId), [sortedOpenDebts, settleDebtId]);
  /** 編輯「餘額調整」時記住原本的帳戶與差額，用來還原調整前的基準餘額 */
  const [editAdjust, setEditAdjust] = useState<{ accountId: string; deltaMinor: number } | null>(null);
  const [picker, setPicker] = useState<Picker>(null);
  const [busy, setBusy] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [quickOpen, setQuickOpen] = useState(false);
  const [catPicking, setCatPicking] = useState(!editing && !prefill?.categoryId);
  const screenRef = useRef<HTMLDivElement>(null);
  const requestCloseRef = useRef<() => void>(() => {});
  /** 使用者是否已手動選過分類（是的話不再自動分類） */
  const catTouched = useRef(!!prefill?.categoryId);
  const accTouched = useRef(!!prefill?.accountId);
  const catPickedByKind = useRef<{ expense: boolean; income: boolean }>({
    expense: !!(editing || prefill?.categoryId),
    income: !!(editing || prefill?.categoryId),
  });
  const saved = useRef(false);
  const editOriginRef = useRef<AddEditOrigin | null>(null);
  const subRowRef = useRef<HTMLDivElement>(null);
  const attachments = useAddAttachments(saved);
  const { atts, viewer, hasFresh, loadExistingAttachments, onPhoto, openViewer, closeViewer, removeAttachment, discardUnsaved, clearForReset, releaseOnClose } = attachments;
  const { mounted, phase, origin } = useAddScreenTransition(open, screenRef, requestCloseRef, releaseOnClose);

  const kind = mode === 'income' ? 'income' : 'expense';
  const tree = useMemo(() => buildTree(allCats, kind), [allCats, kind]);
  const categoryId = catByKind[kind];
  const loan = isLoanMode(mode);
  const loanViaAccount = !loan || accountId !== '__none__';
  const account = accountId === '__none__' ? undefined : accMap.get(accountId);
  const toAccount = accMap.get(toAccountId);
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
    if (curProj?.currency && curProj.currency !== settings.baseCurrency) setCurrency(curProj.currency);
  }, [editing, prefill?.currency, projectId, settings.travelModeProjectId, projMap, currency, settings.baseCurrency]);

  useEffect(() => {
    if (!allCats.length || editing) return;
    const resolve = (raw?: string): string => {
      if (!raw) return '';
      if (catMap.has(raw)) return raw;
      for (const p of ['exp-', 'inc-']) if (catMap.has(p + raw)) return p + raw;
      return (allCats.find((c) => c.name === raw && !c.parentId) ?? allCats.find((c) => c.name === raw))?.id ?? '';
    };
    const fromPrefill = resolve(prefill?.categoryId);
    const firstOf = (k: 'expense' | 'income') => buildTree(allCats, k)[0]?.main.id ?? '';
    const pk = fromPrefill ? catMap.get(fromPrefill)!.kind : null;
    setCatByKind({ expense: pk === 'expense' ? fromPrefill : firstOf('expense'), income: pk === 'income' ? fromPrefill : firstOf('income') });
    if (pk && !prefill?.mode) setMode(pk);
    setMainOpen(fromPrefill ? catMap.get(fromPrefill)!.parentId || fromPrefill : firstOf(pk ?? (prefill?.mode === 'income' ? 'income' : 'expense')));
  }, [allCats.length]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!editing || !open) return;
    let alive = true;
    (async () => {
      const data = await loadAddEditData(editTxId, editTransferId);
      if (!alive) return;
      if (!data) { onClose(); return; }
      if (data.kind === 'tx') {
        if (data.origin) editOriginRef.current = data.origin;
        setLinkedLock(data.linkedLock ?? null);
        if (data.editMeta) setEditMeta(data.editMeta);
        if (data.editAdjust) setEditAdjust(data.editAdjust);
        if (data.catUpdate) {
          const { kind: k, categoryId: cid, mainOpen: mo } = data.catUpdate;
          setCatByKind((c) => ({ ...c, [k]: cid }));
          setMainOpen(mo);
        }
        if (data.currency !== undefined) setCurrency(data.currency);
        if (data.skipBudget !== undefined) setSkipBudget(data.skipBudget);
        if (data.durableLinked !== undefined) setDurableLinked(data.durableLinked);
        if (data.durableYears !== undefined) setDurableYears(data.durableYears);
        if (data.durableCustom !== undefined) setDurableCustom(data.durableCustom);
        if (data.attachmentIds) {
          await loadExistingAttachments(data.attachmentIds, () => alive);
          if (!alive) return;
        }
        if (data.split) setSplit(data.split);
      } else {
        if (data.toAccountId !== undefined) setToAccountId(data.toAccountId);
        if (data.toAmount !== undefined) setToAmount(data.toAmount);
        if (data.fee !== undefined) setFee(data.fee);
      }
      setMode(data.mode);
      setAccountId(data.accountId);
      setExpr(data.expr);
      setFxRate(data.fxRate);
      setDate(data.date);
      setTime(data.time);
      setNote(data.note);
      setTagIds(data.tagIds);
      setProjectId(data.projectId);
      setLoaded(true);
    })();
    return () => { alive = false; };
  }, [editing, open]); // eslint-disable-line react-hooks/exhaustive-deps

  // 外幣：自動帶入匯率（帳目幣別 → 帳戶幣別；或轉帳 轉出帳戶 → 轉入帳戶）
  const rateFrom = mode === 'transfer' ? account?.currency : txCurrency;
  const rateTo = mode === 'transfer' ? toAccount?.currency : account?.currency;
  const needRate = !loan && !!rateFrom && !!rateTo && rateFrom !== rateTo;
  useEffect(() => {
    if (!needRate || !loaded || (editing && fxRate)) return;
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
    clearForReset();
    setExpr(''); setNote(''); setFee(''); setToAmount(null); setPersonName(''); setSettleDebtId(''); setDurableYears(0); setDurableCustom(0); setDurableLinked(false); setSkipBudget(false);
    setTime(nowTime());
  };

  const dirty = !saved.current && (expr !== '' || note !== '' || hasFresh);
  const confirmClose = () => !dirty || askConfirm({
    title: editing ? '放棄修改？' : '放棄這筆記帳？',
    message: editing ? '已修改的內容尚未儲存，確定要放棄變更？' : '已輸入的內容還沒儲存，離開後就不會保留。',
    confirmText: '放棄',
    cancelText: '繼續編輯',
    danger: true,
  });
  const handleClose = () => {
    discardUnsaved();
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

  const {
    autoCat, setAutoCat, noteSugs, pins, pinnedSugs, recentSugs, pinType, pinName,
    curPin, canPin, pinChanged, applyNoteSuggestion, doPin, duplicateAsNew, sugActions,
  } = useAddSuggestions({
    editing, mode, kind, note, time, expr, txCurrency, categoryId, accountId, amountMinor,
    tagIds, projectId, skipBudget, quickOpen, inboxId: prefill?.inboxId, accMap, catMap,
    tagMap, catTouched, accTouched, catPickedByKind, setAccountId, setCatByKind,
    setMainOpen, setCatPicking, setTagIds, setExpr, setNote, setQuickOpen,
  });

  const submit = useCallback(async () => {
    if (busy) return;
    if (hasOperator(expr)) {
      const v = evaluate(expr);
      if (!v) { useUI.getState().showSnack({ text: '運算式有誤' }); return; }
      setExpr(v.toDecimalPlaces(exp).toString());
      return;
    }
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
      const { created, notify } = await submitAddEntry({
        v, mode, loan, loanViaAccount, loanSettle, selectedDebt, personMap, personName,
        account, toAccount, txCurrency, needRate, fxRate, toAmount, computedToAmount, fee,
        date, ts, note, tagIds, projectId, attachmentIds: atts.map((a) => a.id), categoryId,
        skipBudget, split, catMap, durableYears, durableLinked, editing, editTxId, editTransferId,
        linkedLock, editOrigin: editOriginRef.current, prefill, baseCurrency: settings.baseCurrency,
        autoCat, adjustBaseline,
      });
      if (created) {
        notify();
        if (!editing) setSplit({ mode: split.mode, people: [] });
      }
      if (account) settings.set('lastAccountId', account.id);
      if (prefill?.inboxId && !editing) {
        void import('@/services/inbox').then((m) => m.finishInboxItem(prefill.inboxId!, {
          card: prefill.inboxCard, accountId: account?.id, rawKeyword: prefill.merchant || prefill.note,
          note: note.trim(), categoryId, kind: mode === 'income' ? 'income' : mode === 'expense' ? 'expense' : undefined,
        })).catch(() => useUI.getState().showSnack({ text: '帳目已儲存，通知尚未清除；重新整理後可重試，不會重複入帳' }));
      }
      if (!editing && settings.continuousAdd && !prefill?.inboxId) {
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
  }, [busy, expr, exp, account, toAccount, mode, loan, loanViaAccount, loanSettle, selectedDebt, personMap, personName, date, time, note, tagIds, projectId, atts, categoryId, txCurrency, fxRate, fee, toAmount, computedToAmount, needRate, editTxId, editTransferId, editing, linkedLock, settings, split, catMap, editAdjust, durableYears, durableLinked, skipBudget, autoCat, prefill]); // eslint-disable-line react-hooks/exhaustive-deps

  // 選取的子分類自動捲到可見位置
  useEffect(() => {
    const row = subRowRef.current;
    const el = row?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (row && el) row.scrollTo?.({ left: el.offsetLeft - row.clientWidth / 2 + el.clientWidth / 2, behavior: 'smooth' });
  }, [categoryId, mainOpen]);

  const copyLast = async () => {
    const t = await lastTransaction();
    if (!t) { useUI.getState().showSnack({ text: '還沒有上一筆' }); return; }
    catTouched.current = true;
    const nextMode = t.type === 'transfer_fee' ? 'expense' : t.type;
    setMode(nextMode);
    if (nextMode === 'expense' || nextMode === 'income') {
      setCatByKind((s) => ({ ...s, [nextMode]: t.categoryId }));
      catPickedByKind.current[nextMode] = true;
    }
    const c = catMap.get(t.categoryId);
    setMainOpen(c?.parentId || t.categoryId);
    setCatPicking(false); setAccountId(t.accountId); setCurrency(t.currency);
    setExpr(fromMinor(t.amountMinor, t.currency).toString()); setNote(t.note); setTagIds(t.tagIds); setPicker(null);
  };

  const applyDraft = (d: ResolvedDraft) => {
    setMode(d.kind); setExpr(String(d.amount)); setDate(d.date);
    if (accMap.has(d.accountId)) setAccountId(d.accountId);
    if (d.kind === 'transfer' && d.toAccountId) setToAccountId(d.toAccountId);
    setCurrency(d.currency && d.currency !== accMap.get(d.accountId)?.currency ? d.currency : '');
    setFxRate('');
    if (d.categoryId && catMap.has(d.categoryId)) {
      const c = catMap.get(d.categoryId)!;
      catTouched.current = true; setAutoCat(null); setCatByKind((s) => ({ ...s, [c.kind]: c.id }));
      setMainOpen(c.parentId || c.id); catPickedByKind.current[c.kind] = true; setCatPicking(false);
    }
    setNote(d.note);
    if (d.tagIds.length) setTagIds((ids) => [...new Set([...ids, ...d.tagIds.filter((x) => tagMap.has(x))])]);
  };

  // ── 畫面衍生值 ──
  const display = (() => {
    if (!expr) return '0';
    const v = evaluate(expr);
    if (!hasOperator(expr) && v) { const [i, f] = expr.split('.'); return addThousands(i) + (f !== undefined ? `.${f}` : ''); }
    return v ? addThousands(v.toDecimalPlaces(exp).toFixed()) : '—';
  })();
  const amountColor = mode === 'income' ? 'var(--cf-in)' : mode === 'expense' ? 'var(--cf-out)' : 'var(--text)';
  const dateLabel = date === todayKey() ? '今天' : `${Number(date.slice(5, 7))}/${Number(date.slice(8))}`;
  const selCat = catMap.get(categoryId);
  const mainTree = tree.find((t) => t.main.id === mainOpen);
  const adjustDiff = mode === 'adjust' && account && value ? toMinor(value, account.currency) - adjustBaseline(account) : null;
  const title = editing ? '編輯' : '記一筆';
  const advCount = (tagIds.length > 0 ? 1 : 0) + (projectId ? 1 : 0) + (mode === 'expense' && durableYears > 0 ? 1 : 0)
    + (mode === 'expense' && skipBudget ? 1 : 0) + (mode === 'expense' && !editing && split.people.length > 0 ? 1 : 0) + (atts.length > 0 ? 1 : 0);
  const showAdvanced = moreOpen && (mode === 'expense' || mode === 'income');

  if (!mounted) return null;

  return createPortal(
    <>
      <div
        ref={screenRef}
        className={`add-screen${phase === 'open' ? ' open' : phase === 'closing' ? ' closing' : ''}`}
        style={origin ? { ['--add-ox' as string]: origin.x, ['--add-oy' as string]: origin.y } : undefined}
        role="dialog" aria-modal="true" tabIndex={-1} aria-label={title}
      >
        <div className="add-shell">
          <AddSheetHeader
            mode={mode} editing={editing} editTransferId={editTransferId} editTxId={editTxId}
            linkedLock={linkedLock} hasQuickHighlight={pins.length > 0 || !!curPin}
            onClose={requestClose}
            onModeChange={(next) => {
              setMode(next);
              if (next === 'transfer' && !toAccountId) { const other = accounts.find((a) => a.id !== accountId); if (other) setToAccountId(other.id); }
              if (next === 'adjust') setExpr('');
              if (next !== 'expense' && next !== 'income') setMoreOpen(false);
              if (next === 'expense' || next === 'income') { const c = catMap.get(catByKind[next]); setMainOpen(c?.parentId || c?.id || ''); setCatPicking(!catPickedByKind.current[next]); }
            }}
            onOpenQuick={() => setQuickOpen(true)}
            onDelete={() => void handleDelete()}
          />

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
                    onChange={(m) => { if (m === 'settle') setLoanSettle(true); else { setLoanSettle(false); setSettleDebtId(''); setMode(m as AddMode); } }}
                    ariaLabel="借貸方向"
                    options={[{ value: 'receivable', label: '借出' }, { value: 'payable', label: '借入' }, { value: 'settle', label: sortedOpenDebts.length ? `還款／收款 (${sortedOpenDebts.length})` : '還款／收款' }]}
                  />
                </div>
              )}

              <AddAmountDisplay
                mode={mode} loan={loan} loanSettle={loanSettle} loanViaAccount={loanViaAccount}
                selectedDebt={selectedDebt} account={account} txCurrency={txCurrency}
                expr={expr} display={display} amountColor={amountColor} adjustDiff={adjustDiff}
                editTxId={editTxId} adjustBaseline={adjustBaseline}
                onClickContainer={() => { if (moreOpen) setMoreOpen(false); }}
                onOpenCurrency={() => setPicker('currency')}
              />

              {needRate && mode !== 'adjust' && (
                <AddFxFields
                  mode={mode} rateFrom={rateFrom} rateTo={rateTo} fxRate={fxRate} onFxRateChange={setFxRate}
                  toAmount={toAmount} computedToAmount={computedToAmount} onToAmountChange={setToAmount}
                  hasValue={!!value} account={account} amountMinor={amountMinor} txCurrency={txCurrency}
                />
              )}

              {(mode === 'expense' || mode === 'income') && (
                <AddCategoryPicker
                  tree={tree} mainTree={mainTree} catPicking={catPicking} selCat={selCat}
                  categoryId={categoryId} subRowRef={subRowRef}
                  onPickMain={(main, hasSubs) => {
                    catTouched.current = true; catPickedByKind.current[kind] = true;
                    setAutoCat(null); setCatByKind((s) => ({ ...s, [kind]: main.id })); setMainOpen(main.id);
                    if (hasSubs) setCatPicking(false);
                  }}
                  onPickSub={(id) => { catTouched.current = true; setAutoCat(null); setCatByKind((s) => ({ ...s, [kind]: id })); }}
                  onRepickMain={() => setCatPicking(true)}
                />
              )}

              {loan && (
                <AddLoanSection
                  mode={mode} loanSettle={loanSettle} loanViaAccount={loanViaAccount} sortedOpenDebts={sortedOpenDebts}
                  settleDebtId={settleDebtId} selectedDebt={selectedDebt} personMap={personMap} people={people}
                  personName={personName} accMap={accMap}
                  onSelectDebt={(d, who, theyOwe) => {
                    setSettleDebtId(d.id); setExpr(fromMinor(d.amountMinor, d.currency).toString());
                    setCurrency(d.currency); setNote(`${theyOwe ? '收回' : '還給'} ${who}${d.note ? `：${d.note}` : ''}`);
                  }}
                  onPersonNameChange={setPersonName}
                  onMatchAccount={setAccountId}
                />
              )}

              <AddMetaRow
                mode={mode} loan={loan} loanViaAccount={loanViaAccount} accountsCount={accounts.length}
                account={account} toAccount={toAccount} date={date} dateLabel={dateLabel} time={time}
                fee={fee} showAdvanced={showAdvanced} advCount={advCount}
                onCreateAccount={() => { onClose(); window.dispatchEvent(new CustomEvent('aster:goto', { detail: '/accounts' })); }}
                onOpenPicker={setPicker} onFeeChange={setFee} onToggleMore={() => setMoreOpen((v) => !v)}
              />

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
                      catTouched.current = true; setCatByKind((c) => ({ ...c, [kind]: autoCat.prev }));
                      const p = catMap.get(autoCat.prev); if (p) setMainOpen(p.parentId || p.id); setAutoCat(null);
                    }}>🪄 自動分類 ✕</button>
                )}
              </div>
              {!editing && note.trim().length > 0 && noteSugs.length > 0 && (
                <div className="sub-row" aria-label="備註聯想" style={{ marginTop: 4 }}>
                  {noteSugs.slice(0, 3).map((x) => {
                    const c = catMap.get(x.categoryId);
                    return (
                      <button type="button" key={`inline-${x.pinnedId ?? 'r'}:${x.note}`} className="pill" onClick={() => applyNoteSuggestion(x)}>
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
                      <button type="button" aria-label="移除照片" onClick={() => removeAttachment(a)}><Icon name="close" /></button>
                    </div>
                  ))}
                </div>
              )}
            </div>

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
                <AddAdvancedList
                  mode={mode} editing={editing} linkedLock={linkedLock} tagIds={tagIds} tagMap={tagMap}
                  projects={projects} projectId={projectId} projMap={projMap} split={split}
                  durableYears={durableYears} attCount={atts.length} skipBudget={skipBudget} editMeta={editMeta}
                  onOpenPicker={setPicker} onPhoto={onPhoto} onSkipBudgetChange={setSkipBudget}
                  onCopyLast={() => { void copyLast(); setMoreOpen(false); }}
                />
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

      <AddQuickSheet
        open={quickOpen} onClose={() => setQuickOpen(false)} pinType={pinType} hasCurPin={!!curPin} pinChanged={pinChanged}
        pinName={pinName} canPin={canPin} categoryId={categoryId} account={account} amountMinor={amountMinor}
        txCurrency={txCurrency} editing={editing} catMap={catMap} accMap={accMap} pinnedSugs={pinnedSugs} recentSugs={recentSugs}
        onDoPin={() => void doPin()} onDuplicateAsNew={duplicateAsNew}
        onApplySuggestion={(x) => applyNoteSuggestion(x, true)} onLongPressSuggestion={sugActions}
      />

      <AddSheetPickers
        picker={picker} closePicker={() => setPicker(null)} accounts={accounts} accountId={accountId} toAccountId={toAccountId}
        loan={loan} mode={mode} txCurrency={txCurrency} durableYears={durableYears} durableCustom={durableCustom}
        lifeOpen={lifeOpen} split={split} splitTotalMinor={value && value.gt(0) ? toMinor(value, txCurrency) : 0}
        editing={editing} editTxId={editTxId} tags={tags} tagIds={tagIds} projects={projects} projectId={projectId}
        date={date} time={time} viewer={viewer}
        onPickAccount={(id) => { accTouched.current = true; setAccountId(id); if (!editing) setFxRate(''); }}
        onPickToAccount={(id) => { setToAccountId(id); setFxRate(''); setToAmount(null); }}
        onPickCurrency={(c) => { setCurrency(c); setFxRate(''); }}
        onPickDurable={setDurableYears}
        onOpenLife={() => setLifeOpen(true)}
        onCloseLife={() => setLifeOpen(false)}
        onConfirmLife={(y) => { setDurableCustom(y); setDurableYears(y); }}
        onChangeSplit={setSplit}
        onChangeTags={setTagIds}
        onPickProject={setProjectId}
        onPickDate={setDate}
        onPickTime={setTime}
        onCloseViewer={closeViewer}
      />
    </>,
    document.body,
  );
}
