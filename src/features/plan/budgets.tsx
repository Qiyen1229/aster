/**
 * 預算：月／週／自訂週期、總額或分類／專案預算、結轉、警示門檻。
 * 卡片顯示進度條、剩餘金額、剩餘天數、今日可用（動態每日額度）、推估期末花費、超支警示。
 */
import { useEffect, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '@/db/schema';
import type { Budget } from '@/db/types';
import { computeBudgets, createSuggestedBudgets, deleteBudget, listBudgetExpenses, saveBudget, suggestBudgets, type BudgetView } from '@/db/repo/plan';
import { expenseContribution } from '@/domain/ledger';
import { forecastBudget } from '@/domain/budgetwarn';
import { formatMoney, fromMinor, toMinor } from '@/domain/money';
import { WhyToggle } from '../insights/WhyToggle';
import { evaluate } from '@/domain/calc-expr';
import { todayKey } from '@/domain/period';
import { useCategories, useProjects } from '@/app/hooks';
import { useSettings } from '@/stores/settings';
import { snackUndo, useUI, ask } from '@/stores/ui';
import { Amount, EmptyState, Segmented, SkeletonRows } from '@/ui/controls';
import { AmountField, CategoryField, DateField, SelectField, SwitchField, TextField } from '@/ui/form';
import { Sheet } from '@/ui/Sheet';
import { SwipeRow } from '@/ui/SwipeRow';
import { useSwipeDelete } from '@/ui/useSwipeDelete';
import { CatIcon, Icon } from '@/ui/Icon';
import { SectionHead } from './PlanPage';
import { useScreenDetail } from '@/stores/screenContext';

export default function BudgetSection() {
  const [edit, setEdit] = useState<Budget | 'new' | null>(null);
  const { pendingIds, requestDelete } = useSwipeDelete();
  const monthStartDay = useSettings((s) => s.monthStartDay);
  const tick = useLiveQuery(() => db.transactions.count(), []);
  const budgets = useLiveQuery(() => db.budgets.toArray(), []);
  const views = useLiveQuery(() => computeBudgets(), [tick, budgets, monthStartDay]);
  const base = useSettings((s) => s.baseCurrency);
  // 讓 AI 對話知道各預算的使用率（只有預算名稱與百分比）：說「把快超支的預算調高」時才對得到
  const hot = (views ?? []).map((v) => ({ name: v.budget.name, pct: Math.round(v.status.pct) })).filter((x) => x.pct >= 80).sort((a, b) => b.pct - a.pct).slice(0, 6);
  useScreenDetail(views ? `專案與預算 → 預算：共 ${views.length} 個預算${hot.length ? `，已用 80% 以上：${hot.map((x) => `${x.name} ${x.pct}%`).join('、')}` : '，使用率都在 80% 以下'}` : null);

  /** 依過去 3 個完整月份的實際支出：建立每月總預算與花費最多的 5 個分類（可復原） */
  const suggestAll = async () => {
    const sug = await suggestBudgets();
    if (!sug.total) { useUI.getState().showSnack({ text: '還沒有足夠的歷史帳目（需要至少一個完整月份的支出）' }); return; }
    const ids = await createSuggestedBudgets(sug, base);
    if (!ids.length) { useUI.getState().showSnack({ text: '這些預算都已經有了' }); return; }
    snackUndo(`已依過去 ${sug.monthsUsed} 個月的花費建立 ${ids.length} 個預算`, async () => { for (const id of ids) await deleteBudget(id); });
  };

  return (
    <>
      <SectionHead title="預算" onAdd={() => setEdit('new')} />
      {!views ? <SkeletonRows /> : views.length === 0 ? (
        <EmptyState emoji="🎯" title="還沒有預算" text="先設一個「每月總預算」，再為容易超支的分類（飲食、購物）各設一個。已有幾個月的帳目，可以直接依實際花費建立。"
          action={(
            <span style={{ display: 'inline-flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
              <button className="btn small" onClick={() => void suggestAll()}>依過去花費建立</button>
              <button className="btn small secondary" onClick={() => setEdit('new')}>自己設定</button>
            </span>
          )} />
      ) : views.filter((v) => !pendingIds.has(v.budget.id)).map((v) => (
        <div key={v.budget.id}>
          <SwipeRow collapse onTap={() => setEdit(v.budget)}
            onDelete={() => requestDelete(v.budget.id, v.budget.name, () => deleteBudget(v.budget.id))}>
            <BudgetCard v={v} />
          </SwipeRow>
          <BudgetWarnNote v={v} />
        </div>
      ))}
      {budgets && budgets.some((b) => !b.active && !pendingIds.has(b.id)) && (
        <>
          <div className="section-title">已停用</div>
          <div className="list">
            {budgets.filter((b) => !b.active && !pendingIds.has(b.id)).map((b) => (
              <SwipeRow key={b.id} flat collapse onTap={() => setEdit(b)}
                onDelete={() => requestDelete(b.id, b.name, () => deleteBudget(b.id))}>
                <div className="row"><span className="row-main">{b.name}</span><span className="muted">停用中</span></div>
              </SwipeRow>
            ))}
          </div>
        </>
      )}
      <BudgetSheet open={edit !== null} budget={edit === 'new' ? undefined : edit ?? undefined} onClose={() => setEdit(null)} />
    </>
  );
}

/** 預算預警：照目前花法會超支時，在卡片下方顯示一行提示與白話說明（本機規則計算，不使用 AI） */
function BudgetWarnNote({ v }: { v: BudgetView }) {
  const w = forecastBudget({ id: v.budget.id, name: v.budget.name, limit: v.status.limit, spent: v.status.spent, period: v.period, today: todayKey(), projected: v.projection.projected }, (m) => formatMoney(m, v.budget.currency, { decimals: 0 }));
  if (!w) return null;
  return (
    <div className="insight-card card" style={{ ['--lv' as string]: w.level === 'over' ? 'var(--danger)' : 'var(--warning)', marginTop: -4 }}>
      <div className="insight-title">{w.level === 'over' ? '⚠️' : '🔔'} {w.title}</div>
      <WhyToggle id={w.id} why={w.why} tip={w.tip} />
    </div>
  );
}

function BudgetCard({ v }: { v: BudgetView }) {
  const { status: s, budget: b } = v;
  const [showExpenses, setShowExpenses] = useState(false);
  const [expenseLimit, setExpenseLimit] = useState(20);
  const expenses = useLiveQuery(() => showExpenses ? listBudgetExpenses(b, v.period) : undefined,
    [showExpenses, b, v.period.start, v.period.end]);
  const cats = useCategories();
  const color = s.level === 'over' ? 'var(--danger)' : s.level === 'warn' ? 'var(--warning)' : 'var(--accent)';
  const cat = b.categoryId ? cats.map.get(b.categoryId) : undefined;
  const badgeTone = s.level === 'over' ? 'danger' : s.level === 'warn' ? 'warn' : 'gold';
  return (
    <div className="card plan-card" style={{ display: 'block', width: '100%', textAlign: 'left' }}>
      <div className="plan-card-head">
        <span className="cat-icon sm" style={{ ['--c' as string]: cat?.color }} aria-hidden="true"><CatIcon icon={cat?.icon ?? 'target'} size={16} /></span>
        <div className="row-main">
          <div className="plan-card-title">{b.name}</div>
          <div className="row-sub">{v.period.start.slice(5).replace('-', '/')} – {v.period.end.slice(5).replace('-', '/')} · 剩 {s.daysLeft} 天{b.rollover && v.carryIn ? ` · 結轉 ${v.carryIn > 0 ? '+' : ''}${fromMinor(v.carryIn, b.currency).toFixed(0)}` : ''}</div>
        </div>
        <span className={`plan-card-badge ${badgeTone}`}>{s.level === 'over' ? '已超支' : `已用 ${Math.round(s.pct)}%`}</span>
      </div>
      <div className="plan-card-hero">
        <span className="plan-card-amt num"><Amount minor={s.remaining} currency={b.currency} tone="none" className={s.remaining < 0 ? 'danger' : ''} /></span>
        <span className="plan-card-of num">{s.remaining < 0 ? '超支' : '剩餘'} / <Amount minor={s.limit} currency={b.currency} tone="none" /></span>
      </div>
      <div className="bar" role="progressbar" aria-valuenow={Math.round(s.pct)} aria-valuemin={0} aria-valuemax={100} aria-label={`${b.name} 使用率`}>
        <i style={{ width: `${Math.min(100, s.pct)}%`, ['--c' as string]: color }} />
      </div>
      <div className="plan-card-foot num">
        <span>已花 <Amount minor={s.spent} currency={b.currency} tone="none" /></span>
        <button type="button" className="touch-action-text" onClick={() => { setExpenseLimit(20); setShowExpenses(true); }}>
          查看預算支出 <Icon name="chevronR" size={14} />
        </button>
      </div>
      <Sheet open={showExpenses} onClose={() => setShowExpenses(false)} title={`${b.name}的支出`}>
        {!expenses ? <SkeletonRows n={2} /> : !expenses.length ? <EmptyState emoji="" title="本期尚無預算支出" /> : (
          <div className="list">
            {expenses.slice(0, expenseLimit).map((tx) => <button key={tx.id} type="button" className="row touch-action-row"
              onClick={() => { setShowExpenses(false); useUI.getState().editTx(tx.id); }}>
              <span className="row-main"><span className="row-title">{tx.note || tx.merchant || cats.map.get(tx.categoryId)?.name || '帳目'}</span>
                <span className="row-sub">{tx.date}{tx.split ? ' · 我的份額' : ''}</span></span>
              <Amount minor={expenseContribution(tx)} currency={b.currency} />
              <Icon name="chevronR" size={14} />
            </button>)}
            {expenses.length > expenseLimit && <button type="button" className="touch-action-text" onClick={() => setExpenseLimit((limit) => limit + 20)}>顯示更多</button>}
          </div>
        )}
      </Sheet>
      {s.todayBudget > 0 || s.spentToday > 0 ? (
        <div className="today-allow">
          <div>
            <div className="muted" style={{ fontSize: '0.75rem' }}>今日還可花</div>
            <div className="num" style={{ fontSize: '1rem', fontWeight: 700 }}>
              <Amount minor={s.todayLeft} currency={b.currency} tone="none" className={s.todayLeft > 0 ? 'success' : s.todayLeft < 0 ? 'danger' : ''} opts={{ decimals: 0 }} />
            </div>
          </div>
          <div className="muted num" style={{ fontSize: '0.75rem', textAlign: 'right' }}>
            今日額度 <Amount minor={s.todayBudget} currency={b.currency} tone="none" opts={{ decimals: 0 }} /><br />
            今天已花 <Amount minor={s.spentToday} currency={b.currency} tone="none" opts={{ decimals: 0 }} />
          </div>
        </div>
      ) : null}
      {s.level !== 'over' && s.spent > 0 && s.daysLeft > 0 && (
        <p style={{ margin: '8px 0 0', fontSize: '0.8rem', color: v.projection.projected > s.limit ? 'var(--warning)' : 'var(--text-2)' }}>
          {v.projection.projected > s.limit ? '⚠️ ' : ''}{v.projection.basis === 'history' ? '依過去幾期的花費節奏' : '依目前速度'}，期末預估{' '}
          <Amount minor={v.projection.projected} currency={b.currency} tone="none" opts={{ decimals: 0 }} />
          {v.projection.projected > s.limit ? '，可能超支' : `，預計剩 ${fromMinor(s.limit - v.projection.projected, b.currency).toFixed(0)}`}
        </p>
      )}
      {s.level === 'over' && <p style={{ margin: '8px 0 0', fontSize: '0.8rem', color: 'var(--danger)' }}>已超出預算 <Amount minor={-s.remaining} currency={b.currency} tone="none" /></p>}
    </div>
  );
}

function BudgetSheet({ open, budget, onClose }: { open: boolean; budget?: Budget; onClose: () => void }) {
  return (
    <Sheet open={open} onClose={onClose} title={budget ? '編輯預算' : '新增預算'}>
      {open && <BudgetForm key={budget?.id ?? 'new'} budget={budget} onClose={onClose} />}
    </Sheet>
  );
}

function BudgetForm({ budget, onClose }: { budget?: Budget; onClose: () => void }) {
  const base = useSettings((s) => s.baseCurrency);
  const cats = useCategories();
  const projects = useProjects();
  const [name, setName] = useState(budget?.name ?? '每月總預算');
  const [periodType, setPeriodType] = useState<Budget['periodType']>(budget?.periodType ?? 'month');
  const [customDays, setCustomDays] = useState(String(budget?.customDays ?? 14));
  const [startDate, setStartDate] = useState(budget?.startDate ?? todayKey().slice(0, 8) + '01');
  const [amount, setAmount] = useState(budget ? fromMinor(budget.amountMinor, budget.currency).toString() : '');
  const [amountEdited, setAmountEdited] = useState(false);
  const [categoryId, setCategoryId] = useState(budget?.categoryId ?? '');
  const [projectId, setProjectId] = useState(budget?.projectId ?? '');
  const [rollover, setRollover] = useState(budget?.rollover ?? false);
  const [alert, setAlert] = useState(String(budget?.alertPercents?.[0] ?? 80));
  const [active, setActive] = useState(budget ? !!budget.active : true);
  // 依過去 3 個完整月份的支出給建議（只有「總預算」或大分類有；子分類沒有）
  const sug = useLiveQuery(() => suggestBudgets(), []);
  const hint = !sug ? null : categoryId === '' ? sug.total : (cats.map.get(categoryId)?.parentId ? null : sug.byCategory.find((x) => x.categoryId === categoryId)?.suggestion ?? null);

  useEffect(() => {
    if (!budget && periodType === 'month' && hint && !amountEdited) {
      setAmount(fromMinor(hint.suggestedMinor, base).toString());
    }
  }, [budget, periodType, hint, amountEdited, base]);

  const save = async () => {
    const v = evaluate(amount || '0');
    if (!v || v.lte(0)) { useUI.getState().showSnack({ text: '請輸入預算金額' }); return; }
    await saveBudget({
      name: name.trim() || '預算', periodType, customDays: periodType === 'custom' ? Math.max(1, Number(customDays) || 14) : undefined,
      startDate, amountMinor: toMinor(v, base), currency: base, categoryId, projectId, rollover,
      alertPercents: [Math.min(100, Math.max(1, Number(alert) || 80))], active: active ? 1 : 0,
    }, budget?.id);
    onClose();
  };

  return (
    <>
      <Segmented value={periodType} onChange={setPeriodType} ariaLabel="週期"
        options={[{ value: 'month', label: '每月' }, { value: 'week', label: '每週' }, { value: 'custom', label: '自訂天數' }]} />
      <div className="list" style={{ marginTop: 12 }}>
        <TextField label="名稱" value={name} onChange={setName} />
        <AmountField label="每期額度" value={amount} onChange={(v) => { setAmountEdited(true); setAmount(v); }} currency={base} />
        <CategoryField label="分類" value={categoryId} onChange={(id) => { setCategoryId(id); if (id && (!budget && (name === '每月總預算' || !name))) setName(`${cats.map.get(id)?.name ?? ''}預算`); }}
          categories={cats.all} kind="expense" allowEmpty emptyLabel="全部支出（總預算）" />
        <SelectField label="專案" value={projectId} onChange={setProjectId}
          options={[{ value: '', label: '不限' }, ...projects.list.map((p) => ({ value: p.id, label: p.name }))]} />
        {periodType === 'custom' && <TextField label="每期天數" value={customDays} onChange={(v) => setCustomDays(v.replace(/\D/g, ''))} inputMode="numeric" />}
        <DateField label={periodType === 'custom' ? '起始日' : '開始計算'} value={startDate} onChange={setStartDate} />
        <SwitchField label="結轉" sub="上期剩餘（或超支）滾入下期" checked={rollover} onChange={setRollover} />
        <TextField label="警示門檻 %" value={alert} onChange={(v) => setAlert(v.replace(/\D/g, ''))} inputMode="numeric" />
        {budget && <SwitchField label="啟用" checked={active} onChange={setActive} />}
      </div>
      {hint && periodType === 'month' && (
        <p className="muted" style={{ fontSize: '0.82rem', margin: '0 4px 12px' }}>
          過去 {hint.months.length} 個月平均每月 {fromMinor(hint.avgMinor, base).toFixed(0)}，已自動帶入建議額度 {fromMinor(hint.suggestedMinor, base).toFixed(0)}（可自行調整）
        </p>
      )}
      <button className="btn" onClick={() => void save()}>儲存</button>
      {budget && (
        <button className="btn danger" style={{ marginTop: 10 }} onClick={async () => {
          if (!await ask(`刪除「${budget.name}」？帳目不受影響。`)) return;
          await deleteBudget(budget.id);
          onClose();
        }}>刪除預算</button>
      )}
    </>
  );
}
