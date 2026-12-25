/**
 * 記帳畫布的自動分類規則、備註聯想與釘選常用項目管理。
 */
import { useEffect, useMemo, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import type { Account, Category, Tag } from '@/db/types';
import { findPinned, listPinned, pinTransaction, touchPinned, unpin } from '@/db/repo/pinned';
import { fromMinor } from '@/domain/money';
import type { NoteSuggestion } from '@/domain/notesuggest';
import { recentNoteSuggestions, suggestAccount, suggestCategory, type CategorySuggestion } from '@/services/autocat';
import { useSettings } from '@/stores/settings';
import { useUI, type AddMode } from '@/stores/ui';

export function useAddSuggestions({
  editing,
  mode,
  kind,
  note,
  time,
  expr,
  txCurrency,
  categoryId,
  accountId,
  amountMinor,
  tagIds,
  projectId,
  skipBudget,
  quickOpen,
  inboxId,
  accMap,
  catMap,
  tagMap,
  catTouched,
  accTouched,
  catPickedByKind,
  setAccountId,
  setCatByKind,
  setMainOpen,
  setCatPicking,
  setTagIds,
  setExpr,
  setNote,
  setQuickOpen,
}: {
  editing: boolean;
  mode: AddMode;
  kind: 'expense' | 'income';
  note: string;
  time?: string;
  expr: string;
  txCurrency: string;
  categoryId: string;
  accountId: string;
  amountMinor: number;
  tagIds: string[];
  projectId: string;
  skipBudget: boolean;
  quickOpen: boolean;
  inboxId?: string;
  accMap: Map<string, Account>;
  catMap: Map<string, Category>;
  tagMap: Map<string, Tag>;
  catTouched: MutableRefObject<boolean>;
  accTouched: MutableRefObject<boolean>;
  catPickedByKind: MutableRefObject<{ expense: boolean; income: boolean }>;
  setAccountId: Dispatch<SetStateAction<string>>;
  setCatByKind: Dispatch<SetStateAction<{ expense: string; income: string }>>;
  setMainOpen: Dispatch<SetStateAction<string>>;
  setCatPicking: Dispatch<SetStateAction<boolean>>;
  setTagIds: Dispatch<SetStateAction<string[]>>;
  setExpr: Dispatch<SetStateAction<string>>;
  setNote: Dispatch<SetStateAction<string>>;
  setQuickOpen: Dispatch<SetStateAction<boolean>>;
}) {
  const [autoCat, setAutoCat] = useState<(CategorySuggestion & { prev: string }) | null>(null);
  const [noteSugs, setNoteSugs] = useState<NoteSuggestion[]>([]);
  const [quickSugs, setQuickSugs] = useState<NoteSuggestion[]>([]);
  const pinsLive = useLiveQuery(() => listPinned(), []);
  const pins = useMemo(() => pinsLive ?? [], [pinsLive]);

  // ── 自動分類與帳戶規則：備註停止輸入 300ms 後查詢 ──
  useEffect(() => {
    if (editing || (mode !== 'expense' && mode !== 'income')) return;
    const text = note.trim();
    if (text.length < 2) return;
    let alive = true;
    const timeMatch = time?.match(/^(\d{1,2}):\d{2}$/);
    const parsedHour = timeMatch ? Number(timeMatch[1]) : Number.NaN;
    const hour = Number.isInteger(parsedHour) && parsedHour >= 0 && parsedHour <= 23 ? parsedHour : new Date().getHours();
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
        if ((!inboxId || useSettings.getState().inbox.aiAutoParse)
          && (!finalSug || !finalSug.categoryId || finalSug.categoryId === 'exp-other_exp' || finalSug.categoryId === 'inc-other_inc')) {
          const { aiCategorizeNotes } = await import('@/services/ai');
          const candidates = [...catMap.values()].filter((c) => c.kind === kind && !c.archived && !c.deletedAt && !c.system && c.name !== '其他');
          const res = await aiCategorizeNotes([text], candidates.map((c) => c.name), kind, hour);
          const aiName = res.get(0);
          const aiCat = aiName ? candidates.find((c) => c.name === aiName) : undefined;
          if (aiCat && alive && !catTouched.current) finalSug = { categoryId: aiCat.id, tagIds: [], source: 'memory' };
        }
        if (!alive || !finalSug || catTouched.current || !catMap.has(finalSug.categoryId)) return;
        const c = catMap.get(finalSug.categoryId)!;
        if (c.kind !== kind) return;
        let prevCat = '';
        setCatByKind((cur) => {
          prevCat = cur[kind];
          return { ...cur, [kind]: finalSug!.categoryId };
        });
        if (prevCat && prevCat !== finalSug!.categoryId) {
          setAutoCat({ ...finalSug!, prev: prevCat });
        }
        setMainOpen(c.parentId || c.id);
        catPickedByKind.current[kind] = true;
        setCatPicking(false);
        if (finalSug.tagIds.length) setTagIds((ids) => [...new Set([...ids, ...finalSug!.tagIds.filter((x) => tagMap.has(x))])]);
      }).catch(() => undefined);
    }, 300);
    return () => { alive = false; clearTimeout(t); };
  }, [note, mode, time]); // eslint-disable-line react-hooks/exhaustive-deps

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
    if (c && c.kind === kind && !c.archived) {
      setCatByKind((cur) => ({ ...cur, [c.kind]: c.id }));
      setMainOpen(c.parentId || c.id);
      catPickedByKind.current[kind] = true;
      setCatPicking(false);
    }
    const acc = accMap.get(sg.accountId);
    if (acc && !acc.archived && acc.currency === txCurrency) setAccountId(acc.id);
    if (overwriteAmount || !expr) setExpr(fromMinor(sg.amountMinor, sg.currency).toString());
    setNote(sg.note);
    if (sg.pinnedId) void touchPinned(sg.pinnedId);
    if (sg.tagIds.length) setTagIds((ids) => [...new Set([...ids, ...sg.tagIds.filter((x) => tagMap.has(x))])]);
    navigator.vibrate?.(8);
  };

  const pinType = mode === 'expense' || mode === 'income' ? mode : null;
  const pinName = note.trim() || catMap.get(categoryId)?.name || '';
  const curPin = pinType ? findPinned(pins, { type: pinType, note: pinName, currency: txCurrency }) : undefined;
  const canPin = !!pinType && !!pinName && amountMinor > 0 && !!categoryId && !!accountId;
  const pinChanged = !!curPin && (curPin.payload.amountMinor !== amountMinor || curPin.payload.categoryId !== categoryId || curPin.payload.accountId !== accountId);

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
      mode, amount: expr || (amountMinor > 0 ? fromMinor(amountMinor, txCurrency).toString() : undefined),
      currency: txCurrency, categoryId: categoryId || undefined, accountId: accountId || undefined,
      note, tagIds, projectId: projectId || undefined, skipBudget,
    });
    useUI.getState().showSnack({ text: '已複製為新的一筆，可直接調整並儲存' });
  };

  const sugActions = (x: NoteSuggestion) => useUI.getState().showActions(x.note, x.pinnedId
    ? [{ label: '取消釘選', icon: '📌', onSelect: () => void unpin(x.pinnedId!).then(() => useUI.getState().showSnack({ text: `已取消釘選「${x.note}」` })) }]
    : [{ label: '釘選這個常用項目', icon: '📌', onSelect: () => void pinTransaction({ type: pinType ?? 'expense', note: x.note, amountMinor: x.amountMinor, currency: x.currency, categoryId: x.categoryId, accountId: x.accountId, tagIds: x.tagIds })
        .then(() => useUI.getState().showSnack({ text: `已釘選「${x.note}」` }), (e: Error) => useUI.getState().showSnack({ text: e.message })) }]);

  return {
    autoCat,
    setAutoCat,
    noteSugs,
    pins,
    pinnedSugs,
    recentSugs,
    pinType,
    pinName,
    curPin,
    canPin,
    pinChanged,
    applyNoteSuggestion,
    doPin,
    duplicateAsNew,
    sugActions,
  };
}
