import type { Account, Category } from '@/db/types';
import type { ForecastItem } from '@/domain/forecast';
import { shortDate } from '@/domain/nlp';
import { confirmRulePending, skipForecast, skipRulePending, type ForecastData } from '@/services/forecast';
import { CatIcon } from '@/ui/Icon';

export interface InboxForecastSectionProps {
  fc: ForecastData | null;
  fcCount: number;
  today: string;
  batchBusy: boolean;
  fcBusyIds: Set<string>;
  fcMoreId: string | null;
  accMap: Map<string, Account>;
  catMap: Map<string, Category>;
  inboxMoney: (amount: number, currency: string) => string;
  onSetFcMoreId: (id: string | null) => void;
  onRun: (key: string, fn: () => Promise<unknown>, optimisticUpdate?: () => void) => void;
  onDropRule: (id: string) => void;
  onDropPred: (id: string) => void;
  onBookForecast: (item: ForecastItem) => void;
  onEditForecast: (item: ForecastItem) => void;
}

export function InboxForecastSection({
  fc,
  fcCount,
  today,
  batchBusy,
  fcBusyIds,
  fcMoreId,
  accMap,
  catMap,
  inboxMoney,
  onSetFcMoreId,
  onRun,
  onDropRule,
  onDropPred,
  onBookForecast,
  onEditForecast,
}: InboxForecastSectionProps) {
  if (fcCount <= 0) return null;

  return (
    <>
      <div className="inbox-group-header">預計扣款（{fcCount}）</div>
      <div className="list">
        {fc?.rules.map((it) => {
          const t = it.rule.template;
          const cur = t.currency ?? 'TWD';
          const c = t.categoryId ? catMap.get(t.categoryId) : undefined;
          const fcKey = `rule:${it.id}`;
          const fcDisabled = batchBusy || fcBusyIds.has(fcKey);
          const dropRule = () => onDropRule(it.id);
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
                <span className="num inbox-row-amt cf-out">{inboxMoney(t.amountMinor ?? 0, cur)}</span>
              </div>
              <div className="inbox-row-actions">
                <button type="button" className="btn-primary" disabled={fcDisabled} onClick={() => onRun(fcKey, () => confirmRulePending(it), dropRule)}>入帳</button>
                <button type="button" className="btn-ghost" disabled={fcDisabled} onClick={() => onRun(fcKey, () => skipRulePending(it), dropRule)}>略過</button>
              </div>
            </div>
          );
        })}
        {fc?.predicted.map((p) => {
          const c = catMap.get(p.categoryId);
          const isFcMore = fcMoreId === p.id;
          const fcKey = `pred:${p.id}`;
          const fcDisabled = batchBusy || fcBusyIds.has(fcKey);
          const dropPred = () => onDropPred(p.id);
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
                <span className="num inbox-row-amt neg">{inboxMoney(p.amountMinor, p.currency)}</span>
              </div>
              <div className="inbox-row-actions">
                <button type="button" className="btn-primary" disabled={fcDisabled} onClick={() => onBookForecast(p)}>入帳</button>
                <button type="button" className="btn-secondary" disabled={fcDisabled} onClick={() => onEditForecast(p)}>編輯</button>
                <button type="button" className="btn-secondary inbox-more-btn" aria-label="更多操作" onClick={() => onSetFcMoreId(isFcMore ? null : p.id)}>⋯</button>
              </div>
              {isFcMore && (
                <div className="inbox-more-menu">
                  <button type="button" className="btn-secondary" disabled={fcDisabled} onClick={() => { onRun(fcKey, () => skipForecast(p.id), dropPred); onSetFcMoreId(null); }}>略過</button>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </>
  );
}
