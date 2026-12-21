/**
 * 「Cilo 解說」卡片：專案、帳戶、週報／月報共用同一個殼（按鈕、載入、快取提示、結果排版）。
 *  - AiExplainCard：專案、帳戶等頁面；build() 回傳 domain/aisummary 整理的去識別化統計
 *  - AiInsightsCard：週報／月報；送出的是 domain/aisummary.periodToAi 整理的分類層級統計
 * 結果快取在本機，同樣的資料不會重複扣額度。
 */
import { AiMark } from '@/ui/Icon';
import { useEffect, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '@/db/schema';
import { useCategories } from '@/app/hooks';
import { periodToAi } from '@/domain/aisummary';
import { currencyInfo } from '@/domain/money';
import { todayKey, type DateKey } from '@/domain/period';
import { aiInsights, quotaLabel, readCachedAiInsights, type AiQuota, type InsightsValue } from '@/services/ai';
import { loadSummary, summaryRange, summaryTitle, type SummaryUnit } from '@/services/summary';
import { useSettings } from '@/stores/settings';
import { Hint } from '@/ui/Hint';
import { Collapse } from '@/ui/Collapse';

type Run = (force: boolean) => Promise<{ value: InsightsValue; cached: boolean; quota?: AiQuota }>;
type ReadCached = () => Promise<{ value: InsightsValue; cached: boolean; quota?: AiQuota } | null>;

/** 共用殼：沒開 AI 時引導去設定；開了若已有 24 小時快取直接顯示（不扣額度），快取未命中則由使用者點擊按鈕才呼叫 API。 */
function ExplainShell({ title, hint, offHint, runLabel = '請 Cilo 解讀', run, readCached, resetKey, margin, footer }: {
  title: ReactNode; hint: string; offHint: string; runLabel?: string; run: Run; readCached?: ReadCached; resetKey: string; margin: 'top' | 'bottom'; footer: string;
}) {
  const navigate = useNavigate();
  const enabled = useSettings((s) => !!s.ai?.enabled && !!s.ai?.allowData);
  const latestTxMs = useLiveQuery(async () => {
    let max = 0;
    await db.transactions.each((t) => {
      if (t.updatedAt > max) max = t.updatedAt;
    });
    return max;
  }, []);
  const [res, setRes] = useState<{ v: InsightsValue; cached: boolean; quota?: string; key: string; analyzedTxMs: number | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const shown = res?.key === resetKey ? res : null;
  const dataChanged = !!shown && shown.analyzedTxMs !== null && latestTxMs !== undefined && latestTxMs > shown.analyzedTxMs;
  const style = margin === 'top' ? { marginTop: 12 } : { marginBottom: 12 };

  const go = async (force: boolean) => {
    setBusy(true); setErr('');
    try {
      const r = await run(force);
      setRes({ v: r.value, cached: r.cached, quota: r.quota ? quotaLabel(r.quota) : undefined, key: resetKey, analyzedTxMs: latestTxMs ?? null });
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };

  useEffect(() => {
    if (!enabled || !readCached) return;
    let cancelled = false;
    void readCached().then((hit) => {
      if (cancelled || !hit) return;
      setRes((prev) => (prev?.key === resetKey ? prev : { v: hit.value, cached: true, key: resetKey, analyzedTxMs: latestTxMs ?? null }));
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [enabled, resetKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (latestTxMs === undefined) return;
    setRes((prev) => (prev && prev.analyzedTxMs === null ? { ...prev, analyzedTxMs: latestTxMs } : prev));
  }, [latestTxMs]);

  if (!enabled) {
    return (
      <section className="card" style={style}>
        <Hint id="ai.explain" title={title} hint={`${offHint}需要先在設定允許 Cilo 分析收支統計。`} />
        <button className="btn small tinted" style={{ marginTop: 8 }} onClick={() => navigate('/settings/ai')}>前往 Cilo 設定</button>
      </section>
    );
  }
  return (
    <section className="card" style={style} aria-live="polite">
      <Hint id="ai.explain" title={title} hint={hint}
        right={busy ? <span className="muted" style={{ fontSize: '0.78rem' }}>分析中…</span>
          : !shown ? <button className="btn small tinted" onClick={() => void go(false)}>{err ? '重試' : runLabel}</button>
            : (dataChanged || err) ? <button className="btn small" onClick={() => void go(true)}>{err ? '重試' : '重新分析'}</button>
              : undefined} />
      {err && <p className="row-sub" style={{ color: 'var(--danger)', whiteSpace: 'normal' }}>{err}</p>}
      <Collapse open={!!shown}>
        {shown && (
          <div style={{ marginTop: 8 }}>
            <div className="row-title">{shown.v.headline}</div>
            <ul style={{ margin: '6px 0 6px 18px', padding: 0 }}>{shown.v.points.map((p, i) => <li key={i}>{p}</li>)}</ul>
            {shown.v.suggestion && <p style={{ margin: '6px 0' }}>💡 {shown.v.suggestion}</p>}
            <p className="row-sub" style={{ whiteSpace: 'normal' }}>{shown.cached ? '使用先前的分析結果（未扣額度）' : shown.quota ?? ''}　{footer}</p>
          </div>
        )}
      </Collapse>
    </section>
  );
}

export function AiInsightsCard({ unit, anchor }: { unit: SummaryUnit; anchor: DateKey }) {
  const base = useSettings((s) => s.baseCurrency);
  const { map: cats } = useCategories();
  const buildInput = async () => {
    const sum = await loadSummary(unit, anchor, todayKey());
    const label = summaryTitle(unit, summaryRange(unit, anchor).range) + (unit === 'week' ? '（週）' : '');
    return { label, data: periodToAi(sum, cats, label, base, currencyInfo(base).exp) };
  };
  return (
    <ExplainShell title={<><AiMark /> Cilo 白話解讀你的資產狀況</>} hint="點擊後讓 Cilo 說明這一期的重點與建議；同一期結果會快取 24 小時，不會重複扣額度。" offHint="讓 Cilo 用幾句話說明這一期的重點與建議。"
      runLabel="請 Cilo 解讀" resetKey={`${unit}:${anchor}`} margin="top" footer="Cilo 的解讀僅供參考。"
      readCached={async () => {
        const { label, data } = await buildInput();
        return readCachedAiInsights(label, data);
      }}
      run={async (force) => {
        const { label, data } = await buildInput();
        return aiInsights(label, data, force);
      }} />
  );
}
