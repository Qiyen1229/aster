import { useState } from 'react';
import { categoryLabel, useAccounts, useCategories, useTags } from '@/app/hooks';
import { db } from '@/db/schema';
import type { Transaction } from '@/db/types';
import { fromMinor } from '@/domain/money';
import { addDays, todayKey } from '@/domain/period';
import { evaluateDraftContext } from '@/services/autocat';
import { resolveDraft } from '@/services/quickentry';
import { previewAutoBook, type InboxRaw } from '@/services/inbox';
import { AppliedRuleList, CONFIDENCE_LABEL, formatDecisionReason, formatFriendlyDriftWarning, INBOX_DISPOSITION_LABEL } from '@/features/inbox/InboxDecisionUI';
import { SelectField, TextField } from '@/ui/form';

type SimSource = 'notify' | 'email' | 'applepay' | 'line';

interface DryRunDiff {
  tx: Transaction;
  oldCategoryId: string;
  newCategoryId?: string;
  oldAccountId: string;
  newAccountId?: string;
  ruleLabel: string;
  isShadow: boolean;
}

export function RulesSimulatorTab() {
  const { map: catMap } = useCategories();
  const { map: accMap } = useAccounts();
  const { map: tagMap } = useTags();

  const [source, setSource] = useState<SimSource>('notify');
  const [card, setCard] = useState('');
  const [text, setText] = useState('');
  const [amount, setAmount] = useState('');
  const [currency, setCurrency] = useState('');
  const [simBusy, setSimBusy] = useState(false);
  const [simResult, setSimResult] = useState<Awaited<ReturnType<typeof previewAutoBook>> | null>(null);
  const [simError, setSimError] = useState('');

  const [dryBusy, setDryBusy] = useState(false);
  const [drySummary, setDrySummary] = useState<{ scanned: number; diffs: DryRunDiff[] } | null>(null);

  const runSimulation = async () => {
    setSimBusy(true);
    setSimError('');
    setSimResult(null);
    try {
      const mappedSource: InboxRaw['source'] = source === 'line' ? 'notify' : source;
      const effectiveCard = source === 'line' ? (card.trim() || 'LINE') : card.trim();
      setSimResult(await previewAutoBook(text.trim(), effectiveCard, '', {
        source: mappedSource,
        amount: amount.trim() || undefined,
        currency: currency || undefined,
      }));
    } catch (err) {
      setSimError(err instanceof Error ? err.message : '無法完成規則試跑');
    } finally {
      setSimBusy(false);
    }
  };

  const runDryRun = async () => {
    setDryBusy(true);
    try {
      const since = addDays(todayKey(), -90);
      const txs = await db.transactions.where('date').aboveOrEqual(since).toArray();
      const live = txs.filter(
        (t) => !t.deletedAt && (t.type === 'expense' || t.type === 'income') && !t.stockTradeId && !t.dividendId,
      );
      const diffs: DryRunDiff[] = [];
      for (const tx of live) {
        const rawText = [tx.merchant, tx.note].filter(Boolean).join(' ');
        const kind = tx.type as 'expense' | 'income';
        const amount = fromMinor(tx.amountMinor, tx.currency).toNumber();
        const ctx = { merchant: tx.merchant, currency: tx.currency, projectId: tx.projectId, hour: new Date(tx.ts).getHours() };
        const draft = await resolveDraft({ kind, amount, date: tx.date, dateGiven: true, note: tx.note, raw: rawText }, tx.accountId, rawText, tx.merchant, ctx);
        const ids = draft.appliedRuleIds;
        const rules = ids?.category || ids?.account
          ? await db.rules.bulkGet([...new Set([ids.category, ids.account].filter((id): id is string => Boolean(id)))])
          : [];
        const shadow = rules.length ? undefined : (await evaluateDraftContext({ rawText, kind, amount, ...ctx })).shadowPredictions[0]?.rule;
        const nextCat = ids?.category ? draft.categoryId : shadow?.categoryId;
        const nextAcc = ids?.account ? draft.accountId : shadow?.accountId;
        const catChanged = Boolean(nextCat && nextCat !== tx.categoryId);
        const accChanged = Boolean(nextAcc && nextAcc !== tx.accountId);
        if (catChanged || accChanged) {
          diffs.push({
            tx,
            oldCategoryId: tx.categoryId,
            newCategoryId: catChanged ? nextCat : undefined,
            oldAccountId: tx.accountId,
            newAccountId: accChanged ? nextAcc : undefined,
            ruleLabel: shadow ? (shadow.name || shadow.rawKeyword || shadow.merchantAlias || shadow.id)
              : rules.map((rule) => rule?.keyword || rule?.merchantAlias || rule?.id).filter(Boolean).join('、'),
            isShadow: Boolean(shadow),
          });
        }
      }
      setDrySummary({ scanned: live.length, diffs });
    } finally {
      setDryBusy(false);
    }
  };

  const confidence = simResult?.confidence;
  const reasons = simResult?.decisionReasons ?? [];

  return (
    <div data-testid="rules-simulator-tab">
      <div className="section-title">模擬輸入</div>
      <div className="list">
        <SelectField
          label="來源"
          value={source}
          onChange={setSource}
          options={[
            { value: 'notify', label: '手機通知 (notify)' },
            { value: 'email', label: 'Email (email)' },
            { value: 'applepay', label: 'Apple Pay (applepay)' },
            { value: 'line', label: 'LINE (line)' },
          ]}
        />
        <TextField label="卡片 / 末四碼" value={card} onChange={setCard} placeholder="例如：玉山 Unicard 或 8899" />
        <TextField label="通知 / 交易文字" value={text} onChange={setText} placeholder="例如：於 全聯福利中心 消費 NT$320" />
        <TextField label="金額" value={amount} onChange={setAmount} placeholder="選填，例如 320" />
        <SelectField
          label="幣別"
          value={currency}
          onChange={setCurrency}
          options={[
            { value: '', label: '依通知判斷' },
            { value: 'TWD', label: 'TWD 新台幣' },
            { value: 'USD', label: 'USD 美元' },
            { value: 'JPY', label: 'JPY 日圓' },
            { value: 'EUR', label: 'EUR 歐元' },
            { value: 'HKD', label: 'HKD 港幣' },
            { value: 'CNY', label: 'CNY 人民幣' },
          ]}
        />
      </div>

      <div style={{ display: 'flex', gap: 8, margin: '8px 0 12px', flexWrap: 'wrap' }}>
        <button type="button" className="btn" disabled={simBusy || (!text.trim() && !amount.trim())} onClick={() => void runSimulation()}>
          {simBusy ? '模擬中…' : '執行模擬預覽'}
        </button>
        <button type="button" className="btn secondary" disabled={dryBusy} onClick={() => void runDryRun()}>
          {dryBusy ? '試跑中…' : '近 90 天歷史資料 Dry-run'}
        </button>
      </div>

      {simError && <div className="card" role="alert">{simError}</div>}
      {simResult && (
        <div className="card" data-testid="simulator-preview-result" role="status" style={{ marginBottom: 12 }}>
          <div style={{ fontWeight: 700, marginBottom: 6 }}>{INBOX_DISPOSITION_LABEL[simResult.disposition.action]}</div>
          <div style={{ display: 'grid', gap: 4, fontSize: '0.86rem' }}>
            <div data-testid="simulator-disposition-reason">{simResult.disposition.reason}</div>
            {!simResult.checkedPending && <div className="muted">無法取得待處理通知，仍會比對本機帳本。</div>}
            {simResult.merchantAlias && <div>商家別名：{simResult.merchantAlias}</div>}
            {simResult.drafts.map((draft, index) => (
              <div key={index} className="inbox-note-bar" style={{ textAlign: 'start' }}>
                <div>{draft.note || '帳目草稿'} · {draft.amount} {draft.currency ?? accMap.get(draft.accountId)?.currency ?? ''}</div>
                <div>{[
                  draft.categoryId ? categoryLabel(catMap, draft.categoryId) : '',
                  accMap.get(draft.accountId)?.name ?? '未選帳戶',
                  draft.toAccountId ? `轉至 ${accMap.get(draft.toAccountId)?.name ?? draft.toAccountId}` : '',
                ].filter(Boolean).join(' · ')}</div>
                {draft.tagIds.some((id) => tagMap.has(id)) && (
                  <div>標籤：{draft.tagIds.map((id) => tagMap.get(id)?.name).filter(Boolean).join('、')}</div>
                )}
                <AppliedRuleList fields={draft.appliedRuleIds} />
              </div>
            ))}
            {confidence && (
              <div>信心等級：{CONFIDENCE_LABEL[confidence]}</div>
            )}
            {reasons.length > 0 && (
              <div>決策理由：{reasons.map(formatDecisionReason).join('、')}</div>
            )}
            {simResult.secondCandidate && (
              <div>第二候選：{simResult.secondCandidate.label}</div>
            )}
            {simResult.shadowMatch && (
              <div style={{ color: 'var(--accent-text)' }}>觀察期預測：{simResult.shadowMatch.label}</div>
            )}
            {simResult.driftWarning && (
              <div style={{ color: 'var(--warning, #b45309)' }}>{formatFriendlyDriftWarning(simResult.driftWarning)}</div>
            )}
          </div>
        </div>
      )}

      {drySummary && (
        <div className="card" data-testid="dryrun-result">
          <div style={{ fontWeight: 700, marginBottom: 6 }}>近 90 天歷史資料 Dry-run（唯讀）</div>
          <p className="muted" style={{ fontSize: '0.84rem', margin: '0 0 8px' }}>
            共掃描 {drySummary.scanned} 筆近 90 天帳目，有 {drySummary.diffs.length} 筆分類或帳戶會受影響。
            歷史帳目缺少原始通知與卡片，只比對可還原的條件。
          </p>
          {drySummary.diffs.length === 0 ? (
            <div className="muted" style={{ fontSize: '0.84rem' }}>沒有歷史帳目會改變分類或帳戶。</div>
          ) : (
            <div className="list">
              {drySummary.diffs.slice(0, 50).map((d) => (
                <div key={d.tx.id} className="row">
                  <div className="row-main">
                    <div className="row-title">
                      {d.tx.date} · {d.tx.merchant || d.tx.note || '（無備註）'}
                      {d.isShadow ? '（觀察期）' : ''}
                    </div>
                    <div className="row-sub" style={{ whiteSpace: 'normal' }}>
                      規則：{d.ruleLabel}
                      {d.newCategoryId && ` · 分類：${categoryLabel(catMap, d.oldCategoryId)} → ${categoryLabel(catMap, d.newCategoryId)}`}
                      {d.newAccountId && ` · 帳戶：${accMap.get(d.oldAccountId)?.name ?? d.oldAccountId} → ${accMap.get(d.newAccountId)?.name ?? d.newAccountId}`}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
