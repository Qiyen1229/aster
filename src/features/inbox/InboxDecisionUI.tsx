import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '@/db/schema';
import { categoryLabel, useAccounts, useCategories } from '@/app/hooks';
import type { InboxBlockRule } from '@/db/repo/settings';
import type { AppliedRuleIds, CategoryKind, ConfidenceLevel, InboxDisposition, RuleField } from '@/db/types';
import { normalizeMerchantAlias } from '@/domain/merchantAlias';
import { parseSourceTemplate } from '@/domain/sourceTemplates';
import { createScopedRule } from '@/services/autocat';
import { inboxSender, matchesInboxBlockRule, needsInboxAccountConfirmation, type InboxEntry } from '@/services/inbox';
import { useUI } from '@/stores/ui';
import { Sheet } from '@/ui/Sheet';
import { Collapse } from '@/ui/Collapse';
import { CustomSelect } from '@/ui/form';
import { Amount } from '@/ui/controls';
import { toMinor } from '@/domain/money';
import { useSettings } from '@/stores/settings';

export const CONFIDENCE_LABEL: Record<ConfidenceLevel, string> = {
  high: '高',
  medium: '中',
  low: '低',
};

const RULE_FIELD_LABEL: Record<RuleField, string> = { category: '分類', account: '帳戶', note: '備註', tags: '標籤' };
export const INBOX_DISPOSITION_LABEL: Record<InboxDisposition['action'], string> = {
  auto_book: '會自動入帳', review: '待確認', skip: '會略過',
};

export function AppliedRuleList({ fields }: { fields?: AppliedRuleIds }) {
  const entries = Object.entries(fields ?? {});
  const ids = [...new Set(entries.map(([, id]) => id))];
  const rules = useLiveQuery(() => db.rules.bulkGet(ids), [JSON.stringify(ids)]) ?? [];
  if (!entries.length) return null;
  return (
    <dl data-testid="applied-rule-fields" className="inbox-diag-list">
      {entries.map(([field, id]) => {
        const rule = rules.find((r) => r?.id === id);
        const name = rule?.keyword || rule?.merchantAlias || rule?.renameNote || id;
        return (
          <div key={field}>
            <dt style={{ display: 'inline' }}>{RULE_FIELD_LABEL[field as RuleField]}規則</dt>
            <dd style={{ display: 'inline', marginInlineStart: 8 }}>{name}</dd>
          </div>
        );
      })}
    </dl>
  );
}

export function formatDecisionReason(reason: string): string {
  if (reason === 'only_shadow_or_candidate_matched') return '觀察期規則命中（待確認）';
  if (reason === 'no_rule_matched') return '無規則命中（依商家記憶或預設）';
  if (reason === 'tie_with_different_target') return '多條規則同分衝突';
  if (reason === 'close_runner_up_different_target') return '有接近的備選規則';
  if (reason.startsWith('source:')) return `來源：${reason.slice(7)}`;
  if (reason.startsWith('card:')) return `卡片：${reason.slice(5)}`;
  if (reason.startsWith('merchantAlias:')) return `商家：${reason.slice(14)}`;
  if (reason.startsWith('rawKeyword:')) return `關鍵字：${reason.slice(11)}`;
  if (reason.startsWith('amountRange:')) return `金額區間：${reason.slice(12)}`;
  if (reason.startsWith('currency:')) return `幣別：${reason.slice(9)}`;
  if (reason.startsWith('kind:')) return `類型：${reason.slice(5) === 'income' ? '收入' : '支出'}`;
  if (reason === 'projectId:daily') return '模式：日常記帳';
  if (reason.startsWith('projectId:')) return `專案：${reason.slice(10)}`;
  return reason;
}

export function formatFriendlyDriftWarning(raw?: string): string | undefined {
  if (!raw) return undefined;
  if (/template\s+["']?[\w-]+["']?/i.test(raw) || /parse failures|failure rate/i.test(raw)) {
    return '通知格式可能有變動，請核對金額與商家';
  }
  return raw;
}

export function InboxDecisionMeta({
  entry,
  disposition,
  draftIndex = 0,
  onApplySecondCandidate,
}: {
  entry: InboxEntry;
  disposition?: InboxDisposition;
  draftIndex?: number;
  onApplySecondCandidate?: (cand: NonNullable<InboxEntry['secondCandidate']>) => void;
  compact?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const hideAmounts = useSettings((s) => s.hideAmounts);
  const reasons = entry.decisionReasons ?? [];
  const applied = entry.drafts[draftIndex]?.appliedRuleIds;
  const hasMeta = Boolean(disposition || entry.confidence || reasons.length || entry.secondCandidate || entry.shadowMatch || entry.driftWarning
    || Object.keys(applied ?? {}).length);
  if (!hasMeta) return null;

  const friendlyDrift = formatFriendlyDriftWarning(entry.driftWarning);

  return (
    <div className="inbox-decision-meta">
      {disposition && <div><strong>{INBOX_DISPOSITION_LABEL[disposition.action]}</strong> · {hideAmounts ? redactNoticeAmounts(disposition.reason) : disposition.reason}</div>}
      <div className="inbox-decision-row">
        {entry.confidence && (
          <span
            data-testid="confidence-badge"
            className={`inbox-conf-tag${entry.confidence === 'high' ? ' high' : entry.confidence === 'medium' ? ' medium' : ''}`}
          >
            信心 {CONFIDENCE_LABEL[entry.confidence]}
          </span>
        )}
        {reasons.length > 0 && (
          <span data-testid="decision-reason">
            {formatDecisionReason(reasons[0])}
            {reasons.length > 1 && (
              <button
                type="button"
                className="inbox-diag-toggle"
                style={{ marginLeft: 6 }}
                onClick={() => setExpanded((v) => !v)}
              >
                {expanded ? '收合' : `+${reasons.length - 1} 項`}
              </button>
            )}
          </span>
        )}
      </div>

      <Collapse open={expanded && reasons.length > 1}>
        <ul className="inbox-diag-list">
          {reasons.slice(1).map((r, idx) => (
            <li key={`${r}-${idx}`}>{formatDecisionReason(r)}</li>
          ))}
        </ul>
      </Collapse>

      <AppliedRuleList fields={applied} />

      {entry.secondCandidate && (
        <div className="inbox-decision-row">
          {onApplySecondCandidate ? (
            <button
              type="button"
              className="btn-secondary"
              onClick={() => onApplySecondCandidate(entry.secondCandidate!)}
              title="切換為第二順位候選規則"
            >
              改用備選：{entry.secondCandidate.label}
            </button>
          ) : (
            <span>備選：{entry.secondCandidate.label}</span>
          )}
        </div>
      )}

      {entry.shadowMatch && (
        <div data-testid="shadow-match" className="inbox-shadow-note">
          觀察期預測：{entry.shadowMatch.label}
        </div>
      )}

      {friendlyDrift && (
        <div data-testid="drift-warning" className="inbox-drift-note" title={entry.driftWarning}>
          格式漂移：{friendlyDrift}
        </div>
      )}
    </div>
  );
}

export function SplitSkipControl({
  disabled,
  onSkip,
}: {
  disabled?: boolean;
  onSkip: (reason: 'non_tx' | 'duplicate' | 'ignore') => void | Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top?: number; bottom?: number } | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);

  const updatePos = () => {
    const el = btnRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const menuWidth = 176;
    const pad = 12;
    const left = Math.min(
      Math.max(pad, r.left),
      Math.max(pad, window.innerWidth - menuWidth - pad),
    );
    const spaceBelow = window.innerHeight - r.bottom;
    if (spaceBelow >= 176 || spaceBelow >= r.top) {
      setPos({ left, top: r.bottom + 6 });
    } else {
      setPos({ left, bottom: window.innerHeight - r.top + 6 });
    }
  };

  useEffect(() => {
    if (!open) return;
    updatePos();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const onClose = () => setOpen(false);
    window.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onClose, true);
    window.addEventListener('resize', onClose);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onClose, true);
      window.removeEventListener('resize', onClose);
    };
  }, [open]);

  return (
    <span className="inbox-skip-wrap" style={{ position: 'relative' }}>
      <button
        ref={btnRef}
        type="button"
        className="btn-secondary"
        disabled={disabled}
        aria-label="略過"
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={() => {
          if (!open) updatePos();
          setOpen((v) => !v);
        }}
      >
        略過 ▾
      </button>
      {open &&
        pos &&
        createPortal(
          <>
            <div
              aria-hidden="true"
              onClick={() => setOpen(false)}
              style={{ position: 'fixed', inset: 0, zIndex: 1190 }}
            />
            <div
              role="menu"
              aria-label="選擇略過原因"
              style={{
                position: 'fixed',
                left: pos.left,
                ...(pos.top !== undefined ? { top: pos.top } : { bottom: pos.bottom }),
                zIndex: 1200,
                minWidth: 168,
                maxWidth: 'calc(100vw - 24px)',
                padding: 6,
                borderRadius: 14,
                background: 'var(--surface)',
                border: '0.5px solid var(--glass-border)',
                boxShadow: 'var(--shadow-lg)',
                display: 'grid',
                gap: 2,
              }}
            >
              {(
                [
                  ['non_tx', '非交易', '驗證碼、廣告通知'],
                  ['duplicate', '重複', '帳本已有相同項目'],
                  ['ignore', '這次不記', '暫時略過不入帳'],
                ] as const
              ).map(([reason, label, sub]) => (
                <button
                  key={reason}
                  type="button"
                  role="menuitem"
                  disabled={disabled}
                  onClick={() => {
                    setOpen(false);
                    void onSkip(reason);
                  }}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'flex-start',
                    gap: 1,
                    width: '100%',
                    padding: '8px 10px',
                    borderRadius: 10,
                    textAlign: 'left',
                    background: 'transparent',
                    color: 'var(--text)',
                  }}
                >
                  <span style={{ fontSize: '0.84rem', fontWeight: 600 }}>{label}</span>
                  <span className="muted" style={{ fontSize: '0.72rem' }}>{sub}</span>
                </button>
              ))}
            </div>
          </>,
          document.body,
        )}
    </span>
  );
}

export type RuleScopeMode = 'merchant' | 'card_merchant' | 'source' | 'amount_range';

export function redactNoticeAmounts(text: string): string {
  return text.replace(/(?:[A-Z]{2,3}\s?\$?|[¥₩€£$])\s?[−-]?\d[\d,.]*|[−-]?\d[\d,.]*\s?(?:元|圓|美元|日圓|台幣)/gi, '••••');
}

export function InboxBlockSheet({ entry, entries, onClose, onSave }: {
  entry: InboxEntry;
  entries: readonly InboxEntry[];
  onClose: () => void;
  onSave: (rule: InboxBlockRule) => Promise<void>;
}) {
  const sender = inboxSender(entry.item);
  const merchant = entry.item.merchant.trim();
  const [field, setField] = useState<InboxBlockRule['field']>(sender ? 'sender' : merchant ? 'merchant' : 'keyword');
  const [keyword, setKeyword] = useState('');
  const [busy, setBusy] = useState(false);
  const rule = { field, value: field === 'sender' ? sender : field === 'merchant' ? merchant : keyword.trim() };
  const matched = entries.filter((notice) => !notice.item.merge_with_id && matchesInboxBlockRule(notice.item, rule)).length;
  const options = [
    { field: 'sender', title: '同一發送者', value: sender },
    { field: 'merchant', title: '同一商家', value: merchant },
    { field: 'keyword', title: '通知含關鍵字', value: '由你指定通知文字' },
  ] as const;

  return (
    <Sheet open title="封鎖" onClose={onClose}>
      <div className="list">
        {options.filter((option) => option.value).map((option) => (
          <button type="button" className="row touch-action-row" key={option.field} aria-pressed={field === option.field}
            onClick={() => setField(option.field)}>
            <span className="row-main"><span className="row-title">{option.title}</span><span className="row-sub">{option.value}</span></span>
            {field === option.field && <span className="accent" aria-hidden="true">✓</span>}
          </button>
        ))}
      </div>
      {field === 'keyword' && (
        <label className="inbox-block-keyword-field">
          <span className="inbox-block-keyword-label">關鍵字</span>
          <input
            className="inbox-block-keyword-input"
            value={keyword}
            maxLength={80}
            placeholder="輸入要封鎖的通知關鍵字（至少 2 字）"
            autoFocus
            onChange={(e) => setKeyword(e.target.value)}
          />
        </label>
      )}
      <p className="muted" aria-live="polite">符合條件的通知會從收件匣清除。目前符合 {matched} 則，可在黑名單解除封鎖。</p>
      <button type="button" className="btn-destructive touch-shortcut" disabled={busy || !rule.value || (field === 'keyword' && rule.value.length < 2)}
        onClick={async () => {
          setBusy(true);
          try { await onSave(rule); } finally { setBusy(false); }
        }}>確認封鎖</button>
    </Sheet>
  );
}

export function ScopeRuleSheet({
  entry,
  onClose,
  onCreated,
}: {
  entry: InboxEntry | null;
  onClose: () => void;
  onCreated?: () => void;
}) {
  const draft = entry?.drafts[0];
  const defaultKeyword = (entry?.item.merchant || draft?.note || entry?.item.text.slice(0, 30) || '').trim();
  const defaultCard = (entry?.item.card || '').trim();
  const defaultAmount = draft?.amount ?? 0;
  const baseCurrency = useSettings((s) => s.baseCurrency);
  const currency = draft?.currency ?? baseCurrency;
  const kind: CategoryKind = draft?.kind === 'income' ? 'income' : 'expense';
  const { list: accounts } = useAccounts();
  const { all: categories, map: catMap } = useCategories();

  const [scope, setScope] = useState<RuleScopeMode>('merchant');
  const [keyword, setKeyword] = useState(defaultKeyword);
  const [card, setCard] = useState(defaultCard);
  const [minAmount, setMinAmount] = useState('');
  const [maxAmount, setMaxAmount] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [accountId, setAccountId] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!entry) return;
    const d = entry.drafts[0];
    setCategoryId(d?.categoryId ?? '');
    setAccountId(d && !needsInboxAccountConfirmation([d]) ? d.accountId : '');
    setScope('merchant');
    setKeyword((entry.item.merchant || d?.note || entry.item.text.slice(0, 30) || '').trim());
    setCard((entry.item.card || '').trim());
    const amt = d?.amount ?? 0;
    if (amt > 0) {
      setMinAmount(String(Math.max(0, Math.floor(amt * 0.8))));
      setMaxAmount(String(Math.ceil(amt * 1.2)));
    } else {
      setMinAmount('');
      setMaxAmount('');
    }
  }, [entry]);

  const handleSave = async () => {
    if (!entry) return;
    const kw = keyword.trim();
    if (!kw) {
      useUI.getState().showSnack({ text: '請輸入商家或關鍵字' });
      return;
    }
    const minVal = scope === 'amount_range' && minAmount.trim() !== '' ? Number(minAmount) : undefined;
    const maxVal = scope === 'amount_range' && maxAmount.trim() !== '' ? Number(maxAmount) : undefined;
    if (scope === 'amount_range' && minVal === undefined && maxVal === undefined) {
      useUI.getState().showSnack({ text: '請輸入最低或最高金額' });
      return;
    }
    if (scope === 'card_merchant' && !card.trim()) {
      useUI.getState().showSnack({ text: '請輸入卡片名稱或末四碼' });
      return;
    }

    setBusy(true);
    try {
      const normalizedAlias = normalizeMerchantAlias(kw).alias || kw;
      const tpl = entry.item.text ? parseSourceTemplate(entry.item.text) : undefined;
      const resolvedSource = tpl && tpl.templateId !== 'unknown' ? tpl.templateId : entry.item.source;
      await createScopedRule({
        keyword: kw,
        merchantAlias: scope === 'merchant' || scope === 'card_merchant' ? normalizedAlias : undefined,
        card: scope === 'card_merchant' ? card.trim() : undefined,
        source: scope === 'source' ? resolvedSource : undefined,
        minAmount: minVal,
        maxAmount: maxVal,
        currency: scope === 'amount_range' ? currency : undefined,
        kind,
        categoryId,
        accountId: accountId || undefined,
        renameNote: draft?.note && draft.note !== kw ? draft.note : undefined,
        status: 'shadow',
      });
      useUI.getState().showSnack({ text: '已建立規則（進入觀察期，確認 2 次後自動啟用）' });
      onCreated?.();
      onClose();
    } catch (err) {
      useUI.getState().showSnack({ text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const scopeOptions: Array<{ id: RuleScopeMode; title: string; desc: string }> = [
    { id: 'merchant', title: '只此商家', desc: `套用到所有符合「${keyword || '...'}」的消費` },
    { id: 'card_merchant', title: '此卡＋此商家', desc: `僅限卡片「${card || '未指定'}」且符合商家時套用` },
    { id: 'source', title: '此來源', desc: `僅限來源「${entry?.item.source ?? 'notify'}」且符合關鍵字時套用` },
    { id: 'amount_range', title: '此金額區間', desc: '僅限金額落在指定區間內時套用' },
  ];

  return (
    <Sheet
      open={!!entry}
      onClose={onClose}
      title="建立規則"
      right={
        <button type="button" className="touch-action-text" disabled={busy} onClick={() => void handleSave()}>
          建立
        </button>
      }
    >
      {entry && (
        <>
          <p className="muted" style={{ fontSize: '0.82rem', margin: '0 4px 10px' }}>
            新建規則會先進入「觀察期（shadow）」，不影響自動入帳，確認兩次無誤後自動啟用。
          </p>
          <div className="list">
            {scopeOptions.map((opt) => (
              <button
                key={opt.id}
                type="button"
                className="row touch-action-row"
                aria-pressed={scope === opt.id}
                onClick={() => setScope(opt.id)}
                style={{
                  textAlign: 'left',
                  background: scope === opt.id ? 'var(--accent-soft)' : undefined,
                }}
              >
                <div className="row-main">
                  <div className="row-title">{opt.title}</div>
                  <div className="row-sub">{opt.desc}</div>
                </div>
                {scope === opt.id && <span style={{ color: 'var(--accent-text)', fontWeight: 700 }}>✓</span>}
              </button>
            ))}
          </div>

          <div className="section-title">條件細節</div>
          <div className="list">
            <div className="field">
              <span className="label">商家 / 關鍵字</span>
              <input value={keyword} onChange={(e) => setKeyword(e.target.value)} placeholder="商家名稱或關鍵字" />
            </div>
            {scope === 'card_merchant' && (
              <div className="field">
                <span className="label">卡片 / 末四碼</span>
                <input value={card} onChange={(e) => setCard(e.target.value)} placeholder="例如：玉山卡 或 8899" />
              </div>
            )}
            {scope === 'amount_range' && (
              <div className="field">
                <span className="label">金額區間</span>
                <input
                  inputMode="decimal"
                  placeholder="最低"
                  style={{ width: 84, minWidth: 0, flex: '0 1 84px', textAlign: 'right' }}
                  value={minAmount}
                  onChange={(e) => setMinAmount(e.target.value)}
                />
                <span className="muted">～</span>
                <input
                  inputMode="decimal"
                  placeholder="最高"
                  style={{ width: 84, minWidth: 0, flex: '0 1 84px', textAlign: 'right' }}
                  value={maxAmount}
                  onChange={(e) => setMaxAmount(e.target.value)}
                />
                {defaultAmount > 0 && <span className="muted" style={{ fontSize: '0.75rem' }}>原金額 <Amount minor={toMinor(defaultAmount, currency)} currency={currency} /></span>}
              </div>
            )}
          </div>
          <div className="section-title">套用內容</div>
          <div className="list">
            <div className="field"><span className="label">分類</span>
              <CustomSelect aria-label="規則分類" value={categoryId} onChange={setCategoryId} options={[
                { value: '', label: '維持原分類' },
                ...categories.filter((c) => c.kind === kind && !c.archived).map((c) => ({ value: c.id, label: categoryLabel(catMap, c.id) })),
              ]} />
            </div>
            <div className="field"><span className="label">帳戶</span>
              <CustomSelect aria-label="規則帳戶" value={accountId} onChange={setAccountId} options={[
                { value: '', label: '維持原帳戶' },
                ...accounts.filter((a) => a.type !== 'loan').map((a) => ({ value: a.id, label: a.name })),
              ]} />
            </div>
          </div>
        </>
      )}
    </Sheet>
  );
}
