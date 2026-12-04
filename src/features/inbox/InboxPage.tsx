/**
 * 自動記帳收件匣：
 * ① 預計扣款：週期帳目的待確認 + 看起來是固定扣款、預計日到了的項目
 * ② 待確認：捷徑送來的交易、通知、Siri 一句話 → 一鍵記帳、編輯後記帳、略過
 * （iPhone 捷徑設定已獨立至「設定」→「加入 iPhone 捷徑」）
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { useNavigate } from 'react-router-dom';
import { categoryLabel, useAccounts, useCategories } from '@/app/hooks';
import { db } from '@/db/schema';
import type { FeedbackField } from '@/db/types';
import { formatMoney, fromMinor, toMinor } from '@/domain/money';
import { shortDate } from '@/domain/nlp';
import { todayKey } from '@/domain/period';
import { deleteTransactions, deleteTransfers } from '@/db/repo/ledger';
import { unsettleDebt } from '@/db/repo/plan';
import {
  ackInbox, bookInboxEntries, clearInboxBookingReceipt, confirmInboxEntry, effectiveChannelSource, evaluateInboxAutoBook, getChannelHealthAlerts, getInboxSyncState, getPendingInboxPair, inboxExpiresAt, inboxExpiresSoon, inboxPrefix4, isLineChat, itemEventMs, mergeDuplicate, mergePendingInboxPair, loadInbox, markDuplicates, needsInboxAccountConfirmation, offsetInboxEntryAsRefund, settleInboxEntryWithDebt, skipInboxEntry, SOURCE_LABEL, useInboxCount,
  type ChannelHealthAlert,
  type InboxEntry,
  type MatchedRefundCandidate,
} from '@/services/inbox';
import { INBOX_PENDING_SNAPSHOT, type InboxPendingSnapshot } from '@/services/inboxCount';
import { listInboxHistory } from '@/services/inboxHistory';
import { saveSetting } from '@/db/repo/settings';
import { aiEnabledLocally, aiParseText } from '@/services/ai';
import { fallbackAccount, resolveDraft, travelDraftDefaults, type ResolvedDraft } from '@/services/quickentry';
import { snackUndo, useUI, ask, askInput } from '@/stores/ui';
import { AUTH_ENABLED } from '@/stores/auth';
import { useSettings } from '@/stores/settings';
import { EmptyState, SkeletonRows } from '@/ui/controls';
import { CustomSelect } from '@/ui/form';
import { SwipeRow } from '@/ui/SwipeRow';
import { AiMark, CatIcon, Icon } from '@/ui/Icon';
import { bookForecast, confirmRulePending, loadForecast, registerForecast, skipForecast, skipRulePending, type ForecastData } from '@/services/forecast';
import type { ForecastItem } from '@/domain/forecast';
import { blankRule, RuleEditorSheet, type RuleDraft } from '@/features/settings/RuleEditorSheet';
import { InboxDecisionMeta, ScopeRuleSheet, SplitSkipControl } from './InboxDecisionUI';
import { InboxHistoryPanel } from './InboxHistoryPanel';

const snack = (text: string, duration?: number) => useUI.getState().showSnack({ text, duration });
const noticeClock = new Intl.DateTimeFormat('zh-TW', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const expiryClock = new Intl.DateTimeFormat('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

export default function InboxPage() {
  const navigate = useNavigate();
  const { list: accounts, map: accMap } = useAccounts();
  const { all: categories, map: catMap } = useCategories();
  const count = useInboxCount((s) => s.n);
  const [entries, setEntries] = useState<InboxEntry[] | null>(null);
  const [healthAlerts, setHealthAlerts] = useState<ChannelHealthAlert[]>([]);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState(false);
  const [ruleDraft, setRuleDraft] = useState<RuleDraft | null>(null);
  const [scopeEntry, setScopeEntry] = useState<InboxEntry | null>(null);
  const [tab, setTab] = useState<'pending' | 'history'>('pending');
  const [expandedIds, setExpandedIds] = useState<Set<number>>(() => new Set());
  const [separateIds, setSeparateIds] = useState<Set<number>>(() => new Set());
  const [pairAccounts, setPairAccounts] = useState<Record<number, string>>({});
  const [moreId, setMoreId] = useState<number | null>(null);
  const [fcMoreId, setFcMoreId] = useState<string | null>(null);
  const initialDraftsRef = useRef<Map<number, Array<{ categoryId?: string; accountId?: string; amount?: number }>>>(new Map());
  const today = todayKey();
  const inboxSettings = useSettings((s) => s.inbox);
  const { defaultAccountId } = inboxSettings;
  const baseCurrency = useSettings((s) => s.baseCurrency);
  const travelProjectId = useSettings((s) => s.travelModeProjectId);
  const travelProject = useLiveQuery(() => travelProjectId ? db.projects.get(travelProjectId) : undefined, [travelProjectId]);
  const draftCurrency = (draft: ResolvedDraft) =>
    travelDraftDefaults(draft, travelProject, accMap.get(draft.accountId)?.currency ?? baseCurrency, baseCurrency).currency;
  const accountOptions = accounts
    .filter((a) => !a.archived && !a.deletedAt && a.type !== 'loan' && a.type !== 'brokerage')
    .map((a) => ({ value: a.id, label: a.name }));

  const toggleExpand = (id: number) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const history = useLiveQuery(listInboxHistory, [], []);
  const pendingSnapshot = useLiveQuery(() => db.meta.get(INBOX_PENDING_SNAPSHOT), [])?.value as InboxPendingSnapshot | undefined;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const expiringCount = entries?.filter(({ item }) => inboxExpiresSoon(now, inboxExpiresAt(item))).length ?? 0;
  const expiredCount = pendingSnapshot?.expiredCount ?? 0;
  const expiryLabel = (item: InboxEntry['item']) => {
    const expiry = inboxExpiresAt(item);
    if (expiry === undefined) return null;
    const pastDue = expiry < now;
    return <> · <time className={pastDue || inboxExpiresSoon(now, expiry) ? 'inbox-expiry-soon' : undefined} dateTime={new Date(expiry).toISOString()}>
      {pastDue ? '已到期' : '到期'} {expiryClock.format(expiry)}
    </time></>;
  };

  const updateDraft = (itemId: number, idx: number, patch: { categoryId?: string; accountId?: string }) => {
    setEntries((prev) => prev?.map((entry) => (
      entry.item.id !== itemId ? entry : {
        ...entry,
        drafts: entry.drafts.map((d, di) => {
          if (di !== idx) return d;
          const appliedRuleIds = { ...d.appliedRuleIds };
          if (patch.categoryId && patch.categoryId !== d.categoryId) delete appliedRuleIds.category;
          if (patch.accountId && patch.accountId !== d.accountId) delete appliedRuleIds.account;
          return { ...d, ...patch, appliedRuleIds };
        }),
      }
    )) ?? null);
  };

  // 預計扣款：週期帳目的待確認 + 看起來是固定扣款、預計日到了的項目（本機推算）
  const [fc, setFc] = useState<ForecastData | null>(null);
  const loadFc = useCallback(() => loadForecast().then(setFc, () => setFc({ rules: [], predicted: [] })), []);
  useEffect(() => { void loadFc(); }, [loadFc]);
  const fcRun = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try { await fn(); await loadFc(); } catch (e) { snack((e as Error).message); } finally { setBusy(false); }
  };
  const bookFc = (p: ForecastItem) => fcRun(async () => {
    const id = await bookForecast(p);
    snackUndo(`已記下 ${p.name} ${formatMoney(p.amountMinor, p.currency)}`, async () => { await deleteTransactions([id]); await loadFc(); });
  });
  const editFc = (p: ForecastItem) => useUI.getState().openAdd({
    mode: 'expense', amount: fromMinor(p.amountMinor, p.currency).toString(), date: p.dueDate, accountId: p.accountId, categoryId: p.categoryId, note: p.name,
  });
  const fcCount = (fc?.rules.length ?? 0) + (fc?.predicted.length ?? 0);

  const selfReloadingRef = useRef(false);
  const reload = useCallback(async () => {
    if (!AUTH_ENABLED) {
      setEntries([]);
      setLoadError('');
      return;
    }
    selfReloadingRef.current = true;
    try {
      const loaded = await loadInbox();
      const map = new Map<number, Array<{ categoryId?: string; accountId?: string; amount?: number }>>();
      for (const item of loaded) {
        map.set(item.item.id, item.drafts.map((d) => ({ categoryId: d.categoryId, accountId: d.accountId, amount: d.amount })));
      }
      initialDraftsRef.current = map;
      setEntries(loaded);
      setLoadError('');
      void getChannelHealthAlerts().then(setHealthAlerts).catch(() => undefined);
    } catch (e) {
      const msg = (e as Error)?.message;
      if (msg) {
        setLoadError(msg);
        return;
      }
      const state = await getInboxSyncState().catch(() => ({ lastSyncAt: null, lastError: null }));
      setLoadError(state.lastError || '無法連線到伺服器');
    } finally {
      selfReloadingRef.current = false;
    }
  }, []);
  useEffect(() => {
    if (!selfReloadingRef.current) void reload();
  }, [reload, count]);
  useEffect(() => {
    const onRefresh = () => { void reload(); };
    const onVis = () => { if (document.visibilityState === 'visible') void reload(); };
    window.addEventListener('aster:inbox-refresh', onRefresh);
    window.addEventListener('focus', onRefresh);
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.removeEventListener('aster:inbox-refresh', onRefresh);
      window.removeEventListener('focus', onRefresh);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [reload]);

  const entriesById = new Map(entries?.map((e) => [e.item.id, e]));
  const pairs = new Map<number, NonNullable<ReturnType<typeof getPendingInboxPair>>>();
  const pairedIds = new Set<number>();
  const pairFor = (e: InboxEntry) => getPendingInboxPair(
    e, entriesById.get(e.item.merge_with_id ?? e.dup?.inboxId ?? -1), draftCurrency,
  );
  const pairCandidates = [...(entries ?? [])].sort(
    (a, b) => Number(Boolean(b.item.merge_with_id)) - Number(Boolean(a.item.merge_with_id)) || a.item.id - b.item.id,
  );
  for (const e of pairCandidates) {
    if (!e.item.merge_with_id && (e.dup?.level !== 'strong' || separateIds.has(e.item.id))) continue;
    const pair = pairFor(e);
    if (!pair || pairedIds.has(pair.first.item.id) || pairedIds.has(pair.second.item.id)) continue;
    pairs.set(e.item.id, pair);
    pairedIds.add(pair.first.item.id);
    pairedIds.add(pair.second.item.id);
  }

  // 批次入帳只包含可直接確認的通知。
  const isAttentionEntry = (e: InboxEntry) =>
    Boolean(e.review || e.ambiguous || e.dup || !e.drafts.length || e.matchedDebts?.length || e.matchedRefunds?.length
      || pairedIds.has(e.item.id) || e.item.merge_with_id || separateIds.has(e.item.id)
      || needsInboxAccountConfirmation(e.drafts, defaultAccountId));
  const attentionEntries = entries?.filter(isAttentionEntry) ?? [];
  const ready = entries?.filter((e) => !isAttentionEntry(e)) ?? [];

  const book = async (list: InboxEntry[]) => {
    setBusy(true);
    try {
      const r = await bookInboxEntries(list);
      const itemIds = list.map((x) => x.item.id);
      snackUndo(`已記下 ${r.count} 筆${r.alreadyBooked ? `，${r.alreadyBooked} 則先前已入帳` : ''}${r.skipped ? `，${r.skipped} 則入帳失敗，保留待確認` : ''}${r.ackPending ? `，${r.ackPending} 則已儲存但尚待清除通知` : ''}`, async () => {
        if (r.txIds.length) await deleteTransactions(r.txIds);
        if (r.transferIds.length) await deleteTransfers(r.transferIds);
        await clearInboxBookingReceipt(itemIds);
        await reload();
      });
      await reload();
    } catch (e) { snack((e as Error).message); } finally { setBusy(false); }
  };

  const confirmSingle = async (e: InboxEntry) => {
    if (needsInboxAccountConfirmation(e.drafts, defaultAccountId)) {
      const usable = e.drafts.every((d) => accMap.has(d.accountId));
      if (!usable) { edit(e); return; }
      const names = [...new Set(e.drafts.map((d) => accMap.get(d.accountId)!.name))].join('、');
      if (!await ask(`要使用「${names}」入帳嗎？可取消後更改付款帳戶。`)) return;
    }
    setBusy(true);
    try {
      const origList = initialDraftsRef.current.get(e.item.id) ?? [];
      const editedFields: Array<{ field: FeedbackField; draftIndex?: number; beforeValue?: string; afterValue?: string }> = [];
      e.drafts.forEach((d, idx) => {
        const orig = origList[idx];
        if (!orig) return;
        const position = idx ? { draftIndex: idx } : {};
        if (d.categoryId !== orig.categoryId) {
          editedFields.push({ field: 'category', ...position, beforeValue: orig.categoryId, afterValue: d.categoryId });
        }
        if (d.accountId !== orig.accountId) {
          editedFields.push({ field: 'account', ...position, beforeValue: orig.accountId, afterValue: d.accountId });
        }
        if (d.amount !== orig.amount) {
          editedFields.push({ field: 'amount', ...position, beforeValue: String(orig.amount ?? ''), afterValue: String(d.amount) });
        }
      });
      const r = await confirmInboxEntry(e, { editedFields });
      snackUndo(`已記下 ${r.count} 筆${r.alreadyBooked ? `，${r.alreadyBooked} 則先前已入帳` : ''}${r.skipped ? `，${r.skipped} 則入帳失敗，保留待確認` : ''}${r.ackPending ? `，${r.ackPending} 則已儲存但尚待清除通知` : ''}`, async () => {
        if (r.txIds.length) await deleteTransactions(r.txIds);
        if (r.transferIds.length) await deleteTransfers(r.transferIds);
        await clearInboxBookingReceipt([e.item.id]);
        await reload();
      });
      await reload();
    } catch (err) { snack((err as Error).message); } finally { setBusy(false); }
  };

  const applySecondCandidate = (itemId: number, cand: NonNullable<InboxEntry['secondCandidate']>) => {
    updateDraft(itemId, 0, {
      ...(cand.categoryId ? { categoryId: cand.categoryId } : {}),
      ...(cand.accountId ? { accountId: cand.accountId } : {}),
    });
  };

  const merge = async (e: InboxEntry) => {
    const pair = pairFor(e);
    setBusy(true);
    try {
      if (pair) {
        const accountId = pairAccounts[pair.first.item.id] ?? pair.chosen.accountId;
        if (!e.item.merge_with_id && (needsInboxAccountConfirmation([pair.chosen], defaultAccountId)
          || pair.first.drafts[0].accountId !== pair.second.drafts[0].accountId)) {
          const account = accMap.get(accountId);
          if (!account) throw new Error('請先選擇有效的付款帳戶，再進行合併');
          if (!await ask(`要將這組通知合併，並使用「${account.name}」入帳一次嗎？`)) return;
        }
        const result = await mergePendingInboxPair(e, pair.first === e ? pair.second : pair.first, accountId);
        snack(result.ackPending ? '已入帳，通知清除待同步' : '已合併，記下一筆帳目');
      } else if (await mergeDuplicate(e)) snack('已合併，沒有重複記帳');
      await reload();
    } catch (err) {
      snack((err as Error).message);
      await reload();
    } finally { setBusy(false); }
  };

  const settleDebtEntry = async (e: InboxEntry, debtId: string, personName: string) => {
    setBusy(true);
    try {
      const accId = e.drafts[0]?.accountId;
      await settleInboxEntryWithDebt(e, debtId, accId ? { accountId: accId } : undefined);
      snackUndo(`已沖銷 ${personName} 的應收帳款`, async () => {
        await unsettleDebt(debtId);
        await clearInboxBookingReceipt([e.item.id]);
        await reload();
      });
      await reload();
    } catch (err) {
      snack((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const offsetRefundEntry = async (e: InboxEntry, cand: MatchedRefundCandidate) => {
    setBusy(true);
    try {
      const res = await offsetInboxEntryAsRefund(e, cand.txId);
      const md = cand.date.slice(5).replace('-', '/');
      const label = cand.merchant || cand.note || '原消費';
      snackUndo(`已抵銷 ${md} ${label} 消費`, async () => {
        await deleteTransactions([res.txId]);
        await clearInboxBookingReceipt([e.item.id]);
        await reload();
      });
      await reload();
    } catch (err) {
      snack((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const blockItem = async (e: InboxEntry) => {
    const def = (e.item.merchant || e.item.card || e.item.text.slice(0, 20)).trim();
    const word = await askInput({
      title: '加入自動記帳黑名單',
      message: '之後通知或發送者包含這個字詞時，會直接略過不進收件匣：',
      defaultValue: def,
      required: true,
      maxLength: 40,
      confirmText: '封鎖並清除',
    });
    if (!word) return;
    const st = useSettings.getState();
    const prev = st.inbox.blacklist ?? [];
    if (!prev.some((x) => x.toLowerCase() === word.toLowerCase())) {
      st.set('inbox', { ...st.inbox, blacklist: [...prev, word] });
    }
    try {
      await ackInbox([e.item.id]);
      snack(`已封鎖「${word}」並清除通知`);
      await reload();
    } catch (err) { snack(`已封鎖「${word}」，但通知尚未清除：${(err as Error).message}`); }
  };

  /** 左滑：自動取發送者前 4 字加入白名單（無發送者時改提示使用自動分類規則） */
  const whitelistBySwipe = async (e: InboxEntry) => {
    const rawCard = (e.item.card ?? '').trim();
    const isLine = isLineChat(rawCard);
    if (!rawCard && !isLine) {
      snack('此通知沒有發送者名稱，請改用「自動分類規則」設定自動入帳');
      return;
    }
    const word = /^\+?\d{6,}$/.test(rawCard)
      ? rawCard
      : inboxPrefix4({ card: e.item.card, merchant: '', text: isLine ? e.item.text : '' });
    if (!word || word.length < 2 || /^(?:\+886|【)$/.test(word)) {
      snack('此通知沒有可辨識的發送者名稱，請改用「自動分類規則」設定自動入帳');
      return;
    }
    const st = useSettings.getState();
    const prev = st.inbox.whitelist ?? [];
    const exists = prev.some((x) => x.normalize('NFKC').toLowerCase() === word.normalize('NFKC').toLowerCase());
    if (!exists) {
      const next = { ...st.inbox, whitelist: [...prev, word] };
      st.set('inbox', next);
      await saveSetting('inbox', next);
    }
    snackUndo(`已將「${word}」加入白名單`, async () => {
      const cur = useSettings.getState();
      const restored = { ...cur.inbox, whitelist: (cur.inbox.whitelist ?? []).filter((x) => x !== word) };
      cur.set('inbox', restored);
      await saveSetting('inbox', restored);
    });
  };

  /** 右滑：安全擷取發送者／商家前 4 字加入黑名單並清除通知（避免誤擷通用內文造成大規模誤殺） */
  const blacklistBySwipe = async (e: InboxEntry) => {
    const rawCard = (e.item.card ?? '').trim();
    const isLine = isLineChat(rawCard);
    const word = /^\+?\d{6,}$/.test(rawCard)
      ? rawCard
      : inboxPrefix4({ card: e.item.card, merchant: e.item.merchant, text: isLine ? e.item.text : '' });
    if (!word || word.length < 2 || /^(?:您於\d|[\d/:-]{2,}|【|\+886)$/.test(word)) {
      await blockItem(e);
      return;
    }
    const st = useSettings.getState();
    const prev = st.inbox.blacklist ?? [];
    if (!prev.some((x) => x.normalize('NFKC').toLowerCase() === word.normalize('NFKC').toLowerCase())) {
      const next = { ...st.inbox, blacklist: [...prev, word] };
      st.set('inbox', next);
      await saveSetting('inbox', next);
    }
    try {
      await ackInbox([e.item.id]);
      setEntries((l) => l?.filter((x) => x.item.id !== e.item.id) ?? null);
      snack(`已將「${word}」加入黑名單並清除通知（可於收件匣設定移除）`);
    } catch (err) { snack(`已將「${word}」加入黑名單，但通知尚未清除：${(err as Error).message}`); }
  };

  /** 規則看不懂的簡訊／通知：請 AI 解析成草稿（扣 1 點額度）。解析結果只改在畫面上，確認記帳才會寫入帳本 */
  const [aiBusyId, setAiBusyId] = useState<number | null>(null);
  const aiParse = async (e: InboxEntry) => {
    setAiBusyId(e.item.id);
    try {
      const { drafts } = await aiParseText((e.item.text || e.item.merchant).trim());
      if (!drafts.length) { snack('Cilo 也看不出金額，請手動記'); return; }
      const fb = await fallbackAccount();
      const list = await Promise.all(drafts.map((d) => resolveDraft(d, fb)));
      const next = (entries ?? []).map((x) => ({ ...x, ...(x.item.id === e.item.id ? { drafts: list } : {}) }));
      await markDuplicates(next);
      setEntries(next);
      snack('AI 已解析，確認後按「記帳」');
    } catch (err) { snack((err as Error).message); } finally { setAiBusyId(null); }
  };
  const skip = async (e: InboxEntry, reason: 'non_tx' | 'duplicate' | 'ignore') => {
    try {
      await skipInboxEntry(e, reason);
      setEntries((l) => l?.filter((x) => x.item.id !== e.item.id) ?? null);
    } catch (err) { snack(`略過失敗，通知仍保留：${(err as Error).message}`); }
  };

  const edit = (e: InboxEntry) => {
    const d = e.drafts[0];
    const base = { inboxId: String(e.item.id), inboxCard: e.item.card || undefined };
    if (e.drafts.length > 1) useUI.getState().openAdd({ ...base, quickText: e.item.text });
    else if (d) {
      useUI.getState().openAdd({
        ...base, mode: d.kind, amount: String(d.amount), currency: d.currency, date: d.date, time: d.time, accountId: d.accountId, toAccountId: d.toAccountId,
        categoryId: d.categoryId, note: d.note, tagIds: d.tagIds.length ? d.tagIds : undefined, merchant: e.item.merchant || undefined,
      });
    } else useUI.getState().openAdd({ ...base, note: (e.item.merchant || e.item.text).slice(0, 200) });
  };

  const renderEntryRow = (e: InboxEntry) => {
    const src = SOURCE_LABEL[effectiveChannelSource(e.item)] ?? SOURCE_LABEL.other;
    const isExpanded = expandedIds.has(e.item.id);
    const detailsId = `inbox-details-${e.item.id}`;
    const isMoreOpen = moreId === e.item.id;
    const accountNeedsReview = needsInboxAccountConfirmation(e.drafts, defaultAccountId);
    const canQuickBook = e.drafts.length > 0 && e.dup?.level !== 'strong' && !e.review && !accountNeedsReview && !e.item.merge_with_id;
    const pair = pairs.get(e.item.id);
    if (pair) {
      const { first, second, chosen } = pair;
      const accountId = pairAccounts[first.item.id] ?? chosen.accountId;
      const currency = draftCurrency(chosen);
      const reserved = Boolean(e.item.merge_with_id);
      const confirmAccount = !reserved && (needsInboxAccountConfirmation([chosen], defaultAccountId)
        || first.drafts[0].accountId !== second.drafts[0].accountId);
      return (
        <div key={e.item.id} className="row inbox-card-row">
          <div className="inbox-row-top">
            <button type="button" className="inbox-row-main inbox-row-trigger" aria-expanded={isExpanded} aria-controls={detailsId} onClick={() => toggleExpand(e.item.id)}>
              <span className="inbox-row-title">{chosen.note || '可能是同一筆交易'}</span>
              <span className="inbox-row-meta">{reserved ? '已登記合併' : '疑似同一筆交易'} · {accMap.get(accountId)?.name ?? '未選帳戶'}</span>
              <span className="inbox-detail-link">{isExpanded ? '收合判斷細節' : '判斷細節'}</span>
            </button>
            <span className={`num inbox-row-amt ${chosen.kind === 'income' ? 'pos' : 'neg'}`}>{formatMoney(toMinor(chosen.amount, currency), currency)}</span>
          </div>
          {[first, second].map(({ item, drafts: [draft] }) => {
            const stamp = itemEventMs(item);
            const accountName = accMap.get(draft.accountId)?.name ?? '未選帳戶';
            const details = [
              SOURCE_LABEL[effectiveChannelSource(item)]?.label ?? SOURCE_LABEL.other.label,
              item.card === accountName ? accountName : [item.card, accountName].filter(Boolean).join('／'),
              [shortDate(draft.date, today), stamp === undefined ? '' : noticeClock.format(stamp)].filter(Boolean).join(' '),
              item.merchant || draft.note,
              formatMoney(toMinor(draft.amount, currency), currency),
            ];
            return <div key={item.id} className="inbox-note-bar">{details.join(' · ')}{expiryLabel(item)}</div>;
          })}
          <div id={detailsId} hidden={!isExpanded}>
            {isExpanded && (
              <div className="inbox-inline-editor">
                {[first, second].map((entry) => (
                  <div key={entry.item.id}>
                    <strong>{SOURCE_LABEL[effectiveChannelSource(entry.item)]?.label ?? SOURCE_LABEL.other.label}</strong>
                    <InboxDecisionMeta entry={entry} disposition={evaluateInboxAutoBook(entry, inboxSettings)} />
                  </div>
                ))}
              </div>
            )}
          </div>
          {confirmAccount && (
            <div className="inbox-note-bar">
              <CustomSelect
                className="mini-select"
                title="確認合併後的付款帳戶"
                aria-label="確認合併後的付款帳戶"
                value={accountId}
                options={accountOptions}
                onChange={(id) => setPairAccounts((selected) => ({ ...selected, [first.item.id]: id }))}
              />
            </div>
          )}
          <div className="inbox-row-actions">
            <button type="button" className="btn-primary" disabled={busy} onClick={() => void merge(e)}>{reserved ? '重試合併' : '合併成一筆'}</button>
            {!reserved && <button type="button" className="btn-secondary" disabled={busy} onClick={() => setSeparateIds((ids) => new Set([...ids, first.item.id, second.item.id]))}>分開確認</button>}
          </div>
        </div>
      );
    }
    if (pairedIds.has(e.item.id)) return null;

    if (!e.drafts.length) {
      return (
        <SwipeRow
          key={e.item.id}
          flat
          action={{ label: '略過', icon: 'close', tone: 'neutral' }}
          onDelete={() => void skip(e, 'ignore')}
        >
          <div className="row inbox-card-row">
            <div className="inbox-row-top">
              <span className="cat-icon sm" aria-hidden="true"><CatIcon icon="inbox" size={16} /></span>
              <button type="button" className="inbox-row-main inbox-row-trigger" aria-expanded={isExpanded} aria-controls={detailsId} onClick={() => toggleExpand(e.item.id)}>
                <span className="inbox-row-title">{e.item.merchant || e.item.text.slice(0, 40) || '（沒有內容）'}</span>
                <span className="inbox-row-meta">{shortDate(e.item.occurred || today, today)} · {src.label}</span>
                <span className="inbox-row-meta"><span className="inbox-detail-link">{isExpanded ? '收合判斷細節' : '判斷細節'}</span>{expiryLabel(e.item)}</span>
              </button>
            </div>
            {(e.review || !e.drafts.length) && (
              <div className="inbox-note-bar warning" role="note">
                {e.review || '無法辨識金額，請手動補填'}
              </div>
            )}
            <div className="inbox-row-actions">
              {aiEnabledLocally() && (e.item.text || e.item.merchant) && (
                <button type="button" className="btn-secondary" disabled={aiBusyId === e.item.id} onClick={() => void aiParse(e)}>
                  {aiBusyId === e.item.id ? '解析中…' : <><AiMark /> Cilo 解析</>}
                </button>
              )}
              <button type="button" className="btn-primary" onClick={() => edit(e)}>手動入帳</button>
              <button
                type="button"
                className="btn-ghost"
                aria-label="更多操作"
                aria-expanded={isMoreOpen}
                onClick={() => setMoreId(isMoreOpen ? null : e.item.id)}
              >
                ⋯
              </button>
            </div>
            <div id={detailsId} hidden={!isExpanded}>
              {isExpanded && <div className="inbox-inline-editor"><InboxDecisionMeta entry={e} disposition={evaluateInboxAutoBook(e, inboxSettings)} /></div>}
            </div>
            {isMoreOpen && (
              <div className="inbox-more-menu">
                <button type="button" className="btn-secondary" onClick={() => { toggleExpand(e.item.id); setMoreId(null); }}>
                  {isExpanded ? '收合詳情' : '判斷細節'}
                </button>
                <button type="button" className="btn-secondary" onClick={() => { setRuleDraft(blankRule('expense', '', e.item.merchant || e.item.text.slice(0, 60))); setMoreId(null); }}>
                  存為規則
                </button>
                <button type="button" className="btn-secondary" onClick={() => { void whitelistBySwipe(e); setMoreId(null); }}>
                  加入白名單
                </button>
                <button type="button" className="btn-destructive" onClick={() => { void blockItem(e); setMoreId(null); }}>
                  封鎖來源
                </button>
                <SplitSkipControl disabled={busy} onSkip={(reason) => skip(e, reason)} />
              </div>
            )}
          </div>
        </SwipeRow>
      );
    }

    return (
      <SwipeRow
        key={e.item.id}
        flat
        leftAction={canQuickBook ? { label: '入帳', icon: 'check', tone: 'accent' } : undefined}
        action={{ label: '略過', icon: 'close', tone: 'neutral' }}
        onEdit={canQuickBook ? () => void confirmSingle(e) : undefined}
        onDelete={() => void skip(e, 'ignore')}
      >
        {e.drafts.map((d, i) => {
          const c = d.categoryId ? catMap.get(d.categoryId) : undefined;
          const acc = accMap.get(d.accountId);
          const cur = d.currency ?? acc?.currency ?? 'TWD';
          const isLast = i === e.drafts.length - 1;
          return (
            <div key={`${e.item.id}-${i}`} className="row inbox-card-row">
              <div className="inbox-row-top">
                <span className="cat-icon sm" style={{ ['--c' as string]: c?.color }} aria-hidden="true">
                  <CatIcon icon={d.kind === 'transfer' ? 'repeat' : c?.icon ?? 'sparkles'} size={16} />
                </span>
                <button type="button" className="inbox-row-main inbox-row-trigger" aria-expanded={isExpanded} aria-controls={`${detailsId}-${i}`} onClick={() => toggleExpand(e.item.id)}>
                  <span className="inbox-row-title">{d.note || c?.name || src.label}</span>
                  <span className="inbox-row-meta">
                    {shortDate(d.date, today)} · {acc?.name ?? '未選帳戶'} · {src.label}
                  </span>
                  <span className="inbox-row-meta"><span className="inbox-detail-link">{isExpanded ? '收合判斷細節' : '判斷細節'}</span>{expiryLabel(e.item)}</span>
                </button>
                <div className="inbox-row-right">
                  <span className={`num inbox-row-amt ${d.kind === 'income' ? 'pos' : 'neg'}`}>
                    {formatMoney(toMinor(d.amount, cur), cur)}
                  </span>
                </div>
              </div>

              {isLast && e.matchedDebts && e.matchedDebts.length > 0 && (
                <div className="inbox-note-bar" role="note">
                  疑為朋友還款：{e.matchedDebts.map((md) => `${md.personName} ${formatMoney(md.amountMinor, md.currency)}`).join('／')}
                </div>
              )}
              {isLast && e.matchedRefunds && e.matchedRefunds.length > 0 && !e.matchedDebts?.length && (
                <div className="inbox-note-bar" role="note">
                  這筆 {formatMoney(toMinor(d.amount, cur), cur)} 退款是否抵銷 {e.matchedRefunds[0].date.slice(5).replace('-', '/')} 的 {e.matchedRefunds[0].merchant || e.matchedRefunds[0].note || '原消費'} 消費？
                </div>
              )}
              {isLast && e.review && !e.matchedDebts?.length && !e.matchedRefunds?.length && (
                <div className="inbox-note-bar warning" role="note">{e.review}</div>
              )}
              {isLast && accountNeedsReview && (
                <div className="inbox-note-bar warning" role="note">無法判斷付款帳戶，請確認或更改後再入帳。</div>
              )}
              {isLast && e.dup && (
                <div className={`inbox-note-bar${e.dup.level === 'strong' ? ' warning' : ''}`} role="note">
                  {e.dup.level === 'strong' ? '可能重複：' : '金額相同：'}
                  {e.dup.from === 'ledger' ? `帳本裡已有 ${e.dup.label}` : `和 ${e.dup.label}是同一次消費？`}
                </div>
              )}

              <div id={`${detailsId}-${i}`} hidden={!isExpanded}>
                {isExpanded && <div className="inbox-inline-editor">
                  <div className="inbox-inline-selects">
                    {d.kind !== 'transfer' && (
                      <CustomSelect<string>
                        className="mini-select"
                        title="快速切換分類"
                        aria-label="快速切換分類"
                        value={d.categoryId ?? ''}
                        onChange={(val) => updateDraft(e.item.id, i, { categoryId: val })}
                        options={categories
                          .filter((cat) => !cat.archived && !cat.deletedAt && cat.kind === (d.kind === 'income' ? 'income' : 'expense'))
                          .map((cat) => ({ value: cat.id, label: categoryLabel(catMap, cat.id) }))}
                      />
                    )}
                    <CustomSelect<string>
                      className="mini-select"
                      title="快速切換帳戶"
                      aria-label="快速切換帳戶"
                      value={d.accountId}
                      onChange={(val) => updateDraft(e.item.id, i, { accountId: val })}
                        options={accountOptions}
                    />
                    <button type="button" className="btn-ghost" onClick={() => edit(e)}>完整編輯</button>
                  </div>
                  <InboxDecisionMeta
                    entry={e}
                    draftIndex={i}
                    disposition={evaluateInboxAutoBook(e, inboxSettings)}
                    onApplySecondCandidate={i === 0 ? (cand) => applySecondCandidate(e.item.id, cand) : undefined}
                  />
                </div>}
              </div>

              {isLast && (
                <div className="inbox-row-actions">
                  {e.matchedDebts && e.matchedDebts.length === 1 && (
                    <button
                      type="button"
                      className="btn-primary"
                      disabled={busy}
                      onClick={() => void settleDebtEntry(e, e.matchedDebts![0].debtId, e.matchedDebts![0].personName)}
                    >
                      沖銷 {e.matchedDebts[0].personName} 應收
                    </button>
                  )}
                  {e.matchedDebts && e.matchedDebts.length > 1 && e.matchedDebts.map((md) => (
                    <button
                      key={md.debtId}
                      type="button"
                      className="btn-primary"
                      disabled={busy}
                      onClick={() => void settleDebtEntry(e, md.debtId, md.personName)}
                    >
                      沖銷 {md.personName}
                    </button>
                  ))}
                  {e.matchedRefunds && e.matchedRefunds.length > 0 && !e.matchedDebts?.length && e.matchedRefunds.map((mr) => (
                    <button
                      key={mr.txId}
                      type="button"
                      className="btn-primary"
                      disabled={busy}
                      onClick={() => void offsetRefundEntry(e, mr)}
                    >
                      抵銷 {mr.date.slice(5).replace('-', '/')} {mr.merchant || mr.note || '原消費'}
                    </button>
                  ))}
                  {e.item.merge_with_id ? (
                    <span className="inbox-note-bar warning">這則通知已登記合併，請重新整理後處理整組通知。</span>
                  ) : e.dup?.level === 'strong' ? (
                    <>
                      {(e.dup.from === 'ledger' || pairFor(e)) && !separateIds.has(e.item.id) && <button type="button" className="btn-primary" disabled={busy} onClick={() => void merge(e)}>合併</button>}
                      <button type="button" className="btn-secondary" disabled={busy} onClick={() => void confirmSingle(e)}>仍要入帳</button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className={e.matchedDebts?.length || e.matchedRefunds?.length ? 'btn-secondary' : 'btn-primary'}
                        disabled={busy}
                        onClick={() => void confirmSingle(e)}
                      >
                        {accountNeedsReview ? '確認帳戶後入帳' : '入帳'}
                      </button>
                      {(e.dup?.from === 'ledger' || pairFor(e)) && !separateIds.has(e.item.id) && <button type="button" className="btn-secondary" disabled={busy} onClick={() => void merge(e)}>合併</button>}
                    </>
                  )}
                  {accountNeedsReview && !e.item.merge_with_id && (
                    <button type="button" className="btn-secondary" disabled={busy} aria-expanded={isExpanded} onClick={() => toggleExpand(e.item.id)}>更改帳戶</button>
                  )}
                  <button
                    type="button"
                    className="btn-ghost"
                    aria-label="更多操作"
                    aria-expanded={isMoreOpen}
                    onClick={() => setMoreId(isMoreOpen ? null : e.item.id)}
                  >
                    ⋯
                  </button>
                </div>
              )}

              {isLast && isMoreOpen && (
                <div className="inbox-more-menu">
                  <button type="button" className="btn-secondary" onClick={() => { toggleExpand(e.item.id); setMoreId(null); }}>
                    {isExpanded ? '收合編輯與細節' : '編輯分類／判斷細節'}
                  </button>
                  <button type="button" className="btn-secondary" onClick={() => { setScopeEntry(e); setMoreId(null); }}>
                    以後這類都這樣
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => {
                      setRuleDraft(blankRule(d.kind === 'income' ? 'income' : 'expense', d.categoryId || '', e.item.merchant || d.note || e.item.text.slice(0, 60)));
                      setMoreId(null);
                    }}
                  >
                    存為規則
                  </button>
                  <button type="button" className="btn-secondary" onClick={() => { void whitelistBySwipe(e); setMoreId(null); }}>
                    加入白名單
                  </button>
                  <button type="button" className="btn-destructive" onClick={() => { void blacklistBySwipe(e); setMoreId(null); }}>
                    封鎖此來源
                  </button>
                  <SplitSkipControl disabled={busy} onSkip={(reason) => skip(e, reason)} />
                </div>
              )}
            </div>
          );
        })}
      </SwipeRow>
    );
  };

  const pendingTotal = (entries?.length ?? 0) + fcCount;

  return (
    <main className="page">
      <header className="topbar">
        <button className="icon-btn" aria-label="返回" onClick={() => navigate(-1)}><Icon name="chevronL" /></button>
        <h1>收件匣</h1>
        <button className="icon-btn" aria-label="自動入帳偏好" title="自動入帳偏好" onClick={() => navigate('/settings/inbox-whitelist')}><Icon name="shieldCheck" /></button>
        <button className="icon-btn" aria-label="重新整理" onClick={() => void reload()}><Icon name="repeat" /></button>
      </header>

      <div className="inbox-tabs" role="tablist" aria-label="收件匣檢視">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'pending'}
          className={`inbox-tab${tab === 'pending' ? ' active' : ''}`}
          onClick={() => setTab('pending')}
        >
          待處理{pendingTotal > 0 ? `（${pendingTotal}）` : ''}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'history'}
          className={`inbox-tab${tab === 'history' ? ' active' : ''}`}
          onClick={() => setTab('history')}
        >
          入帳紀錄{history.length > 0 ? `（${history.length}）` : ''}
        </button>
      </div>

      {tab === 'pending' ? (
        <>
          {(expiringCount > 0 || expiredCount > 0) && (
            <div className={`inbox-note-bar inbox-expiry-summary${expiringCount ? ' warning' : ''}`} role="status">
              {expiringCount > 0 && <div>24 小時內到期 {expiringCount} 則</div>}
              {expiredCount > 0 && <div>近 7 天已到期清除 {expiredCount} 則</div>}
            </div>
          )}
          {healthAlerts.length > 0 && (
            <div className="list" role="note" aria-label="通道健康提醒" style={{ marginBottom: 12 }}>
              {healthAlerts.map((a) => {
                const isEmail = a.source === 'email';
                return (
                  <button
                    key={`${a.source}-${a.kind}`}
                    type="button"
                    className="row"
                    onClick={() => navigate(isEmail ? '/settings/shortcuts#email' : '/settings/shortcuts')}
                  >
                    <span className="row-main">
                      <span className="row-title" style={{ color: 'var(--warning)' }}>{a.message}</span>
                      <span className="row-sub">{isEmail ? '點此檢查 Email 自動轉寄設定' : '點此檢查捷徑設定'}</span>
                    </span>
                    <Icon name="chevronR" className="row-chev" />
                  </button>
                );
              })}
            </div>
          )}

          {ready.length > 1 && (
            <div className="inbox-sticky-bar">
              <span className="inbox-sticky-text">共 {ready.length} 筆可直接入帳</span>
              <button type="button" className="btn-primary" disabled={busy} onClick={() => void book(ready)}>
                全部入帳（{ready.length} 筆）
              </button>
            </div>
          )}

          {loadError ? (
            <div className="card" role="alert">
              <p style={{ margin: '0 0 8px' }}>收件匣暫時讀不到：{loadError}</p>
              <button type="button" className="btn-primary" onClick={() => void reload()}>重試</button>
            </div>
          ) : entries === null ? <SkeletonRows n={2} /> : (!AUTH_ENABLED && fcCount === 0) ? (
            <EmptyState
              emoji="📥"
              title="收件匣需要啟用帳號與自動記帳"
              text="目前為本機離線模式。啟用帳號同步或設定自動記帳捷徑後，消費通知會自動送到這裡。"
              action={<button type="button" className="btn tinted small" onClick={() => navigate('/settings/shortcuts')}>設定自動記帳</button>}
            />
          ) : (entries.length === 0 && fcCount === 0) ? (
            <EmptyState emoji="" title="收件匣是空的" text="消費通知與預計扣款會出現在這裡等待核對。" />
          ) : (
            <>
              {attentionEntries.length > 0 && (
                <>
                  <div className="inbox-group-header attention">需注意（{attentionEntries.length}）</div>
                  <div className="list">{attentionEntries.map(renderEntryRow)}</div>
                </>
              )}

              {ready.length > 0 && (
                <>
                  <div className="inbox-group-header">可直接入帳（{ready.length}）</div>
                  <div className="list">{ready.map(renderEntryRow)}</div>
                </>
              )}

              {fcCount > 0 && (
                <>
                  <div className="inbox-group-header">預計扣款（{fcCount}）</div>
                  <div className="list">
                    {fc?.rules.map((it) => {
                      const t = it.rule.template;
                      const cur = t.currency ?? 'TWD';
                      const c = t.categoryId ? catMap.get(t.categoryId) : undefined;
                      return (
                        <div key={it.id} className="row inbox-card-row">
                          <div className="inbox-row-top">
                            <span className="cat-icon sm" style={{ ['--c' as string]: c?.color }} aria-hidden="true">
                              <CatIcon icon={it.rule.kind === 'subscription' ? 'repeat' : c?.icon ?? 'repeat'} size={16} />
                            </span>
                            <div className="inbox-row-main">
                              <span className="inbox-row-title">{it.rule.name}</span>
                              <span className="inbox-row-meta">{shortDate(it.date, today)} · {accMap.get(t.accountId ?? '')?.name ?? '?'} · 週期帳目</span>
                            </div>
                            <span className="num inbox-row-amt neg">{formatMoney(t.amountMinor ?? 0, cur)}</span>
                          </div>
                          <div className="inbox-row-actions">
                            <button type="button" className="btn-primary" disabled={busy} onClick={() => void fcRun(() => confirmRulePending(it))}>入帳</button>
                            <button type="button" className="btn-ghost" disabled={busy} onClick={() => void fcRun(() => skipRulePending(it))}>略過</button>
                          </div>
                        </div>
                      );
                    })}
                    {fc?.predicted.map((p) => {
                      const c = catMap.get(p.categoryId);
                      const isFcMore = fcMoreId === p.id;
                      return (
                        <div key={p.id} className="row inbox-card-row">
                          <div className="inbox-row-top">
                            <span className="cat-icon sm" style={{ ['--c' as string]: c?.color }} aria-hidden="true">
                              <CatIcon icon={c?.icon ?? 'sparkles'} size={16} />
                            </span>
                            <div className="inbox-row-main">
                              <span className="inbox-row-title">{p.name}</span>
                              <span className="inbox-row-meta">
                                {shortDate(p.dueDate, today)}{p.lateDays > 0 ? `（已過 ${p.lateDays} 天）` : ''} · {accMap.get(p.accountId)?.name ?? '?'} · {p.period === 'week' ? '每週' : p.period === 'month' ? '每月' : '每年'}推算
                              </span>
                            </div>
                            <span className="num inbox-row-amt neg">{formatMoney(p.amountMinor, p.currency)}</span>
                          </div>
                          <div className="inbox-row-actions">
                            <button type="button" className="btn-primary" disabled={busy} onClick={() => void bookFc(p)}>入帳</button>
                            <button type="button" className="btn-secondary" disabled={busy} onClick={() => editFc(p)}>編輯</button>
                            <button type="button" className="btn-ghost" onClick={() => setFcMoreId(isFcMore ? null : p.id)}>⋯</button>
                          </div>
                          {isFcMore && (
                            <div className="inbox-more-menu">
                              <button type="button" className="btn-ghost" disabled={busy} onClick={() => { void fcRun(() => registerForecast(p)); setFcMoreId(null); }}>登記成週期</button>
                              <button type="button" className="btn-ghost" disabled={busy} onClick={() => { void fcRun(() => skipForecast(p.id)); setFcMoreId(null); }}>略過</button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </>
          )}
        </>
      ) : (
        <InboxHistoryPanel history={history} accounts={accMap} categories={catMap} today={today} />
      )}
      <RuleEditorSheet
        draft={ruleDraft}
        onChange={setRuleDraft}
        onClose={() => setRuleDraft(null)}
        onSaved={() => void reload()}
      />
      <ScopeRuleSheet
        entry={scopeEntry}
        onClose={() => setScopeEntry(null)}
        onCreated={() => void reload()}
      />
    </main>
  );
}
