import { useState } from 'react';
import { categoryLabel } from '@/app/hooks';
import type { Account, Category, InboxBookingOutcome } from '@/db/types';
import { shortDate } from '@/domain/nlp';
import type { InboxHistoryRow } from '@/services/inboxHistory';
import { useUI } from '@/stores/ui';
import { Amount, EmptyState } from '@/ui/controls';
import { useSettings } from '@/stores/settings';
import { AppliedRuleList, redactNoticeAmounts } from './InboxDecisionUI';

const LABEL: Record<InboxBookingOutcome, string> = {
  auto_booked: '自動入帳',
  manual_booked: '手動確認',
  merged: '已合併',
};

const DEFAULT_REASON: Record<InboxBookingOutcome, string> = {
  auto_booked: '通知通過自動入帳檢查',
  manual_booked: '通知經人工確認後入帳',
  merged: '通知已合併至這筆帳目',
};

export function InboxHistoryPanel({ history, accounts, categories, today }: {
  history: InboxHistoryRow[];
  accounts: Map<string, Account>;
  categories: Map<string, Category>;
  today: string;
}) {
  const [limit, setLimit] = useState(20);
  const hideAmounts = useSettings((s) => s.hideAmounts);
  if (!history.length) return <EmptyState emoji="" title="尚無入帳紀錄" text="已入帳的收件匣交易與轉帳會顯示在這裡。" />;
  return (
    <>
      <div className="list">
        {history.slice(0, limit).map((item) => {
          const isTransfer = item.kind === 'transfer';
          const from = accounts.get(isTransfer ? item.row.fromAccountId : item.row.accountId);
          const to = isTransfer ? accounts.get(item.row.toAccountId) : undefined;
          const category = isTransfer ? '轉帳' : categoryLabel(categories, item.row.categoryId);
          const amount = isTransfer ? item.row.fromAmountMinor : item.row.split?.myShareMinor ?? item.row.amountMinor;
          const currency = isTransfer ? from?.currency ?? 'TWD' : item.row.currency;
          const status = item.outcomes.length ? item.outcomes.map((outcome) => LABEL[outcome]).join(' · ') : '收件匣入帳';
          return (
            <div key={`${item.kind}:${item.row.id}`} className="row inbox-card-row">
              <div className="inbox-row-top">
                <div className="inbox-row-main">
                  <span className="inbox-row-title">{item.row.note || category}</span>
                  <span className="inbox-row-meta">{shortDate(item.row.date, today)} · {status}</span>
                  <span className="inbox-row-meta">{isTransfer ? `${from?.name ?? '轉出帳戶'} → ${to?.name ?? '轉入帳戶'}` : `${category} · ${from?.name ?? '未指定帳戶'}`}</span>
                </div>
                <Amount className="num inbox-row-amt" minor={amount} currency={currency} />
              </div>
              <div className="inbox-history-footer">
                {item.details.length > 0 ? (
                  <details className="inbox-history-details">
                    <summary>判斷細節</summary>
                    {item.details.map(({ outcome, decision, appliedRules }) => (
                      <div key={decision.id} className="inbox-history-decision">
                        <strong>{LABEL[outcome]}</strong> · {hideAmounts
                          ? redactNoticeAmounts(decision.inboxDisposition?.reason ?? DEFAULT_REASON[outcome])
                          : decision.inboxDisposition?.reason ?? DEFAULT_REASON[outcome]}
                        {!hideAmounts && decision.snippet && <div className="muted">{decision.snippet}</div>}
                        <AppliedRuleList fields={appliedRules} />
                      </div>
                    ))}
                  </details>
                ) : <span />}
                <button type="button" className="btn-secondary inbox-history-edit-btn" onClick={() => {
                  if (isTransfer) useUI.getState().editTransfer(item.row.id);
                  else useUI.getState().editTx(item.row.id);
                }}>編輯</button>
              </div>
            </div>
          );
        })}
      </div>
      {history.length > limit && <button type="button" className="btn-secondary" onClick={() => setLimit((value) => value + 20)}>更多紀錄</button>}
    </>
  );
}
