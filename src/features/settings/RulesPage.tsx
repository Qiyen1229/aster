/**
 * 自動分類規則：備註／商家文字 → 分類（可加標籤）。
 * 包含三頁籤：規則清單（含生命週期狀態與信心度）、規則模擬器（含近 90 天歷史 Dry-run）、規則健康儀表板。
 */
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '@/db/schema';
import type { CategoryRule, RuleStatus } from '@/db/types';
import { useAccounts, useCategories } from '@/app/hooks';
import { computeRuleConfidence } from '@/services/decisionLog';
import { CONFIDENCE_LABEL } from '@/features/inbox/InboxDecisionUI';
import { EmptyState, Segmented } from '@/ui/controls';
import { Disclosure } from '@/ui/Collapse';
import { Icon } from '@/ui/Icon';
import { blankRule, RULE_MATCH_LABEL, RuleEditorSheet, ruleTargetSummary, type RuleDraft } from './RuleEditorSheet';
import { RulesSimulatorTab } from './RulesSimulatorTab';
import { RULE_STATUS_LABEL, RulesHealthTab } from './RulesHealthTab';

type ToolsTab = 'simulator' | 'health';

function effectiveStatus(r: CategoryRule): RuleStatus {
  if (r.status === 'retired') return 'retired';
  if (r.enabled === false) return 'paused';
  return r.status ?? 'active';
}

export default function RulesPage() {
  const navigate = useNavigate();
  const { map: catMap } = useCategories();
  const { map: accMap } = useAccounts();
  const rules = (useLiveQuery(() => db.rules.orderBy('priority').toArray(), []) ?? []).filter((r) => !r.deletedAt);
  const [toolTab, setToolTab] = useState<ToolsTab>('simulator');
  const [draft, setDraft] = useState<RuleDraft | null>(null);
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | RuleStatus>('all');

  const statusCounts = rules.reduce<Record<RuleStatus, number>>(
    (acc, r) => {
      const st = effectiveStatus(r);
      acc[st] = (acc[st] ?? 0) + 1;
      return acc;
    },
    { active: 0, shadow: 0, candidate: 0, paused: 0, retired: 0 },
  );
  const qLower = query.trim().toLowerCase();
  const filteredRules = rules.filter((r) => {
    const st = effectiveStatus(r);
    if (statusFilter !== 'all' && st !== statusFilter) return false;
    if (!qLower) return true;
    const catName = r.categoryId ? (catMap.get(r.categoryId)?.name ?? '') : '';
    return [r.keyword, r.merchantAlias, r.renameNote, r.card, r.source, catName]
      .some((f) => (f ?? '').toLowerCase().includes(qLower));
  });

  return (
    <main className="page">
      <header className="topbar">
        <button className="icon-btn" aria-label="返回" onClick={() => navigate(-1)}><Icon name="chevronL" /></button>
        <h1>自動分類規則</h1>
        <button className="icon-btn" aria-label="新增規則" onClick={() => setDraft(blankRule())}><Icon name="plus" /></button>
      </header>

      {rules.length === 0 ? (
        <EmptyState emoji="🪄" title="還沒有規則" text="例如：「全聯」→ 日用品、「遠東百貨板橋分公司」→ 牛肉麵 · 晚餐。" action={<button className="btn small" onClick={() => setDraft(blankRule())}>新增規則</button>} />
      ) : (
        <>
          {rules.length > 8 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 12 }}>
              <input
                type="search"
                className="input"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜尋關鍵字、改名、卡別…"
                aria-label="搜尋規則"
              />
              <div className="wrap-chips">
                <button type="button" className="pill" aria-pressed={statusFilter === 'all'} onClick={() => setStatusFilter('all')}>
                  全部（{rules.length}）
                </button>
                {(['active', 'shadow', 'paused', 'retired'] as const).map((st) => statusCounts[st] > 0 && (
                  <button key={st} type="button" className="pill" aria-pressed={statusFilter === st} onClick={() => setStatusFilter(st)}>
                    {RULE_STATUS_LABEL[st]}（{statusCounts[st]}）
                  </button>
                ))}
              </div>
            </div>
          )}
          {filteredRules.length === 0 ? (
            <div className="card muted">沒有符合篩選條件的規則。</div>
          ) : (
            <div className="list">
              {filteredRules.map((r) => {
                const st = effectiveStatus(r);
                const conf = computeRuleConfidence(r);
                return (
                  <div
                    key={r.id}
                    className="row"
                    role="button"
                    tabIndex={0}
                    onClick={() => setDraft({ ...r })}
                    onKeyDown={(ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); setDraft({ ...r }); } }}
                    style={{
                      cursor: 'pointer',
                      flexWrap: 'wrap',
                      rowGap: 6,
                      opacity: st === 'paused' || st === 'retired' ? 0.65 : 1,
                    }}
                  >
                    <div className="row-main">
                      <div className="row-title" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                        <span>「{r.keyword || r.merchantAlias || '情境規則'}」→ {ruleTargetSummary(r, catMap)}</span>
                        <span
                          className="pill"
                          data-testid={`rule-status-${r.id}`}
                          style={{
                            height: 22,
                            fontSize: '0.72rem',
                            padding: '0 8px',
                            background: st === 'active' ? 'var(--accent-soft)' : 'var(--surface-2)',
                            color: st === 'active' ? 'var(--accent-text)' : 'var(--text-2)',
                          }}
                        >
                          {RULE_STATUS_LABEL[st]}
                        </span>
                      </div>
                      <div className="row-sub" style={{ whiteSpace: 'normal' }}>
                        {RULE_MATCH_LABEL[r.match]} · {r.kind === 'any' ? '支出與收入' : r.kind === 'expense' ? '支出' : '收入'} · 優先 {r.priority} · 信心 {Math.round(conf.score * 100)}% ({CONFIDENCE_LABEL[conf.level]})
                        {r.hits ? ` · 已套用 ${r.hits} 次` : ''}
                        {r.tagIds?.length ? ` · ${r.tagIds.length} 個標籤` : ''}
                        {r.accountId && accMap.get(r.accountId) ? ` · 帳戶：${accMap.get(r.accountId)!.name}` : ''}
                        {r.card ? ` · 卡：${r.card}` : ''}
                        {r.source ? ` · 來源：${r.source}` : ''}
                      </div>
                    </div>
                    <Icon name="chevronR" className="row-chev" />
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}

      <Disclosure
        summary="進階工具（規則模擬器／規則健康）"
        className="set-details"
        style={{ marginTop: 14 }}
        focusIds={['rules.simulator', 'rules.health']}
      >
        <div style={{ margin: '10px 0 12px' }} data-setting-id="rules.simulator">
          <Segmented
            value={toolTab}
            ariaLabel="進階規則工具"
            onChange={setToolTab}
            options={[
              { value: 'simulator', label: '規則模擬器' },
              { value: 'health', label: '規則健康' },
            ]}
          />
        </div>
        <div data-setting-id="rules.health">
          {toolTab === 'simulator' ? <RulesSimulatorTab /> : <RulesHealthTab onEditRule={(d) => setDraft(d)} />}
        </div>
      </Disclosure>

      <RuleEditorSheet draft={draft} onChange={setDraft} onClose={() => setDraft(null)} />
    </main>
  );
}
