/**
 * 資料健康檢查與修復：先檢查、列出問題，使用者逐項確認修復。另顯示儲存空間用量與持久化狀態。
 */
import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  listDeletedTransactions,
  listDeletedTransfers,
  restoreTransactions,
  restoreTransfers,
} from '@/db/repo/ledger';
import type { Transaction, Transfer } from '@/db/types';
import { formatMoney } from '@/domain/money';
import {
  listHealthAutoFixLog,
  runHealthCheck,
  storageEstimate,
  type HealthAutoFixEntry,
  type HealthIssue,
} from '@/services/health';
import { listOpLog, type OpKind, type OpLogEntry } from '@/services/opLog';
import { useUI } from '@/stores/ui';
import { Disclosure } from '@/ui/Collapse';
import { EmptyState, SkeletonRows } from '@/ui/controls';
import { Icon } from '@/ui/Icon';

const OP_KIND_LABEL: Record<OpKind, string> = {
  inbox_auto_book: '自動入帳',
  rule_auto_promote: '規則升格',
  rule_auto_pause: '規則暫停',
  tx_delete: '刪除帳目',
  tx_restore: '復原帳目',
  transfer_delete: '刪除轉帳',
  transfer_restore: '復原轉帳',
  health_auto_fix: '背景修復',
  ai_backfill: 'AI 補完',
};

function fmtTime(ts: number): string {
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}/${dd} ${hh}:${mi}`;
}

export default function HealthPage() {
  const navigate = useNavigate();
  const [issues, setIssues] = useState<HealthIssue[] | null>(null);
  const [deleted, setDeleted] = useState<Transaction[]>([]);
  const [deletedTr, setDeletedTr] = useState<Transfer[]>([]);
  const [autoFixLog, setAutoFixLog] = useState<HealthAutoFixEntry[]>([]);
  const [opLog, setOpLog] = useState<OpLogEntry[]>([]);
  const [store, setStore] = useState<Awaited<ReturnType<typeof storageEstimate>>>(null);
  const [busy, setBusy] = useState('');
  const check = async () => {
    setIssues(null);
    const [iss, del, delTr, fixes, ops] = await Promise.all([
      runHealthCheck(),
      listDeletedTransactions(40),
      listDeletedTransfers(40),
      listHealthAutoFixLog(),
      listOpLog(50),
    ]);
    setIssues(iss);
    setDeleted(del);
    setDeletedTr(delTr);
    setAutoFixLog(fixes);
    setOpLog(ops);
  };
  useEffect(() => { void check(); void storageEstimate().then(setStore); }, []);
  const mb = (n: number) => `${(n / 1048576).toFixed(1)} MB`;

  return (
    <main className="page">
      <header className="topbar">
        <button className="icon-btn" aria-label="返回" onClick={() => navigate(-1)}><Icon name="chevronL" /></button>
        <h1>資料健康檢查</h1>
        <span style={{ width: 40 }} aria-hidden="true" />
      </header>
      {store && (
        <div className="card glass">
          <div>儲存空間：<b className="num">{mb(store.usage)}</b> <span className="muted">／ 可用約 {mb(store.quota)}</span></div>
          <div className="bar" style={{ margin: '8px 0' }}><i style={{ width: `${Math.min(100, (store.usage / Math.max(1, store.quota)) * 100)}%` }} /></div>
          <div className="muted" style={{ fontSize: '0.85rem' }}>{store.persisted ? '✓ 已啟用持久化儲存（系統不會自動清除）' : '⚠️ 未啟用持久化儲存：加入主畫面並定期使用可降低被清除的機率，請定期備份'}</div>
        </div>
      )}
      {!issues ? <SkeletonRows n={3} /> : issues.length === 0 ? (
        <EmptyState emoji="✅" title="資料一切正常" text="帳戶餘額與帳目一致、沒有遺失的關聯、沒有多餘的照片。" />
      ) : issues.map((i) => (
        <div key={i.id} className="card">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <b className="row-main">{i.title}</b>
            <span className="chip" style={{ ['--c' as string]: 'var(--warning)' }}>{i.count}</span>
          </div>
          <p className="muted" style={{ fontSize: '0.85rem' }}>{i.detail}</p>
          <button className="btn small" disabled={!!busy} onClick={async () => {
            setBusy(i.id);
            try { useUI.getState().showSnack({ text: await i.fix() }); await check(); }
            catch (e) { useUI.getState().showSnack({ text: `修復失敗：${(e as Error).message}` }); }
            finally { setBusy(''); }
          }}>{busy === i.id ? '修復中…' : '修復'}</button>
        </div>
      ))}
      {deleted.length > 0 && (
        <>
          <div className="section-title" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span>最近刪除的帳目（{deleted.length}）</span>
            <button type="button" className="pill accent-pill" disabled={!!busy} onClick={async () => {
              setBusy('restore-all');
              try {
                await restoreTransactions(deleted.map((d) => d.id));
                useUI.getState().showSnack({ text: `已還原 ${deleted.length} 筆帳目` });
                await check();
              } catch (e) { useUI.getState().showSnack({ text: `復原失敗：${(e as Error).message}` }); }
              finally { setBusy(''); }
            }}>全部復原</button>
          </div>
          <div className="list">
            {deleted.map((t) => (
              <div key={t.id} className="row">
                <span className="row-main">
                  <span className="row-title">{t.note || t.merchant || '未命名帳目'}</span>
                  <span className="row-sub">{t.date} · {formatMoney(t.amountMinor, t.currency)}</span>
                </span>
                <button type="button" className="pill" disabled={!!busy} onClick={async () => {
                  setBusy(t.id);
                  try {
                    await restoreTransactions([t.id]);
                    useUI.getState().showSnack({ text: '已復原帳目' });
                    await check();
                  } catch (e) { useUI.getState().showSnack({ text: `復原失敗：${(e as Error).message}` }); }
                  finally { setBusy(''); }
                }}>復原</button>
              </div>
            ))}
          </div>
        </>
      )}
      {deletedTr.length > 0 && (
        <>
          <div className="section-title" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span>最近刪除的轉帳（{deletedTr.length}）</span>
            <button type="button" className="pill accent-pill" disabled={!!busy} onClick={async () => {
              setBusy('restore-all-tr');
              try {
                await restoreTransfers(deletedTr.map((d) => d.id));
                useUI.getState().showSnack({ text: `已還原 ${deletedTr.length} 筆轉帳` });
                await check();
              } catch (e) { useUI.getState().showSnack({ text: `復原失敗：${(e as Error).message}` }); }
              finally { setBusy(''); }
            }}>全部復原</button>
          </div>
          <div className="list">
            {deletedTr.map((tr) => (
              <div key={tr.id} className="row">
                <span className="row-main">
                  <span className="row-title">{tr.note || '帳戶轉帳'}</span>
                  <span className="row-sub">{tr.date} · {formatMoney(tr.fromAmountMinor, 'TWD')}</span>
                </span>
                <button type="button" className="pill" disabled={!!busy} onClick={async () => {
                  setBusy(tr.id);
                  try {
                    await restoreTransfers([tr.id]);
                    useUI.getState().showSnack({ text: '已復原轉帳' });
                    await check();
                  } catch (e) { useUI.getState().showSnack({ text: `復原失敗：${(e as Error).message}` }); }
                  finally { setBusy(''); }
                }}>復原</button>
              </div>
            ))}
          </div>
        </>
      )}
      {autoFixLog.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <Disclosure summary={`背景自動修復紀錄（${autoFixLog.length}）`}>
            <div className="list">
              {autoFixLog.map((item, idx) => (
                <div key={`${item.ts}-${idx}`} className="row">
                  <span className="row-main">
                    <span className="row-title">{item.title}</span>
                    <span className="row-sub">{fmtTime(item.ts)} · {item.result}</span>
                  </span>
                </div>
              ))}
            </div>
          </Disclosure>
        </div>
      )}
      <div style={{ marginTop: 12 }} data-setting-id="health-op-history">
        <Disclosure summary={`本機操作歷史（${opLog.length}）`} focusIds={['health-op-history']}>
          {opLog.length === 0 ? (
            <div className="card muted" style={{ fontSize: '0.84rem' }}>尚無自動入帳、規則異動或刪除復原紀錄。</div>
          ) : (
            <div className="list">
              {opLog.map((op) => (
                <div key={op.id} className="row">
                  <span className="row-main">
                    <span className="row-title">
                      <span className="pill" style={{ marginRight: 6, height: 20, fontSize: '0.7rem' }}>
                        {OP_KIND_LABEL[op.kind]}
                      </span>
                      {op.title}
                    </span>
                    <span className="row-sub" style={{ whiteSpace: 'normal' }}>
                      {fmtTime(op.ts)}{op.detail ? ` · ${op.detail}` : ''}
                    </span>
                  </span>
                  {(op.kind === 'tx_delete' || op.kind === 'transfer_delete') && op.targetIds?.length ? (
                    <button
                      type="button"
                      className="pill"
                      disabled={!!busy}
                      onClick={async () => {
                        setBusy(op.id);
                        try {
                          if (op.kind === 'tx_delete') await restoreTransactions(op.targetIds!);
                          else await restoreTransfers(op.targetIds!);
                          useUI.getState().showSnack({ text: '已復原' });
                          await check();
                        } catch (e) {
                          useUI.getState().showSnack({ text: `復原失敗：${(e as Error).message}` });
                        } finally {
                          setBusy('');
                        }
                      }}
                    >
                      復原
                    </button>
                  ) : op.path ? (
                    <Link className="pill" to={op.path}>查看</Link>
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </Disclosure>
      </div>
    </main>
  );
}
