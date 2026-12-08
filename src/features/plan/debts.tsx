/**
 * 應收／應付帳款（含分帳、代墊、借出、借入）：依人顯示淨額、明細、結清（可同時記錄到帳戶）、手動新增。
 */
import { useEffect, useMemo, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '@/db/schema';
import type { Debt } from '@/db/types';
import { addDebts, clearSettledDebts, findOrCreatePerson, settleDebt, unsettleDebt } from '@/db/repo/plan';
import { netByPerson } from '@/domain/debt';
import { toMinor } from '@/domain/money';
import { evaluate } from '@/domain/calc-expr';
import { daysBetween, todayKey } from '@/domain/period';
import { useAccounts, useCategories } from '@/app/hooks';
import { useSettings } from '@/stores/settings';
import { useUI, ask } from '@/stores/ui';
import { Amount, EmptyState, Segmented, SkeletonRows } from '@/ui/controls';
import { AccountField, AmountField, CategoryField, DateField, TextField } from '@/ui/form';
import { Sheet } from '@/ui/Sheet';
import { SectionHead } from './PlanPage';

export default function DebtSection() {
  const debts = useLiveQuery(() => db.debts.toArray(), []);
  const people = useLiveQuery(() => db.people.toArray(), []);
  const [adding, setAdding] = useState(false);
  const [person, setPerson] = useState<string | null>(null);
  const base = useSettings((s) => s.baseCurrency);
  const remindDays = useSettings((s) => s.notify.debtRemindDays) ?? 30;
  const today = todayKey();
  const net = useMemo(() => netByPerson(debts ?? []), [debts]);
  const pmap = new Map((people ?? []).map((p) => [p.id, p]));
  const oldestAgeByPerson = useMemo(() => {
    const m = new Map<string, number>();
    for (const d of debts ?? []) {
      if (d.deletedAt || d.settled || d.direction !== 'they_owe_me') continue;
      const age = Math.max(0, daysBetween(d.date, today));
      const prev = m.get(d.personId) ?? 0;
      if (age > prev) m.set(d.personId, age);
    }
    return m;
  }, [debts, today]);

  let owedToMe = 0, iOwe = 0;
  for (const byCur of net.values()) {
    const v = byCur.get(base) ?? 0;
    if (v > 0) owedToMe += v; else iOwe += -v;
  }
  const rows = [...net.entries()].filter(([, m]) => [...m.values()].some((v) => v !== 0));

  return (
    <>
      <SectionHead title="應收／應付帳款" onAdd={() => setAdding(true)} />
      <div className="card glass">
        <div className="stat-grid" style={{ gridTemplateColumns: 'repeat(2,1fr)' }}>
          <div><div className="muted" style={{ fontSize: '0.75rem' }}>應收（別人欠我）</div><div className="num" style={{ fontWeight: 700 }}><Amount minor={owedToMe} currency={base} tone="cf-in" /></div></div>
          <div><div className="muted" style={{ fontSize: '0.75rem' }}>應付（我欠別人）</div><div className="num" style={{ fontWeight: 700 }}><Amount minor={iOwe} currency={base} tone="cf-out" /></div></div>
        </div>
      </div>
      {!debts ? <SkeletonRows /> : rows.length === 0 ? (
        <EmptyState emoji="🤝" title="沒有未結清的應收／應付" text="記一筆時選「應收」或「應付」記錄借出、借入；支出時點「分帳」可拆給朋友。" />
      ) : (
        <div className="list">
          {rows.map(([pid, byCur]) => {
            const age = oldestAgeByPerson.get(pid) ?? 0;
            return (
              <button key={pid} className="row with-icon" onClick={() => setPerson(pid)}>
                <span className="cat-icon sm" aria-hidden="true">{pmap.get(pid)?.name.slice(0, 1) ?? '?'}</span>
                <span className="row-main">
                  <span className="row-title">{pmap.get(pid)?.name ?? '?'}</span>
                  {age >= 7 && (
                    <span className="row-sub" style={{ color: age >= remindDays ? 'var(--warning, #d97706)' : undefined }}>
                      {age >= remindDays ? `⚠️ 已借出 ${age} 天（可問一下）` : `已借出 ${age} 天`}
                    </span>
                  )}
                </span>
                <div className="row-end">
                  {[...byCur].filter(([, v]) => v).map(([cur, v]) => (
                    <div key={cur}><span className="row-sub">{v > 0 ? '欠我' : '我欠'}</span> <Amount minor={v} currency={cur} tone={v > 0 ? 'cf-in' : 'cf-out'} className="num" /></div>
                  ))}
                </div>
              </button>
            );
          })}
        </div>
      )}
      <Sheet open={adding} onClose={() => setAdding(false)} title="記錄應收／應付">
        {adding && <DebtForm onClose={() => setAdding(false)} />}
      </Sheet>
      <Sheet open={!!person} onClose={() => setPerson(null)} title={person ? pmap.get(person)?.name : ''}>
        {person && <PersonDebts personId={person} debts={(debts ?? []).filter((d) => !d.deletedAt && d.personId === person)} />}
      </Sheet>
    </>
  );
}

function PersonDebts({ personId, debts }: { personId: string; debts: Debt[] }) {
  const accounts = useAccounts();
  const personSettleAccMap = useSettings((s) => s.personSettleAccMap);
  const setPersonSettleAcc = useSettings((s) => s.setPersonSettleAcc);
  const rememberedAcc = personSettleAccMap[personId];
  const [settleAcc, setSettleAcc] = useState(
    (rememberedAcc && accounts.map.has(rememberedAcc) ? rememberedAcc : '') || accounts.list[0]?.id || '',
  );
  const [touched, setTouched] = useState(false);
  const [showSettled, setShowSettled] = useState(false);
  const [busy, setBusy] = useState(false);
  const list = debts.filter((d) => (showSettled ? true : !d.settled)).sort((a, b) => (a.date < b.date ? 1 : -1));
  const open = debts.filter((d) => !d.settled);
  // 預設結清帳戶：借出／借入當初使用的帳戶，否則此人上次結清帳戶，否則第一個帳戶
  const loanTxId = open.find((d) => d.loanTxId)?.loanTxId;
  useEffect(() => {
    if (touched || !accounts.list.length) return;
    let alive = true;
    (async () => {
      const tx = loanTxId ? await db.transactions.get(loanTxId) : undefined;
      const mem = rememberedAcc && accounts.map.has(rememberedAcc) ? rememberedAcc : '';
      const id = tx && accounts.map.has(tx.accountId) ? tx.accountId : mem || settleAcc || accounts.list[0].id;
      if (alive) setSettleAcc(id);
    })();
    return () => { alive = false; };
  }, [accounts.list.length, loanTxId, rememberedAcc, touched]); // eslint-disable-line react-hooks/exhaustive-deps
  // 這個人的淨額（各幣別）：應收與應付互相抵銷後，實際要收或要付多少
  const netByCur = new Map<string, number>();
  for (const d of open) netByCur.set(d.currency, (netByCur.get(d.currency) ?? 0) + (d.direction === 'they_owe_me' ? d.amountMinor : -d.amountMinor));
  const both = open.some((d) => d.direction === 'they_owe_me') && open.some((d) => d.direction === 'i_owe_them');
  return (
    <>
      {open.length > 0 && (
        <div className="card" style={{ marginBottom: 12 }}>
          {[...netByCur].map(([cur, v]) => (
            <div key={cur} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
              <span>{v === 0 ? '互相抵銷，剛好打平' : v > 0 ? '淨額：對方還我' : '淨額：我還對方'}</span>
              {v !== 0 && <Amount minor={Math.abs(v)} currency={cur} tone={v > 0 ? 'cf-in' : 'cf-out'} className="num" />}
            </div>
          ))}
          {both && <p className="muted" style={{ fontSize: '0.78rem', margin: '6px 0 0' }}>應收與應付可以一起結清，只需要轉淨額那一筆。</p>}
        </div>
      )}
      <div className="list">
        <AccountField label="結清入帳到" value={settleAcc} onChange={(v) => { setTouched(true); setSettleAcc(v); }} accounts={accounts.list} allowEmpty emptyLabel="只標記結清，不記帳" />
      </div>
      {open.length > 1 && (
        <button className="btn tinted" style={{ marginBottom: 12 }} disabled={busy} onClick={async () => {
          if (busy) return;
          setBusy(true);
          try {
            for (const d of open) await settleDebt(d.id, settleAcc || undefined);
            if (settleAcc) setPersonSettleAcc(personId, settleAcc);
            useUI.getState().showSnack({ text: `已結清 ${open.length} 筆` });
          } finally {
            setBusy(false);
          }
        }}>{busy ? '結清中…' : '全部結清'}</button>
      )}
      <div className="list">
        {list.map((d) => (
          <div key={d.id} className="row" style={{ opacity: d.settled ? 0.5 : 1 }}>
            <div className="row-main">
              <div className="row-title">{d.note || (d.loanTxId ? (d.direction === 'they_owe_me' ? '借出' : '借入') : d.direction === 'they_owe_me' ? '代墊' : '借款')}</div>
              <div className="row-sub">{d.date} · {d.direction === 'they_owe_me' ? '應收' : '應付'}{d.loanTxId ? '（已動帳戶）' : ''}{d.settled ? ' · 已結清' : ''}</div>
            </div>
            <Amount minor={d.direction === 'they_owe_me' ? d.amountMinor : -d.amountMinor} currency={d.currency} tone="cf-net" className="num" />
            {d.settled ? (
              <button className="btn small secondary" disabled={busy} onClick={() => void unsettleDebt(d.id)}>取消</button>
            ) : (
              <button className="btn small" disabled={busy} onClick={async () => {
                if (busy) return;
                setBusy(true);
                try {
                  await settleDebt(d.id, settleAcc || undefined);
                  if (settleAcc) setPersonSettleAcc(personId, settleAcc);
                  useUI.getState().showSnack({ text: '已結清' });
                } finally {
                  setBusy(false);
                }
              }}>結清</button>
            )}
          </div>
        ))}
      </div>
      <button className="btn secondary small" onClick={() => setShowSettled((s) => !s)}>{showSettled ? '隱藏已結清' : '顯示已結清'}</button>
      <button className="btn danger small" style={{ marginLeft: 8 }} onClick={async () => {
        if (!await ask('刪除此人的所有已結清紀錄？')) return;
        await clearSettledDebts(personId);
      }}>清除已結清</button>
    </>
  );
}

function DebtForm({ onClose }: { onClose: () => void }) {
  const base = useSettings((s) => s.baseCurrency);
  const cats = useCategories();
  const people = useLiveQuery(() => db.people.toArray(), []) ?? [];
  const [name, setName] = useState('');
  const [direction, setDirection] = useState<Debt['direction']>('they_owe_me');
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(todayKey());
  const [note, setNote] = useState('');
  const [categoryId, setCategoryId] = useState('exp-food');
  const save = async () => {
    const v = evaluate(amount || '0');
    if (!name.trim() || !v || v.lte(0)) { useUI.getState().showSnack({ text: '請輸入對象與金額' }); return; }
    const p = await findOrCreatePerson(name);
    await addDebts([{ personId: p.id, direction, amountMinor: toMinor(v, base), currency: base, date, note, categoryId: direction === 'i_owe_them' ? categoryId : undefined }]);
    onClose();
  };
  return (
    <>
      <Segmented value={direction} onChange={setDirection} options={[{ value: 'they_owe_me', label: '應收（對方欠我）' }, { value: 'i_owe_them', label: '應付（我欠對方）' }]} ariaLabel="方向" />
      <div className="list" style={{ marginTop: 12 }}>
        <TextField label="對象" value={name} onChange={setName} placeholder="名字" />
        <AmountField label="金額" value={amount} onChange={setAmount} currency={base} />
        <DateField label="日期" value={date} onChange={setDate} />
        <TextField label="備註" value={note} onChange={setNote} />
        {direction === 'i_owe_them' && <CategoryField label="還款時記為" value={categoryId} onChange={setCategoryId} categories={cats.all} kind="expense" />}
      </div>
      {people.length > 0 && (
        <div className="sub-row">{people.map((p) => <button key={p.id} className="pill" aria-pressed={name === p.name} onClick={() => setName(p.name)}>{p.name}</button>)}</div>
      )}
      <button className="btn" onClick={() => void save()}>儲存</button>
    </>
  );
}
