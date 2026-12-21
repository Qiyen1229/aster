import type { ReactNode } from 'react';
import { categoryLabel } from '@/app/hooks';
import type { Account, Category } from '@/db/types';
import type { InboxSettings } from '@/db/repo/settings';
import { cleanDisplayNote } from '@/domain/displayNote';
import { toMinor } from '@/domain/money';
import { aiEnabledLocally } from '@/services/ai';
import {
  effectiveChannelSource,
  evaluateInboxAutoBook,
  needsInboxAccountConfirmation,
  SOURCE_LABEL,
  type InboxEntry,
  type MatchedRefundCandidate,
} from '@/services/inbox';
import type { ResolvedDraft } from '@/services/quickentry';
import { useSettings } from '@/stores/settings';
import { Collapse } from '@/ui/Collapse';
import { CustomSelect } from '@/ui/form';
import { AiMark, CatIcon } from '@/ui/Icon';
import { SwipeRow } from '@/ui/SwipeRow';
import { InboxDecisionMeta, SplitSkipControl } from './InboxDecisionUI';
import { InboxPairCard } from './InboxPairCard';
import type { DraftChanges, PendingInboxPair } from './inboxPageHelpers';

export interface InboxEntryRowProps {
  entry: InboxEntry;
  pair?: PendingInboxPair;
  hasPairCandidate: boolean;
  isPairedChild: boolean;
  isFoldedChild: boolean;
  isBooked: boolean;
  folded?: InboxEntry[];
  foldedOpen: boolean;
  isExpanded: boolean;
  isMoreOpen: boolean;
  isSeparated: boolean;
  itemDisabled: boolean;
  pairDisabled: boolean;
  pairAccountId?: string;
  aiBusy: boolean;
  today: string;
  accMap: Map<string, Account>;
  catMap: Map<string, Category>;
  categories: Category[];
  accountOptions: Array<{ value: string; label: string }>;
  inboxSettings: InboxSettings;
  defaultAccountId?: string;
  draftCurrency: (draft: ResolvedDraft) => string;
  inboxMoney: (amount: number, currency: string) => string;
  inboxHint: (value: string) => string;
  formatItemDateTime: (item: InboxEntry['item'], fallbackDate: string) => string;
  expiryLabel: (item: InboxEntry['item']) => ReactNode;
  onToggleExpand: (id: number) => void;
  onToggleFolded: (id: number) => void;
  onSetMoreId: (id: number | null) => void;
  onOpenAutomation: (entry: InboxEntry) => void;
  onOpenBlock: (entry: InboxEntry) => void;
  onSelectPairAccount: (firstItemId: number, accountId: string) => void;
  onSeparate: (ids: number[]) => void;
  onUpdateDraft: (itemId: number, idx: number, patch: DraftChanges) => void;
  onApplySecondCandidate: (itemId: number, cand: NonNullable<InboxEntry['secondCandidate']>) => void;
  onConfirm: (entry: InboxEntry) => void;
  onMerge: (entry: InboxEntry) => void;
  onSkip: (entry: InboxEntry, reason: 'non_tx' | 'duplicate' | 'ignore') => void;
  onEdit: (entry: InboxEntry) => void;
  onAiParse: (entry: InboxEntry) => void;
  onSettleDebt: (entry: InboxEntry, debtId: string, personName: string) => void;
  onOffsetRefund: (entry: InboxEntry, cand: MatchedRefundCandidate) => void;
}

function InboxNoticeMenu({
  entry,
  itemDisabled,
  onEdit,
  onCloseMore,
  onOpenAutomation,
  onOpenBlock,
  onSkip,
}: {
  entry: InboxEntry;
  itemDisabled: boolean;
  onEdit: () => void;
  onCloseMore: () => void;
  onOpenAutomation: (entry: InboxEntry) => void;
  onOpenBlock: (entry: InboxEntry) => void;
  onSkip: (entry: InboxEntry, reason: 'non_tx' | 'duplicate' | 'ignore') => void;
}) {
  return (
    <div className="inbox-more-menu">
      <button type="button" className="btn-secondary" disabled={itemDisabled} onClick={() => { onCloseMore(); onEdit(); }}>編輯</button>
      <button type="button" className="btn-secondary" disabled={itemDisabled} onClick={() => { onCloseMore(); onOpenAutomation(entry); }}>自動化</button>
      <button type="button" className="btn-secondary" disabled={itemDisabled} onClick={() => { onCloseMore(); onOpenBlock(entry); }}>封鎖</button>
      <SplitSkipControl disabled={itemDisabled} onSkip={(reason) => onSkip(entry, reason)} />
    </div>
  );
}

export function InboxEntryRow(props: InboxEntryRowProps) {
  const {
    entry: e,
    pair,
    hasPairCandidate,
    isPairedChild,
    isFoldedChild,
    isBooked,
    folded,
    foldedOpen,
    isExpanded,
    isMoreOpen,
    isSeparated,
    itemDisabled,
    pairDisabled,
    pairAccountId,
    aiBusy,
    today,
    accMap,
    catMap,
    categories,
    accountOptions,
    inboxSettings,
    defaultAccountId,
    draftCurrency,
    inboxMoney,
    inboxHint,
    formatItemDateTime,
    expiryLabel,
    onToggleExpand,
    onToggleFolded,
    onSetMoreId,
    onOpenAutomation,
    onOpenBlock,
    onSelectPairAccount,
    onSeparate,
    onUpdateDraft,
    onApplySecondCandidate,
    onConfirm,
    onMerge,
    onSkip,
    onEdit,
    onAiParse,
    onSettleDebt,
    onOffsetRefund,
  } = props;

  const src = SOURCE_LABEL[effectiveChannelSource(e.item)] ?? SOURCE_LABEL.other;
  const detailsId = `inbox-details-${e.item.id}`;
  const accountNeedsReview = needsInboxAccountConfirmation(e.drafts, defaultAccountId);
  const canQuickBook = e.drafts.length > 0 && e.dup?.level !== 'strong' && !e.review && !accountNeedsReview && !e.item.merge_with_id;

  if (pair) {
    return (
      <InboxPairCard
        entry={e}
        pair={pair}
        isExpanded={isExpanded}
        detailsId={detailsId}
        pairDisabled={pairDisabled}
        accountId={pairAccountId ?? pair.chosen.accountId}
        defaultAccountId={defaultAccountId}
        today={today}
        accMap={accMap}
        accountOptions={accountOptions}
        inboxSettings={inboxSettings}
        draftCurrency={draftCurrency}
        inboxMoney={inboxMoney}
        expiryLabel={expiryLabel}
        onToggleExpand={onToggleExpand}
        onSelectPairAccount={onSelectPairAccount}
        onMerge={onMerge}
        onSeparate={onSeparate}
      />
    );
  }
  if (isPairedChild || isFoldedChild) return null;
  if (isBooked && !e.item.merge_with_id) return null;

  if (!e.drafts.length) {
    return (
      <SwipeRow
        flat
        disabled={itemDisabled}
        revealDelete
        action={{ label: '略過', icon: 'close', tone: 'neutral' }}
        onDelete={() => onSkip(e, 'ignore')}
      >
        <div className="row inbox-card-row">
          <div className="inbox-row-top">
            <span className="cat-icon sm" aria-hidden="true"><CatIcon icon="inbox" size={16} /></span>
            <button type="button" className="inbox-row-main inbox-row-trigger touch-action-row" data-swipe-handle data-notice-id={e.item.id} aria-expanded={isExpanded} aria-controls={detailsId} onClick={() => onToggleExpand(e.item.id)}>
              <span className="inbox-row-title">{cleanDisplayNote(e.item.merchant || e.item.text.slice(0, 40), '（沒有內容）').title}</span>
              <span className="inbox-row-meta">{formatItemDateTime(e.item, e.item.occurred || today)} · {src.label} · <span className="inbox-detail-link">{isExpanded ? '收合判斷細節 ▴' : '判斷細節 ▾'}</span>{expiryLabel(e.item)}</span>
            </button>
          </div>
          {(e.review || !e.drafts.length) && (
            e.driftWarning && e.review === e.driftWarning ? (
              <div className="inbox-drift-inline" role="note">{inboxHint(e.review)}</div>
            ) : (
              <div className="inbox-note-bar warning" role="note">
                {inboxHint(e.review || '無法辨識金額，請手動補填')}
              </div>
            )
          )}
          {e.dup && (
            <div className={`inbox-note-bar${e.dup.level === 'strong' ? ' warning' : ''}`} role="note">
              {e.dup.level === 'strong' ? '可能重複：' : '金額相同：'}
              {e.dup.from === 'ledger' ? `帳本裡已有 ${e.dup.label}` : `和 ${e.dup.label}是同一次消費？`}
            </div>
          )}
          <div className="inbox-row-actions">
            {e.dup?.from === 'ledger' && (
              <button type="button" className="btn-secondary" disabled={itemDisabled} onClick={() => onMerge(e)}>合併</button>
            )}
            {e.dup?.from === 'inbox' && (
              <button type="button" className="btn-secondary" disabled={itemDisabled} onClick={() => onSkip(e, 'duplicate')}>標為重複</button>
            )}
            {aiEnabledLocally() && !useSettings.getState().inbox.aiAutoParse && (e.item.text || e.item.merchant) && (
              <button type="button" className="btn-secondary" disabled={aiBusy} onClick={() => onAiParse(e)}>
                {aiBusy ? '解析中…' : <><AiMark /> Cilo 解析</>}
              </button>
            )}
            <button type="button" className="btn-primary" onClick={() => onEdit(e)}>手動入帳</button>
            <button
              type="button"
              className="btn-secondary inbox-more-btn"
              aria-label="更多操作"
              aria-expanded={isMoreOpen}
              onClick={() => onSetMoreId(isMoreOpen ? null : e.item.id)}
            >
              ⋯
            </button>
          </div>
          <Collapse id={detailsId} open={isExpanded}>
            <div className="inbox-inline-editor"><InboxDecisionMeta entry={e} disposition={evaluateInboxAutoBook(e, inboxSettings)} /></div>
          </Collapse>
          {isMoreOpen && (
            <InboxNoticeMenu
              entry={e}
              itemDisabled={itemDisabled}
              onEdit={() => onEdit(e)}
              onCloseMore={() => onSetMoreId(null)}
              onOpenAutomation={onOpenAutomation}
              onOpenBlock={onOpenBlock}
              onSkip={onSkip}
            />
          )}
        </div>
      </SwipeRow>
    );
  }

  return (
    <SwipeRow
      flat
      disabled={itemDisabled}
      revealDelete
      leftAction={canQuickBook ? { label: '入帳', icon: 'check', tone: 'accent' } : undefined}
      action={{ label: '略過', icon: 'close', tone: 'neutral' }}
      onEdit={canQuickBook ? () => onConfirm(e) : undefined}
      onDelete={() => onSkip(e, 'ignore')}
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
              <button type="button" className="inbox-row-main inbox-row-trigger touch-action-row" data-swipe-handle data-notice-id={e.item.id} aria-expanded={isExpanded} aria-controls={`${detailsId}-${i}`} onClick={() => onToggleExpand(e.item.id)}>
                <span className="inbox-row-title">{cleanDisplayNote(d.note, c?.name || src.label).title}</span>
                <span className="inbox-row-meta">
                  {formatItemDateTime(e.item, d.date)} · {acc?.name ?? '未選帳戶'} · {src.label} · <span className="inbox-detail-link">{isExpanded ? '收合判斷細節 ▴' : '判斷細節 ▾'}</span>{expiryLabel(e.item)}
                </span>
              </button>
              <div className="inbox-row-right">
                <span className={`num inbox-row-amt ${d.kind === 'income' ? 'cf-in' : 'cf-out'}`}>
                  {inboxMoney(toMinor(d.amount, cur), cur)}
                </span>
              </div>
            </div>

            {isLast && e.matchedDebts && e.matchedDebts.length > 0 && (
              <div className="inbox-note-bar" role="note">
                疑為朋友還款：{e.matchedDebts.map((md) => `${md.personName} ${inboxMoney(md.amountMinor, md.currency)}`).join('／')}
              </div>
            )}
            {isLast && e.matchedRefunds && e.matchedRefunds.length > 0 && !e.matchedDebts?.length && (
              <div className="inbox-note-bar" role="note">
                這筆 {inboxMoney(toMinor(d.amount, cur), cur)} 退款是否抵銷 {e.matchedRefunds[0].date.slice(5).replace('-', '/')} 的 {e.matchedRefunds[0].merchant || e.matchedRefunds[0].note || '原消費'} 消費？
              </div>
            )}
            {isLast && e.review && !e.matchedDebts?.length && !e.matchedRefunds?.length && (
              e.driftWarning && e.review === e.driftWarning ? (
                <div className="inbox-drift-inline" role="note">{inboxHint(e.review)}</div>
              ) : (
                <div className="inbox-note-bar warning" role="note">{inboxHint(e.review)}</div>
              )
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
            {isLast && folded && folded.length > 0 && (
              <div className="inbox-folded-box">
                <button
                  type="button"
                  className="inbox-folded-toggle"
                  aria-expanded={foldedOpen}
                  onClick={() => onToggleFolded(e.item.id)}
                >
                  另有 {folded.length} 則疑似重複通知（入帳時一併清除） {foldedOpen ? '▴' : '▾'}
                </button>
                <Collapse open={foldedOpen}>
                  <div className="inbox-folded-list">
                    {folded.map((child) => {
                      const childSrc = SOURCE_LABEL[effectiveChannelSource(child.item)] ?? SOURCE_LABEL.other;
                      return (
                        <div key={child.item.id} className="inbox-folded-item">
                          <div className="inbox-folded-item-main">
                            <span className="inbox-folded-item-title">{cleanDisplayNote(child.item.merchant || child.item.text.slice(0, 40), childSrc.label).title}</span>
                            <span>{formatItemDateTime(child.item, child.item.occurred || today)} · {childSrc.label}</span>
                          </div>
                          <button
                            type="button"
                            className="btn-ghost"
                            disabled={itemDisabled}
                            onClick={() => onSeparate([child.item.id])}
                          >
                            分開處理
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </Collapse>
              </div>
            )}

            <Collapse id={`${detailsId}-${i}`} open={isExpanded}>
              <div className="inbox-inline-editor">
                <div className="inbox-inline-selects">
                  {d.kind !== 'transfer' && (
                    <CustomSelect<string>
                      className="mini-select"
                      title="快速切換分類"
                      aria-label="快速切換分類"
                      value={d.categoryId ?? ''}
                      onChange={(val) => onUpdateDraft(e.item.id, i, { categoryId: val })}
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
                    onChange={(val) => onUpdateDraft(e.item.id, i, { accountId: val })}
                    options={accountOptions}
                  />
                  <button type="button" className="btn-secondary" onClick={() => onEdit(e)}>完整編輯</button>
                </div>
                <InboxDecisionMeta
                  entry={e}
                  draftIndex={i}
                  disposition={evaluateInboxAutoBook(e, inboxSettings)}
                  onApplySecondCandidate={i === 0 ? (cand) => onApplySecondCandidate(e.item.id, cand) : undefined}
                />
              </div>
            </Collapse>

            {isLast && (
              <div className="inbox-row-actions">
                {e.matchedDebts && e.matchedDebts.length === 1 && (
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={itemDisabled}
                    onClick={() => onSettleDebt(e, e.matchedDebts![0].debtId, e.matchedDebts![0].personName)}
                  >
                    沖銷 {e.matchedDebts[0].personName} 應收
                  </button>
                )}
                {e.matchedDebts && e.matchedDebts.length > 1 && e.matchedDebts.map((md) => (
                  <button
                    key={md.debtId}
                    type="button"
                    className="btn-primary"
                    disabled={itemDisabled}
                    onClick={() => onSettleDebt(e, md.debtId, md.personName)}
                  >
                    沖銷 {md.personName}
                  </button>
                ))}
                {e.matchedRefunds && e.matchedRefunds.length > 0 && !e.matchedDebts?.length && e.matchedRefunds.map((mr) => (
                  <button
                    key={mr.txId}
                    type="button"
                    className="btn-primary"
                    disabled={itemDisabled}
                    onClick={() => onOffsetRefund(e, mr)}
                  >
                    抵銷 {mr.date.slice(5).replace('-', '/')} {mr.merchant || mr.note || '原消費'}
                  </button>
                ))}
                {e.item.merge_with_id ? (
                  <span className="inbox-note-bar warning">這則通知已登記合併，請重新整理後處理整組通知。</span>
                ) : e.dup?.level === 'strong' ? (
                  <>
                    {(e.dup.from === 'ledger' || hasPairCandidate) && !isSeparated && <button type="button" className="btn-primary" disabled={itemDisabled} onClick={() => onMerge(e)}>合併</button>}
                    <button type="button" className="btn-secondary" disabled={itemDisabled} onClick={() => onConfirm(e)}>仍要入帳</button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      className={e.matchedDebts?.length || e.matchedRefunds?.length ? 'btn-secondary' : 'btn-primary'}
                      disabled={itemDisabled}
                      onClick={() => onConfirm(e)}
                    >
                      {accountNeedsReview ? '確認帳戶後入帳' : '入帳'}
                    </button>
                    {(e.dup?.from === 'ledger' || hasPairCandidate) && !isSeparated && <button type="button" className="btn-secondary" disabled={itemDisabled} onClick={() => onMerge(e)}>合併</button>}
                  </>
                )}
                {accountNeedsReview && !e.item.merge_with_id && (
                  <button type="button" className="btn-secondary" disabled={itemDisabled} aria-expanded={isExpanded} onClick={() => onToggleExpand(e.item.id)}>更改帳戶</button>
                )}
                <button
                  type="button"
                  className="btn-secondary inbox-more-btn"
                  aria-label="更多操作"
                  aria-expanded={isMoreOpen}
                  onClick={() => onSetMoreId(isMoreOpen ? null : e.item.id)}
                >
                  ⋯
                </button>
              </div>
            )}

            {isLast && isMoreOpen && (
              <InboxNoticeMenu
                entry={e}
                itemDisabled={itemDisabled}
                onEdit={() => { if (!isExpanded) onToggleExpand(e.item.id); }}
                onCloseMore={() => onSetMoreId(null)}
                onOpenAutomation={onOpenAutomation}
                onOpenBlock={onOpenBlock}
                onSkip={onSkip}
              />
            )}
          </div>
        );
      })}
    </SwipeRow>
  );
}
