import type { ReactNode } from 'react';
import type { Account } from '@/db/types';
import { cleanDisplayNote } from '@/domain/displayNote';
import { toMinor } from '@/domain/money';
import { shortDate } from '@/domain/nlp';
import {
  effectiveChannelSource,
  evaluateInboxAutoBook,
  itemEventMs,
  needsInboxAccountConfirmation,
  SOURCE_LABEL,
  type InboxEntry,
} from '@/services/inbox';
import type { InboxSettings } from '@/db/repo/settings';
import type { ResolvedDraft } from '@/services/quickentry';
import { Collapse } from '@/ui/Collapse';
import { CustomSelect } from '@/ui/form';
import { InboxDecisionMeta } from './InboxDecisionUI';
import { noticeClock, type PendingInboxPair } from './inboxPageHelpers';

export interface InboxPairCardProps {
  entry: InboxEntry;
  pair: PendingInboxPair;
  isExpanded: boolean;
  detailsId: string;
  pairDisabled: boolean;
  accountId: string;
  defaultAccountId?: string;
  today: string;
  accMap: Map<string, Account>;
  accountOptions: Array<{ value: string; label: string }>;
  inboxSettings: InboxSettings;
  draftCurrency: (draft: ResolvedDraft) => string;
  inboxMoney: (amount: number, currency: string) => string;
  expiryLabel: (item: InboxEntry['item']) => ReactNode;
  onToggleExpand: (id: number) => void;
  onSelectPairAccount: (firstItemId: number, accountId: string) => void;
  onMerge: (entry: InboxEntry) => void;
  onSeparate: (ids: number[]) => void;
}

export function InboxPairCard({
  entry: e,
  pair,
  isExpanded,
  detailsId,
  pairDisabled,
  accountId,
  defaultAccountId,
  today,
  accMap,
  accountOptions,
  inboxSettings,
  draftCurrency,
  inboxMoney,
  expiryLabel,
  onToggleExpand,
  onSelectPairAccount,
  onMerge,
  onSeparate,
}: InboxPairCardProps) {
  const { first, second, chosen } = pair;
  const currency = draftCurrency(chosen);
  const reserved = Boolean(e.item.merge_with_id);
  const confirmAccount = !reserved && (needsInboxAccountConfirmation([chosen], defaultAccountId)
    || first.drafts[0].accountId !== second.drafts[0].accountId);

  return (
    <div className="row inbox-card-row">
      <div className="inbox-row-top">
        <button type="button" className="inbox-row-main inbox-row-trigger touch-action-row" data-notice-id={e.item.id} aria-expanded={isExpanded} aria-controls={detailsId} onClick={() => onToggleExpand(e.item.id)}>
          <span className="inbox-row-title">{cleanDisplayNote(chosen.note, '可能是同一筆交易').title}</span>
          <span className="inbox-row-meta">{reserved ? '已登記合併' : '疑似同一筆交易'} · {accMap.get(accountId)?.name ?? '未選帳戶'} · <span className="inbox-detail-link">{isExpanded ? '收合判斷細節 ▴' : '判斷細節 ▾'}</span></span>
        </button>
        <span className={`num inbox-row-amt ${chosen.kind === 'income' ? 'cf-in' : 'cf-out'}`}>{inboxMoney(toMinor(chosen.amount, currency), currency)}</span>
      </div>
      {[first, second].map(({ item, drafts: [draft] }) => {
        const stamp = itemEventMs(item);
        const accountName = accMap.get(draft.accountId)?.name ?? '未選帳戶';
        const details = [
          SOURCE_LABEL[effectiveChannelSource(item)]?.label ?? SOURCE_LABEL.other.label,
          item.card === accountName ? accountName : [item.card, accountName].filter(Boolean).join('／'),
          [shortDate(draft.date, today), stamp === undefined ? '' : noticeClock.format(stamp)].filter(Boolean).join(' '),
          item.merchant || draft.note,
          inboxMoney(toMinor(draft.amount, currency), currency),
        ];
        return <div key={item.id} className="inbox-note-bar">{details.join(' · ')}{expiryLabel(item)}</div>;
      })}
      <Collapse id={detailsId} open={isExpanded}>
        <div className="inbox-inline-editor">
          {[first, second].map((itemEntry) => (
            <div key={itemEntry.item.id}>
              <strong>{SOURCE_LABEL[effectiveChannelSource(itemEntry.item)]?.label ?? SOURCE_LABEL.other.label}</strong>
              <InboxDecisionMeta entry={itemEntry} disposition={evaluateInboxAutoBook(itemEntry, inboxSettings)} />
            </div>
          ))}
        </div>
      </Collapse>
      {confirmAccount && (
        <div className="inbox-note-bar">
          <CustomSelect
            className="mini-select"
            title="確認合併後的付款帳戶"
            aria-label="確認合併後的付款帳戶"
            value={accountId}
            options={accountOptions}
            onChange={(id) => onSelectPairAccount(first.item.id, id)}
          />
        </div>
      )}
      <div className="inbox-row-actions">
        <button type="button" className="btn-primary" disabled={pairDisabled} onClick={() => onMerge(e)}>{reserved ? '重試合併' : '合併成一筆'}</button>
        {!reserved && <button type="button" className="btn-secondary" disabled={pairDisabled} onClick={() => onSeparate([first.item.id, second.item.id])}>分開確認</button>}
      </div>
    </div>
  );
}
