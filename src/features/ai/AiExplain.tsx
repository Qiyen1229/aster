/**
 * 「Cilo 解說」卡片：專案、帳戶、週報／月報共用同一個殼（按鈕、載入、快取提示、結果排版）。
 *  - AiExplainCard：專案、帳戶等頁面；build() 回傳 domain/aisummary 整理的去識別化統計
 *  - AiInsightsCard：週報／月報；送出的是 domain/aisummary.periodToAi 整理的分類層級統計
 * 結果快取在本機，同樣的資料不會重複扣額度。
 */
import { AiMark } from '@/ui/Icon';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '@/db/schema';
import { useCategories } from '@/app/hooks';
import { periodToAi } from '@/domain/aisummary';
import { currencyInfo } from '@/domain/money';
import { todayKey, type DateKey } from '@/domain/period';
import { aiInsights, quotaLabel, type AiQuota, type InsightsValue } from '@/services/ai';
import { loadSummary, summaryRange, summaryTitle, type SummaryUnit } from '@/services/summary';
import { useSettings } from '@/stores/settings';
import { Hint } from '@/ui/Hint';
import { Collapse } from '@/ui/Collapse';

type Run = (force: boolean) => Promise<{ value: InsightsValue; cached: boolean; quota?: AiQuota }>;

/** 共用殼：沒開 AI 時引導去設定；開了就於捲動進畫面時自動解讀（快取未命中才扣額度），資料變動或失敗時才顯示重新分析。 */
function ExplainShell({ title, hint, offHint, run, resetKey, margin, footer }: {
  title: ReactNode; hint: string; offHint: string; runLabel?: string; run: Run; resetKey: string; margin: 'top' | 'bottom'; footer: string;
}) {
  const navigate = useNavigate();
  const enabled = useSettings((s) => !!s.ai?.enabled && !!s.ai?.allowData);
  const latestTxMs = useLiveQuery(async () => {
    const last = await db.transactions.orderBy('updatedAt').last();
    return last?.updatedAt ?? 0;
  }, []) ?? 0;
  const [res, setRes] = useState<{ v: InsightsValue; cached: boolean; quota?: string; key: string; analyzedTxMs: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const cardRef = useRef<HTMLElement>(null);
  const autoTriggeredKey = useRef<string | null>(null);
  const shown = res?.key === resetKey ? res : null;
  const dataChanged = !!shown && latestTxMs > shown.analyzedTxMs;
  const style = margin === 'top' ? { marginTop: 12 } : { marginBottom: 12 };

  const go = async (force: boolean) => {
    setBusy(true); setErr('');
    try {
      const r = await run(force);
      setRes({ v: r.value, cached: r.cached, quota: r.quota ? quotaLabel(r.quota) : undefined, key: resetKey, analyzedTxMs: latestTxMs });
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };

  useEffect(() => {
    if (!enabled || busy || shown || autoTriggeredKey.current === resetKey) return;
    const el = cardRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      autoTriggeredKey.current = resetKey;
      void go(false);
      return;
    }
    const obs = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting) && autoTriggeredKey.current !== resetKey) {
        autoTriggeredKey.current = resetKey;
        obs.disconnect();
        void go(false);
      }
    }, { threshold: 0.1 });
    obs.observe(el);
    return () => obs.disconnect();
  }, [enabled, resetKey, busy, shown]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!enabled) {
    return (
      <section className="card" style={style}>
        <Hint id="ai.explain" title={title} hint={`${offHint}需要先在設定允許 Cilo 分析收支統計。`} />
        <button className="btn small tinted" style={{ marginTop: 8 }} onClick={() => navigate('/settings/ai')}>前往 Cilo設定</button>
      </section>
    );
  }
  return (
    <section ref={cardRef} className="card" style={style} aria-live="polite">
      <Hint id="ai.explain" title={title} hint={hint}
        right={busy ? <span className="muted" style={{ fontSize: '0.78rem' }}>分析中…</span>
          : (dataChanged || err) ? <button className="btn small" onClick={() => void go(!!shown)}>{err ? '重試' : '重新分析'}</button>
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
  return (
    <ExplainShell title={<><AiMark /> Cilo 白話解讀你的資產狀況</>} hint="讓 Cilo 用幾句話說明這一期的重點與建議；同一期結果會快取，不會重複扣額度。" offHint="讓 Cilo 用幾句話說明這一期的重點與建議。"
      runLabel="請 Cilo 解讀" resetKey={`${unit}:${anchor}`} margin="top" footer="Cilo 的解讀僅供參考。"
      run={async (force) => {
        const sum = await loadSummary(unit, anchor, todayKey());
        const label = summaryTitle(unit, summaryRange(unit, anchor).range) + (unit === 'week' ? '（週）' : '');
        return aiInsights(label, periodToAi(sum, cats, label, base, currencyInfo(base).exp), force);
      }} />
  );
}
