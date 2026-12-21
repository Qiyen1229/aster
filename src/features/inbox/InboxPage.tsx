/**
 * 自動記帳收件匣：
 * ① 預計扣款：週期帳目的待確認 + 看起來是固定扣款、預計日到了的項目
 * ② 待確認：捷徑送來的交易、通知、Siri 一句話 → 一鍵記帳、編輯後記帳、略過
 * （iPhone 捷徑設定已獨立至「設定」→「加入 iPhone 捷徑」）
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useAccounts, useCategories } from '@/app/hooks';
import { db } from '@/db/schema';
import { fromMinor } from '@/domain/money';
import { todayKey } from '@/domain/period';
import { deleteTransactions } from '@/db/repo/ledger';
import { inboxExpiresAt, inboxExpiresSoon, inboxSender, useInboxCount, type InboxEntry } from '@/services/inbox';
import { INBOX_PENDING_SNAPSHOT, type InboxPendingSnapshot } from '@/services/inboxCount';
import { listInboxHistory } from '@/services/inboxHistory';
import { travelDraftDefaults, type ResolvedDraft } from '@/services/quickentry';
import { snackUndo, useUI } from '@/stores/ui';
import { AUTH_ENABLED } from '@/stores/auth';
import { useSettings } from '@/stores/settings';
import { EmptyState, SkeletonRows } from '@/ui/controls';
import { Sheet } from '@/ui/Sheet';
import { Icon } from '@/ui/Icon';
import { bookForecast, loadForecast, type ForecastData } from '@/services/forecast';
import type { ForecastItem } from '@/domain/forecast';
import { blankRule, RuleEditorSheet, type RuleDraft } from '@/features/settings/RuleEditorSheet';
import { InboxBlockSheet, ScopeRuleSheet } from './InboxDecisionUI';
import { InboxHistoryPanel } from './InboxHistoryPanel';
import { InboxEntryRow } from './InboxEntryRow';
import { InboxForecastSection } from './InboxForecastSection';
import { InboxStatusBanners } from './InboxStatusBanners';
import { useInboxLoader } from './useInboxLoader';
import { useInboxActions } from './useInboxActions';
import {
  expiryClock,
  formatInboxHint,
  formatInboxItemDateTime,
  formatInboxMoney,
  groupInboxEntries,
  snack,
} from './inboxPageHelpers';

export default function InboxPage() {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const { list: accounts, map: accMap } = useAccounts();
  const { all: categories, map: catMap } = useCategories();
  const count = useInboxCount((s) => s.n);

  const {
    entries,
    setEntries,
    healthAlerts,
    loadError,
    reload,
    bookedIds,
    editsRef,
    initialDraftsRef,
    optimisticRemove,
    clearOptimisticRemoved,
    rollbackRemove,
  } = useInboxLoader(count);

  const [ruleDraft, setRuleDraft] = useState<RuleDraft | null>(null);
  const [scopeEntry, setScopeEntry] = useState<InboxEntry | null>(null);
  const [automationEntry, setAutomationEntry] = useState<InboxEntry | null>(null);
  const [blockEntry, setBlockEntry] = useState<InboxEntry | null>(null);
  const tab = params.get('tab') === 'history' ? 'history' : 'pending';
  const setTab = (next: 'pending' | 'history') => setParams(next === 'history' ? { tab: next } : {}, { replace: true });
  const [expandedIds, setExpandedIds] = useState<Set<number>>(() => new Set());
  const [foldedOpenIds, setFoldedOpenIds] = useState<Set<number>>(() => new Set());
  const [separateIds, setSeparateIds] = useState<Set<number>>(() => new Set());
  const [pairAccounts, setPairAccounts] = useState<Record<number, string>>({});
  const [moreId, setMoreId] = useState<number | null>(null);
  const [fcMoreId, setFcMoreId] = useState<string | null>(null);
  const [fcBusyIds, setFcBusyIds] = useState<Set<string>>(() => new Set());
  const fcBusyIdsRef = useRef<Set<string>>(new Set());
  const focusAfterHandling = useRef(false);
  const listRef = useRef<HTMLElement>(null);
  const today = todayKey();
  const inboxSettings = useSettings((s) => s.inbox);
  const { defaultAccountId } = inboxSettings;
  const baseCurrency = useSettings((s) => s.baseCurrency);
  const hideAmounts = useSettings((s) => s.hideAmounts);
  const inboxHint = (value: string) => formatInboxHint(value, hideAmounts);
  const inboxMoney = (amount: number, currency: string) => formatInboxMoney(amount, currency, hideAmounts);
  const travelProjectId = useSettings((s) => s.travelModeProjectId);
  const travelProject = useLiveQuery(() => travelProjectId ? db.projects.get(travelProjectId) : undefined, [travelProjectId]);
  const draftCurrency = (draft: ResolvedDraft) =>
    travelDraftDefaults(draft, travelProject, accMap.get(draft.accountId)?.currency ?? baseCurrency, baseCurrency).currency;
  const accountOptions = accounts
    .filter((a) => !a.archived && !a.deletedAt && a.type !== 'loan' && a.type !== 'brokerage')
    .map((a) => ({ value: a.id, label: a.name }));

  const formatItemDateTime = (item: InboxEntry['item'], fallbackDate: string) =>
    formatInboxItemDateTime(item, fallbackDate, today);

  const toggleFolded = (id: number) => {
    setFoldedOpenIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const toggleExpand = (id: number) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const handleSeparate = (ids: number[]) => setSeparateIds((prev) => new Set([...prev, ...ids]));
  const handleSelectPairAccount = (firstItemId: number, accountId: string) =>
    setPairAccounts((selected) => ({ ...selected, [firstItemId]: accountId }));

  const history = useLiveQuery(() => (tab === 'history' ? listInboxHistory() : Promise.resolve([])), [tab]);
  const quickHistoryCount = useLiveQuery(async () => {
    const [txCount, trCount] = await Promise.all([
      db.transactions.where('id').startsWith('inbox-').filter((t) => !t.deletedAt && !t.transferId).count(),
      db.transfers.where('id').startsWith('inbox-').filter((t) => !t.deletedAt).count(),
    ]);
    return txCount + trCount;
  }, [], 0);
  const historyCount = tab === 'history' && history !== undefined ? history.length : quickHistoryCount;
  const pendingSnapshot = useLiveQuery(() => db.meta.get(INBOX_PENDING_SNAPSHOT), [])?.value as InboxPendingSnapshot | undefined;

  const {
    pairs,
    pairedIds,
    pairFor,
    foldedByHost,
    foldedChildIds,
    visibleAttentionEntries,
    ready,
    attentionBatchGroups,
  } = groupInboxEntries({ entries, separateIds, bookedIds, defaultAccountId, draftCurrency, accMap, catMap });

  const {
    batchBusy,
    batchHandlingRef,
    isItemDisabled,
    aiBusyId,
    updateDraft,
    applySecondCandidate,
    edit,
    book,
    confirmBatchGroup,
    confirmSingle,
    merge,
    settleDebtEntry,
    offsetRefundEntry,
    blockNotice,
    allowSender,
    aiParse,
    skip,
  } = useInboxActions({
    entries,
    setEntries,
    editsRef,
    initialDraftsRef,
    optimisticRemove,
    clearOptimisticRemoved,
    rollbackRemove,
    reload,
    accMap,
    defaultAccountId,
    foldedByHost,
    pairFor,
    pairAccounts,
    focusAfterHandling,
    setMoreId,
    setBlockEntry,
    setAutomationEntry,
  });

  useEffect(() => {
    if (batchBusy || !focusAfterHandling.current) return;
    focusAfterHandling.current = false;
    if (!document.activeElement || document.activeElement === document.body) {
      const target = listRef.current?.querySelector<HTMLElement>('.inbox-row-trigger')
        ?? listRef.current?.querySelector<HTMLElement>('.inbox-tab.active');
      target?.focus({ preventScroll: true });
    }
  }, [entries, batchBusy]);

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
    if (!pastDue && !inboxExpiresSoon(now, expiry)) return null;
    return <> · <time className="inbox-expiry-soon" dateTime={new Date(expiry).toISOString()}>
      {pastDue ? '即將自動清除' : `${expiryClock.format(expiry)} 後自動清除`}
    </time></>;
  };

  // 預計扣款：週期帳目的待確認 + 看起來是固定扣款、預計日到了的項目（本機推算）
  const [fc, setFc] = useState<ForecastData | null>(null);
  const loadFc = useCallback(() => loadForecast().then(setFc, () => setFc({ rules: [], predicted: [] })), []);
  useEffect(() => { void loadFc(); }, [loadFc]);
  const beginFc = (key: string) => {
    if (batchHandlingRef.current || fcBusyIdsRef.current.has(key)) return false;
    const next = new Set(fcBusyIdsRef.current);
    next.add(key);
    fcBusyIdsRef.current = next;
    setFcBusyIds(next);
    return true;
  };
  const endFc = (key: string) => {
    const next = new Set(fcBusyIdsRef.current);
    next.delete(key);
    fcBusyIdsRef.current = next;
    setFcBusyIds(next);
  };
  const fcRun = async (key: string, fn: () => Promise<unknown>, optimisticUpdate?: () => void) => {
    if (!beginFc(key)) return;
    optimisticUpdate?.();
    try { await fn(); } catch (e) { snack((e as Error).message); void loadFc(); } finally { endFc(key); }
  };
  const dropRule = (id: string) => setFc((prev) => (prev ? { ...prev, rules: prev.rules.filter((x) => x.id !== id) } : prev));
  const dropPred = (id: string) => setFc((prev) => (prev ? { ...prev, predicted: prev.predicted.filter((x) => x.id !== id) } : prev));
  const bookFc = (p: ForecastItem) => fcRun(
    `pred:${p.id}`,
    async () => {
      const id = await bookForecast(p);
      snackUndo(`已記下 ${p.name} ${inboxMoney(p.amountMinor, p.currency)}`, async () => { await deleteTransactions([id]); await loadFc(); });
    },
    () => dropPred(p.id),
  );
  const editFc = (p: ForecastItem) => useUI.getState().openAdd({
    mode: 'expense', amount: fromMinor(p.amountMinor, p.currency).toString(), date: p.dueDate, accountId: p.accountId, categoryId: p.categoryId, note: p.name,
  });
  const fcCount = (fc?.rules.length ?? 0) + (fc?.predicted.length ?? 0);

  const renderEntryRow = (e: InboxEntry) => {
    const pair = pairs.get(e.item.id);
    const pairDisabled = pair ? isItemDisabled(pair.first.item.id) || isItemDisabled(pair.second.item.id) : false;
    return (
      <InboxEntryRow
        key={e.item.id}
        entry={e}
        pair={pair}
        hasPairCandidate={Boolean(e.dup && pairFor(e))}
        isPairedChild={pairedIds.has(e.item.id)}
        isFoldedChild={foldedChildIds.has(e.item.id)}
        isBooked={bookedIds.has(e.item.id)}
        folded={foldedByHost.get(e.item.id)}
        foldedOpen={foldedOpenIds.has(e.item.id)}
        isExpanded={expandedIds.has(e.item.id)}
        isMoreOpen={moreId === e.item.id}
        isSeparated={separateIds.has(e.item.id)}
        itemDisabled={isItemDisabled(e.item.id)}
        pairDisabled={pairDisabled}
        pairAccountId={pair ? pairAccounts[pair.first.item.id] : undefined}
        aiBusy={aiBusyId === e.item.id}
        today={today}
        accMap={accMap}
        catMap={catMap}
        categories={categories}
        accountOptions={accountOptions}
        inboxSettings={inboxSettings}
        defaultAccountId={defaultAccountId}
        draftCurrency={draftCurrency}
        inboxMoney={inboxMoney}
        inboxHint={inboxHint}
        formatItemDateTime={formatItemDateTime}
        expiryLabel={expiryLabel}
        onToggleExpand={toggleExpand}
        onToggleFolded={toggleFolded}
        onSetMoreId={setMoreId}
        onOpenAutomation={setAutomationEntry}
        onOpenBlock={setBlockEntry}
        onSelectPairAccount={handleSelectPairAccount}
        onSeparate={handleSeparate}
        onUpdateDraft={updateDraft}
        onApplySecondCandidate={applySecondCandidate}
        onConfirm={(entry) => void confirmSingle(entry)}
        onMerge={(entry) => void merge(entry)}
        onSkip={(entry, reason) => void skip(entry, reason)}
        onEdit={edit}
        onAiParse={(entry) => void aiParse(entry)}
        onSettleDebt={(entry, debtId, personName) => void settleDebtEntry(entry, debtId, personName)}
        onOffsetRefund={(entry, cand) => void offsetRefundEntry(entry, cand)}
      />
    );
  };

  const pendingTotal = (entries?.length ?? 0) + fcCount;

  return (
    <main className="page" ref={listRef}>
      <header className="topbar">
        <button className="icon-btn" aria-label="返回" onClick={() => navigate(-1)}><Icon name="chevronL" /></button>
        <h1>收件匣</h1>
        <button className="icon-btn" aria-label="自動入帳偏好" title="自動入帳偏好" onClick={() => navigate('/settings/inbox-whitelist')}><Icon name="shieldCheck" /></button>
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
          入帳紀錄{historyCount > 0 ? `（${historyCount}）` : ''}
        </button>
      </div>

      {tab === 'pending' ? (
        <>
          <InboxStatusBanners
            expiringCount={expiringCount}
            expiredCount={expiredCount}
            now={now}
            entries={entries}
            pairs={pairs}
            listRef={listRef}
            healthAlerts={healthAlerts}
            readyCount={ready.length}
            batchBusy={batchBusy}
            onNavigateShortcuts={(hash) => navigate(hash ? `/settings/shortcuts${hash}` : '/settings/shortcuts')}
            onBookReady={() => void book(ready)}
          />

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
              {visibleAttentionEntries.length > 0 && (
                <>
                  <div className="inbox-group-header attention">需注意（{visibleAttentionEntries.length}）</div>
                  {attentionBatchGroups.length > 0 && (
                    <div className="inbox-batch-groups" aria-label="同商家批次確認">
                      {attentionBatchGroups.map((g) => (
                        <div key={g.key} className="inbox-batch-group-row">
                          <span className="inbox-batch-group-text">
                            <b>{g.merchantLabel}</b> → {g.categoryLabel}（{g.entries.length} 筆）
                            {g.needsAccountConfirm && g.accountLabel ? ` · ${g.accountLabel}` : ''}
                          </span>
                          <button
                            type="button"
                            className="btn-secondary"
                            disabled={batchBusy}
                            onClick={() => void confirmBatchGroup(g)}
                          >
                            一次確認
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="list">{visibleAttentionEntries.map(renderEntryRow)}</div>
                </>
              )}

              {ready.length > 0 && (
                <>
                  <div className="inbox-group-header">可直接入帳（{ready.length}）</div>
                  <div className="list">{ready.map(renderEntryRow)}</div>
                </>
              )}

              <InboxForecastSection
                fc={fc}
                fcCount={fcCount}
                today={today}
                batchBusy={batchBusy}
                fcBusyIds={fcBusyIds}
                fcMoreId={fcMoreId}
                accMap={accMap}
                catMap={catMap}
                inboxMoney={inboxMoney}
                onSetFcMoreId={setFcMoreId}
                onRun={(key, fn, optimisticUpdate) => void fcRun(key, fn, optimisticUpdate)}
                onDropRule={dropRule}
                onDropPred={dropPred}
                onBookForecast={(item) => void bookFc(item)}
                onEditForecast={editFc}
              />
            </>
          )}
        </>
      ) : history === undefined ? (
        <SkeletonRows n={2} />
      ) : (
        <InboxHistoryPanel history={history} accounts={accMap} categories={catMap} today={today} />
      )}
      <Sheet open={!!automationEntry} onClose={() => setAutomationEntry(null)} title="自動化">
        {automationEntry && <div className="list">
          <button type="button" className="row touch-action-row" onClick={() => {
            const draft = automationEntry.drafts[0];
            if (draft?.categoryId) setScopeEntry(automationEntry);
            else setRuleDraft(blankRule(draft?.kind === 'income' ? 'income' : 'expense', '', automationEntry.item.merchant || draft?.note || automationEntry.item.text.slice(0, 60)));
            setAutomationEntry(null);
          }}>
            <span className="row-main"><span className="row-title">建立規則</span><span className="row-sub">設定分類、帳戶與套用條件</span></span>
            <Icon name="chevronR" className="row-chev" />
          </button>
          <button type="button" className="row touch-action-row" disabled={batchBusy || !inboxSender(automationEntry.item)}
            onClick={() => void allowSender(automationEntry)}>
            <span className="row-main"><span className="row-title">加入白名單</span><span className="row-sub">{inboxSender(automationEntry.item) || '此通知沒有可辨識的發送者'}</span></span>
            <Icon name="chevronR" className="row-chev" />
          </button>
        </div>}
      </Sheet>
      {blockEntry && <InboxBlockSheet entry={blockEntry} entries={entries ?? []} onClose={() => setBlockEntry(null)} onSave={blockNotice} />}
      <RuleEditorSheet
        draft={ruleDraft}
        onChange={setRuleDraft}
        onClose={() => setRuleDraft(null)}
        onSaved={() => void reload(true)}
      />
      <ScopeRuleSheet
        entry={scopeEntry}
        onClose={() => setScopeEntry(null)}
        onCreated={() => void reload(true)}
      />
    </main>
  );
}
