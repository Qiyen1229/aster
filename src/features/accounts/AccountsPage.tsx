/**
 * 帳戶頁（Tab 1）：分段「錢包｜投資」。
 * 錢包：淨資產卡（資產 − 負債，外幣以匯率換算主幣別）、依類型分組、排序、封存、信用卡本期應繳。
 * 投資：階段 4 實作（股票投資組合）。
 */
import { useMemo, useState } from 'react';
import { useScreenDetail } from '@/stores/screenContext';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '@/db/schema';
import type { Account } from '@/db/types';
import { ACCOUNT_TYPES, accountTypeInfo, creditCardStatement, installmentReserved, recordLoanPayment, reorderAccounts, updateAccount } from '@/db/repo/accounts';
import { LOAN_KIND_LABEL, loanStatus } from '@/domain/loan';
import { todayKey } from '@/domain/period';
import { creditAvailability } from '@/domain/creditcard';
import { resolveRate } from '@/services/fx';
import { convertMinor, formatMoney } from '@/domain/money';
import { useAccounts } from '@/app/hooks';
import { useSettings } from '@/stores/settings';
import { useUI, ask } from '@/stores/ui';
import { ExplainButton } from '@/ui/Explain';
import { Amount, EmptyState, Segmented, SkeletonRows } from '@/ui/controls';
import { CustomSelect } from '@/ui/form';
import { CatIcon, Icon, iconEmoji } from '@/ui/Icon';
import { DragHandle, SortableList } from '@/ui/SortableList';
import { AccountSheet } from './AccountSheet';
import { lazy, Suspense } from 'react';
import { usePortfolio } from '@/services/portfolio';
import { netWorthSeries } from '@/services/networth';

const GENERIC_BANK_ICONS = new Set(['', '🏦', 'bank', 'landmark', 'building']);

function bankMonogram(a: Account): string | null {
  if (a.type !== 'bank' || !GENERIC_BANK_ICONS.has(a.icon)) return null;
  const name = a.name.trim();
  if (!name) return null;
  if (/^[A-Za-z]/.test(name)) {
    const words = name.split(/\s+/).filter((w) => /^[A-Za-z]/.test(w));
    if (words.length >= 2) return `${words[0][0]}${words[1][0]}`.toUpperCase();
    return name.slice(0, Math.min(2, name.length)).toUpperCase();
  }
  return Array.from(name)[0] ?? null;
}

function AccountIcon({ account }: { account: Account }) {
  const mono = bankMonogram(account);
  return (
    <span className="cat-icon" style={{ ['--c' as string]: account.color }} aria-hidden="true">
      {mono ? <span className="acc-monogram">{mono}</span> : <CatIcon icon={account.icon} />}
    </span>
  );
}

function AccountSub({ account, base }: { account: Account; base: string }) {
  const showCur = account.currency !== base;
  const showExcluded = !account.includeInNetWorth;
  const hasCredit = account.type === 'credit' && !!account.credit;
  if (!showCur && !showExcluded && !hasCredit) return null;
  return (
    <div className="row-sub">
      {showCur ? account.currency : ''}
      {showExcluded ? `${showCur ? ' · ' : ''}不計入淨資產` : ''}
      {hasCredit ? <CreditSub account={account} prefix={showCur || showExcluded} /> : null}
    </div>
  );
}

const InvestTab = lazy(() => import('../invest/InvestTab'));

export default function AccountsPage() {
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab') === 'invest' ? 'invest' : 'wallet';
  const { all, loading } = useAccounts(true);
  const [showArchived, setShowArchived] = useState(false);
  const [editing, setEditing] = useState<Account | 'new' | null>(null);
  const [sorting, setSorting] = useState(false);
  const [worthFilter, setWorthFilter] = useState<'assets' | 'liabilities' | null>(null);
  const base = useSettings((s) => s.baseCurrency);
  const navigate = useNavigate();
  const pf = usePortfolio();

  const rates = useLiveQuery(async () => new Map((await db.exchange_rates.toArray()).map((r) => [`${r.base}>${r.quote}`, r])), []);

  const visible = all.filter((a) => (showArchived ? true : !a.archived));
  const toBase = (a: Account) => {
    if (a.currency === base) return a.balanceMinor;
    const r = rates ? resolveRate(rates, a.currency, base) : null;
    return r ? convertMinor(a.balanceMinor, a.currency, base, r) : null;
  };
  const worth = useMemo(() => {
    let assets = 0, liabilities = 0, missing = false;
    for (const a of all) {
      if (a.archived || !a.includeInNetWorth) continue;
      const v = toBase(a);
      if (v === null) { missing = true; continue; }
      if (v >= 0) assets += v; else liabilities += -v;
    }
    const invest = pf?.marketValueBase ?? 0;
    assets += invest;
    return { assets, liabilities, net: assets - liabilities, missing, invest };
  }, [all, rates, base, pf?.marketValueBase]); // eslint-disable-line react-hooks/exhaustive-deps

  const nwSeries = useLiveQuery(
    () => netWorthSeries(1).catch(() => []),
    [all.length, worth.net, base],
  );
  const monthDelta = useMemo(() => {
    if (!nwSeries || nwSeries.length < 2) return null;
    const prev = nwSeries[nwSeries.length - 2].netWorth;
    const diff = worth.net - prev;
    const pct = prev !== 0 ? (diff / Math.abs(prev)) * 100 : null;
    return { diff, pct };
  }, [nwSeries, worth.net]);

  const visibleByWorth = !worthFilter || sorting ? visible : visible.filter((a) => {
    const value = toBase(a);
    return !a.archived && a.includeInNetWorth && value !== null && (worthFilter === 'assets' ? value >= 0 : value < 0);
  });
  const groups = ACCOUNT_TYPES.map((t) => ({ ...t, items: visibleByWorth.filter((a) => a.type === t.type) })).filter((g) => g.items.length);

  const reorderGroup = async (groupType: Account['type'], nextGroupItems: Account[]) => {
    const ordered = [...all].sort((x, y) => x.sort - y.sort);
    const groupIds = new Set(nextGroupItems.map((x) => x.id));
    let gi = 0;
    const merged = ordered.map((x) => (x.type === groupType && groupIds.has(x.id) ? nextGroupItems[gi++] : x));
    await reorderAccounts(merged.map((x) => x.id));
  };

  return (
    <main className="page">
      <header className="topbar">
        <div style={{ width: 44 }} />
        <h1>帳戶</h1>
        {tab === 'wallet' ? (
          <button className="icon-btn" aria-label="新增帳戶" onClick={() => setEditing('new')}><Icon name="plus" /></button>
        ) : <div style={{ width: 44 }} />}
      </header>

      <Segmented value={tab} ariaLabel="帳戶分類"
        onChange={(v) => { params.set('tab', v); setParams(params, { replace: true }); }}
        options={[{ value: 'wallet', label: '錢包' }, { value: 'invest', label: '投資' }]} />

      {tab === 'invest' ? (
        <Suspense fallback={<SkeletonRows n={4} />}><InvestTab /></Suspense>
      ) : (
        <>
          <section
            className="card plan-card wallet-hero"
            style={{ marginTop: 16, cursor: worthFilter ? 'pointer' : undefined }}
            aria-label="淨資產"
            onClick={(e) => {
              if (worthFilter && !(e.target as HTMLElement).closest('button')) setWorthFilter(null);
            }}
          >
            <svg className="wallet-hero-art" viewBox="0 0 360 150" preserveAspectRatio="none" aria-hidden="true">
              <path d="M-10 124 Q 95 96, 185 112 T 370 54" fill="none" stroke="var(--accent)" strokeOpacity="0.16" strokeWidth="1.2" />
              <path d="M-10 138 Q 115 116, 210 128 T 370 78" fill="none" stroke="var(--accent)" strokeOpacity="0.09" strokeWidth="1.2" />
            </svg>
            <div className="wallet-hero-grid">
              <div className="wallet-hero-main">
                <div className="wallet-hero-label">淨資產（{base}）</div>
                <div className="hero-num num"><Amount minor={worth.net} currency={base} tone="none" animate /></div>
                {monthDelta !== null && (
                  <div className="wallet-delta num">
                    <span className="muted">較上月底</span>{' '}
                    {monthDelta.diff === 0 ? (
                      <span className="muted">持平</span>
                    ) : (
                      <span className={monthDelta.diff > 0 ? 'pos' : 'neg'}>
                        {formatMoney(monthDelta.diff, base, { sign: 'always', decimals: 0 })}
                        {monthDelta.pct !== null ? `（${monthDelta.pct > 0 ? '+' : ''}${monthDelta.pct.toFixed(1)}%）` : ''}
                        {monthDelta.diff > 0 ? ' ▲' : ' ▼'}
                      </span>
                    )}
                  </div>
                )}
              </div>
              <div className="wallet-side-stats" aria-label="淨資產組成">
                <button type="button" className="wallet-side-row" aria-pressed={worthFilter === 'assets'} disabled={sorting}
                  onClick={() => setWorthFilter((filter) => filter === 'assets' ? null : 'assets')}>
                  <span className="wallet-side-k">資產</span>
                  <span className="wallet-side-v num"><Amount minor={worth.assets} currency={base} tone="cf-in" opts={{ decimals: 0 }} /></span>
                </button>
                <button type="button" className="wallet-side-row" aria-pressed={worthFilter === 'liabilities'} disabled={sorting}
                  onClick={() => setWorthFilter((filter) => filter === 'liabilities' ? null : 'liabilities')}>
                  <span className="wallet-side-k">負債</span>
                  <span className="wallet-side-v num"><Amount minor={worth.liabilities} currency={base} tone="cf-out" opts={{ decimals: 0 }} /></span>
                </button>
                {worth.invest > 0 && <button type="button" className="wallet-side-row" onClick={() => {
                  const next = new URLSearchParams(params);
                  next.set('tab', 'invest');
                  setParams(next, { replace: true });
                }}>
                  <span className="wallet-side-k">投資</span>
                  <span className="wallet-side-v num"><Amount minor={worth.invest} currency={base} tone="none" opts={{ decimals: 0 }} /><Icon name="chevronR" size={12} className="wallet-side-chev" /></span>
                </button>}
              </div>
            </div>
            {worth.missing && <p className="muted" style={{ fontSize: '0.75rem', margin: '8px 0 0', position: 'relative', zIndex: 1 }}>⚠️ 部分外幣帳戶缺少匯率，未計入。連網後會自動更新。</p>}
          </section>

          {worthFilter && !sorting && <div className="section-title wallet-filter-status" role="status">
            <span>{worthFilter === 'assets' ? '資產帳戶' : '負債帳戶'}（{visibleByWorth.length}）</span>
            <button type="button" className="touch-action-text" onClick={() => setWorthFilter(null)}>查看全部</button>
          </div>}
          {loading ? <SkeletonRows /> : all.length === 0 ? (
            <EmptyState emoji="👛" title="還沒有帳戶" text="先建立一個帳戶（現金、銀行、信用卡…），記帳時就能選擇從哪裡付款。"
              action={<button className="btn small" onClick={() => setEditing('new')}>新增帳戶</button>} />
          ) : groups.length === 0 ? (
            <EmptyState emoji="" title={worthFilter === 'liabilities' ? '沒有負債帳戶' : '沒有符合的帳戶'} />
          ) : (
            groups.map((g) => (
              <section key={g.type} className="wallet-group">
                <div className="section-title"><CatIcon icon={g.icon} size={18} style={{ verticalAlign: -3, marginRight: 6 }} />{g.label}</div>
                {sorting ? (
                  <SortableList
                    items={g.items}
                    getKey={(a) => a.id}
                    onReorder={(next) => reorderGroup(g.type, next)}
                    renderItem={(a, _i, { handleProps }) => (
                      <div className="row with-icon">
                        <DragHandle handleProps={handleProps} />
                        <AccountIcon account={a} />
                        <div className="row-main">
                          <div className="row-title">{a.name}{a.archived ? '（已封存）' : ''}</div>
                          <AccountSub account={a} base={base} />
                        </div>
                        <Amount minor={a.balanceMinor} currency={a.currency} tone={a.balanceMinor < 0 ? 'cf-out' : 'none'} className="num" />
                      </div>
                    )}
                  />
                ) : (
                  <div className="list">
                    {g.items.map((a) => (
                      <button key={a.id} className="row with-icon touch-action-row" onClick={() => navigate(`/accounts/${a.id}`)}>
                        <AccountIcon account={a} />
                        <div className="row-main">
                          <div className="row-title">{a.name}{a.archived ? '（已封存）' : ''}</div>
                          <AccountSub account={a} base={base} />
                        </div>
                        <Amount minor={a.balanceMinor} currency={a.currency} tone={a.balanceMinor < 0 ? 'cf-out' : 'none'} className="num" />
                        <Icon name="chevronR" className="row-chev" />
                      </button>
                    ))}
                  </div>
                )}
              </section>
            ))
          )}

          {all.length > 0 && (
            <div className="btn-row" style={{ marginTop: 8 }}>
              <button className="btn secondary small" onClick={() => setSorting((s) => !s)}>{sorting ? '完成排序' : '排序'}</button>
              <button className="btn secondary small" onClick={() => setShowArchived((s) => !s)}>{showArchived ? '隱藏封存' : '顯示封存'}</button>
            </div>
          )}
        </>
      )}

      <AccountSheet open={editing !== null} onClose={() => setEditing(null)} account={editing && editing !== 'new' ? editing : undefined} />
    </main>
  );
}

function CreditSub({ account, prefix = false }: { account: Account; prefix?: boolean }) {
  const st = useLiveQuery(() => creditCardStatement(account), [account.id, account.balanceMinor]);
  const reserved = useLiveQuery(() => installmentReserved(account.id), [account.id, account.balanceMinor]);
  if (!st || !account.credit) return null;
  const a = creditAvailability(account.credit.limitMinor, account.balanceMinor, st.unbilledMinor, reserved ?? 0);
  return <>{prefix ? ' · ' : ''}應繳 <Amount minor={Math.max(0, st.statementMinor)} currency={account.currency} tone="none" />（{st.cycle.dueDate.slice(5).replace('-', '/')}）· 可用 <Amount minor={a.availableMinor} currency={account.currency} tone="none" opts={{ compact: true }} /></>;
}

/** 貸款：每期應繳、應剩本金 vs 實際欠款、剩餘利息、還清日、記錄本期還款、攤還表 */
function LoanPanel({ account }: { account: Account }) {
  const loan = account.loan!;
  const { list: accounts } = useAccounts();
  const [from, setFrom] = useState(loan.payFromAccountId ?? '');
  const [showAll, setShowAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const st = useMemo(() => loanStatus(loan, account.balanceMinor, todayKey()), [loan, account.balanceMinor]);
  if (!st) return null;
  const payers = accounts.filter((a) => !a.archived && !a.isLiability && a.currency === account.currency);
  const fromId = from || payers[0]?.id || '';
  const rows = showAll ? st.schedule : st.schedule.slice(Math.max(0, st.paidPeriods - 1), st.paidPeriods + 6);
  const m = (v: number) => <Amount minor={v} currency={account.currency} tone="none" />;
  return (
    <>
      <div className="section-title">{LOAN_KIND_LABEL[loan.kind]}・本息平均攤還</div>
      <section className="card">
        <div className="stat-grid">
          <div className="stat"><div className="k">每期應繳</div><div className="v num">{m(st.paymentMinor)}</div></div>
          <div className="stat"><div className="k">已繳期數</div><div className="v num">{st.paidPeriods} / {loan.termMonths}</div></div>
          <div className="stat"><div className="k">應剩本金</div><div className="v num">{m(st.scheduledBalanceMinor)}</div></div>
          <div className="stat"><div className="k">實際欠款</div><div className="v num">{m(st.actualBalanceMinor)}</div></div>
          <div className="stat"><div className="k">剩餘利息（預估）</div><div className="v num">{m(st.remainingInterestMinor)}</div></div>
          <div className="stat"><div className="k">預計還清</div><div className="v num">{st.payoffDate.slice(0, 7)}</div></div>
        </div>
        {st.prepaidMinor > 0 && <p className="muted" style={{ fontSize: '0.8rem', margin: '8px 0 0' }}>已比攤還表多還 {formatMoney(st.prepaidMinor, account.currency)} 本金，實際利息會更少。</p>}
      </section>
      {payers.length > 0 && st.actualBalanceMinor > 0 && (
        <div className="list">
          <div className="field">
            <label htmlFor="loan-from">扣款帳戶</label>
            <CustomSelect
              id="loan-from"
              title="扣款帳戶"
              value={fromId}
              onChange={(val) => { setFrom(val); void updateAccount(account.id, { loan: { ...loan, payFromAccountId: val } }); }}
              options={payers.map((a) => ({ value: a.id, label: `${iconEmoji(a.icon)} ${a.name}` }))}
            />
          </div>
          <button className="row accent" disabled={busy} onClick={async () => {
            const date = st.next && st.next.date <= todayKey() ? st.next.date : todayKey();
            if (!await ask(`記錄 ${date} 還款 ${formatMoney(st.paymentMinor, account.currency)}？本金以轉帳記入、利息記為支出。`)) return;
            setBusy(true);
            try {
              const r = await recordLoanPayment(account.id, fromId, date, st.paymentMinor);
              useUI.getState().showSnack({ text: `已記錄：本金 ${formatMoney(r.principalMinor, account.currency)}、利息 ${formatMoney(r.interestMinor, account.currency)}` });
            } catch (e) { useUI.getState().showSnack({ text: (e as Error).message }); } finally { setBusy(false); }
          }}>{busy ? '記錄中…' : '記錄本期還款'}</button>
        </div>
      )}
      <div className="section-title" style={{ display: 'flex', justifyContent: 'space-between' }}>
        <span>攤還表</span>
        <button className="accent" onClick={() => setShowAll((v) => !v)}>{showAll ? '收合' : `全部 ${st.schedule.length} 期`}</button>
      </div>
      <div className="list" style={{ marginBottom: 12 }}>
        {rows.map((r) => (
          <div key={r.no} className="row" style={r.date <= todayKey() ? { opacity: 0.55 } : undefined}>
            <span className="num muted" style={{ width: 44 }}>#{r.no}</span>
            <span className="row-main num">{r.date}</span>
            <span className="num" style={{ fontSize: '0.85rem', textAlign: 'right' }}>本 {formatMoney(r.principalMinor, account.currency)}<br /><span className="muted">息 {formatMoney(r.interestMinor, account.currency)}</span></span>
          </div>
        ))}
      </div>
    </>
  );
}

export function AccountDetailPage() {
  const navigate = useNavigate();
  const { id = '' } = useParams();
  const account = useLiveQuery(() => db.accounts.get(id), [id]);
  const [editing, setEditing] = useState(false);
  const st = useLiveQuery(() => (account?.credit ? creditCardStatement(account) : Promise.resolve(null)), [account?.id, account?.balanceMinor]);
  const reserved = useLiveQuery(() => (account?.credit ? installmentReserved(account.id) : Promise.resolve(0)), [account?.id, account?.balanceMinor]);
  const openAdd = useUI((s) => s.openAdd);
  useScreenDetail(account ? `帳戶明細頁：「${account.name}」（${accountTypeInfo(account.type).label}，${account.currency}）${account.type === 'credit' || account.loan ? '目前欠款' : '目前餘額'}${formatMoney(Math.abs(account.balanceMinor), account.currency, { decimals: 0 })}` : null);
  const avail = account?.credit && st ? creditAvailability(account.credit.limitMinor, account.balanceMinor, st.unbilledMinor, reserved ?? 0) : null;

  if (account === undefined) return <main className="page"><SkeletonRows /></main>;
  if (!account) return <main className="page"><EmptyState emoji="🤔" title="找不到這個帳戶" action={<button className="btn small" onClick={() => navigate('/accounts')}>回帳戶列表</button>} /></main>;

  return (
    <main className="page">
      <header className="topbar">
        <button className="icon-btn" aria-label="返回" onClick={() => navigate(-1)}><Icon name="chevronL" /></button>
        <h1>{account.name}</h1>
        <button className="icon-btn" aria-label="編輯帳戶" onClick={() => setEditing(true)}><Icon name="edit" /></button>
      </header>
      <section className="card glass" style={{ textAlign: 'center' }}>
        <span className="cat-icon lg" style={{ ['--c' as string]: account.color, margin: '0 auto 8px' }}><CatIcon icon={account.icon} size={28} /></span>
        <div className="muted" style={{ fontSize: '0.8rem' }}>{account.type === 'credit' || account.loan ? '目前欠款' : '目前餘額'}</div>
        <div className="hero-num num"><Amount minor={account.type === 'credit' || account.loan ? -account.balanceMinor : account.balanceMinor} currency={account.currency} tone="none" animate /></div>
        {account.credit && st && avail && (
          <div style={{ marginTop: 14, textAlign: 'left' }} aria-label="信用額度">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
              <span className="muted" style={{ fontSize: '0.8rem' }}>剩餘可用額度
                <ExplainButton title="剩餘可用額度" formula={'可用額度 = 總額度 − 已使用\n已使用 = 目前欠款（已出帳未繳 + 未出帳）+ 未到期分期本金\n使用率 = 已使用 ÷ 總額度'}
                  rows={[
                    { label: '總額度', value: <Amount minor={account.credit.limitMinor} currency={account.currency} tone="none" /> },
                    { label: '− 已出帳未繳', value: <Amount minor={avail.billedUnpaidMinor} currency={account.currency} tone="none" /> },
                    { label: '− 未出帳', value: <Amount minor={avail.unbilledMinor} currency={account.currency} tone="none" /> },
                    { label: '− 分期未到期本金', value: <Amount minor={avail.installmentReservedMinor} currency={account.currency} tone="none" /> },
                    { label: '= 剩餘可用', value: <Amount minor={avail.availableMinor} currency={account.currency} tone="none" />, strong: true },
                    { label: '使用率', value: `${avail.usagePct.toFixed(1)}%` },
                  ]}
                  notes={['分期尚未到期的本金也算佔用額度（銀行通常這樣算）；實際可刷額度請以發卡銀行為準。']} />
              </span>
              <b className="num" style={{ fontSize: '1.2rem', color: avail.availableMinor < 0 ? 'var(--danger)' : undefined }}><Amount minor={avail.availableMinor} currency={account.currency} tone="none" /></b>
            </div>
            {/* 額度佔用：已出帳未繳｜未出帳｜分期圈存｜可用 */}
            <div className="credit-bar" role="img" aria-label={`額度使用 ${Math.round(avail.usagePct)}%`}>
              {[
                { v: avail.billedUnpaidMinor, c: 'var(--danger)' },
                { v: avail.unbilledMinor, c: 'var(--warning)' },
                { v: avail.installmentReservedMinor, c: 'var(--accent)' },
              ].map((x, i) => <i key={i} style={{ width: `${Math.min(100, (x.v / Math.max(1, account.credit!.limitMinor)) * 100)}%`, background: x.c }} />)}
            </div>
            <div className="stat-grid" style={{ marginTop: 10 }}>
              <div className="stat"><div className="k"><span className="dot" style={{ background: 'var(--danger)' }} />已出帳未繳</div><div className="v num"><Amount minor={avail.billedUnpaidMinor} currency={account.currency} tone="none" /></div></div>
              <div className="stat"><div className="k"><span className="dot" style={{ background: 'var(--warning)' }} />未出帳</div><div className="v num"><Amount minor={avail.unbilledMinor} currency={account.currency} tone="none" /></div></div>
              <div className="stat"><div className="k"><span className="dot" style={{ background: 'var(--accent)' }} />分期未到期</div><div className="v num"><Amount minor={avail.installmentReservedMinor} currency={account.currency} tone="none" /></div></div>
              <div className="stat"><div className="k">總額度</div><div className="v num"><Amount minor={account.credit.limitMinor} currency={account.currency} tone="none" /></div></div>
              <div className="stat"><div className="k">使用率</div><div className="v num" style={{ color: avail.usagePct >= 80 ? 'var(--danger)' : undefined }}>{avail.usagePct.toFixed(1)}%</div></div>
              <div className="stat"><div className="k">本期應繳</div><div className="v num"><Amount minor={Math.max(0, st.statementMinor)} currency={account.currency} tone="none" /></div></div>
            </div>
          </div>
        )}
        {account.credit && st && (
          <p className="muted" style={{ fontSize: '0.78rem', margin: '10px 0 0' }}>
            帳單週期 {st.cycle.lastStatement.start.slice(5)} ~ {st.cycle.lastStatement.end.slice(5)}，繳款截止 {st.cycle.dueDate}
          </p>
        )}
      </section>
      <div className="btn-row" style={{ marginBottom: 12 }}>
        <button className="btn tinted small" style={{ flex: 1 }} onClick={() => openAdd({ mode: 'expense', accountId: account.id })}>記一筆</button>
        <button className="btn tinted small" style={{ flex: 1 }} onClick={() => openAdd({ mode: 'transfer', accountId: account.type === 'credit' ? undefined : account.id, toAccountId: account.type === 'credit' ? account.id : undefined })}>
          {account.type === 'credit' ? '繳卡費' : '轉帳'}
        </button>
        <button className="btn tinted small" style={{ flex: 1 }} onClick={() => openAdd({ mode: 'adjust', accountId: account.id })}>調整餘額</button>
      </div>
      {account.loan && <LoanPanel account={account} />}
      <button className="row" style={{ borderRadius: 16 }} onClick={() => navigate(`/ledger?account=${account.id}`)}>
        <Icon name="list" /><span className="row-main">查看此帳戶所有帳目</span><Icon name="chevronR" className="row-chev" />
      </button>
      {!account.loan && (
        <button className="row" style={{ borderRadius: 16, marginTop: 8 }} onClick={() => navigate(`/settings/import?mode=reconcile&account=${encodeURIComponent(account.name)}`)}>
          <Icon name="check" /><span className="row-main"><span className="row-title">帳單對帳</span><span className="row-sub" style={{ display: 'block' }}>用帳單 CSV、PDF 或截圖核對，找出漏記與金額有差的</span></span><Icon name="chevronR" className="row-chev" />
        </button>
      )}
      <AccountSheet open={editing} onClose={() => setEditing(false)} account={account} />
    </main>
  );
}
