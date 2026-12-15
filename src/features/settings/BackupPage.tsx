/**
 * 備份與匯出：JSON 完整備份（可含照片）／還原（取代或合併）、CSV／Excel 匯出（可選期間）、PDF 報表、匯入精靈。
 */
import { LabelHint } from '@/ui/Hint';
import { NewMark } from '@/ui/NewMark';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '@/db/schema';
import { AUTH_ENABLED } from '@/stores/auth';
import { BackupPassphraseError, MIN_BACKUP_PASSPHRASE, exportBackup, exportCSV, exportXLSX, isEncryptedBackup, restoreBackup, verifyBackup, type BackupVerifySummary } from '@/services/backup';
import { loadSettings } from '@/db/repo/settings';
import { accountingMonth, todayKey } from '@/domain/period';
import { useSettings } from '@/stores/settings';
import { useUI, ask } from '@/stores/ui';
import { Segmented, Switch } from '@/ui/controls';
import { DateField } from '@/ui/form';
import { Icon } from '@/ui/Icon';
import { Disclosure } from '@/ui/Collapse';

export default function BackupPage() {
  const navigate = useNavigate();
  const msd = useSettings((s) => s.monthStartDay);
  const [photos, setPhotos] = useState(true);
  const [busy, setBusy] = useState('');
  const [mode, setMode] = useState<'replace' | 'merge'>('merge');
  // 加密備份：匯出時設密碼；還原遇到加密檔時，在頁面上輸入密碼
  const [enc, setEnc] = useState(false);
  const [pass, setPass] = useState('');
  const [pass2, setPass2] = useState('');
  const [pending, setPending] = useState<{ file: File; action: 'restore' | 'verify' } | null>(null);
  const [restorePass, setRestorePass] = useState('');
  const [restoreErr, setRestoreErr] = useState('');
  const [verified, setVerified] = useState<BackupVerifySummary | null>(null);
  const m = accountingMonth(todayKey(), msd);
  const [range, setRange] = useState({ start: `${todayKey().slice(0, 4)}-01-01`, end: todayKey() });
  const info = useLiveQuery(async () => ({
    last: (await db.meta.get('lastBackupAt'))?.value as number | undefined,
    txs: await db.transactions.count(),
    photos: await db.attachments.count(),
  }), []);
  const snack = (text: string) => useUI.getState().showSnack({ text });
  const run = async (k: string, fn: () => Promise<unknown>) => {
    setBusy(k);
    try { await fn(); } catch (e) { snack(`失敗：${(e as Error).message}`); } finally { setBusy(''); }
  };

  return (
    <main className="page">
      <header className="topbar">
        <button className="icon-btn" aria-label="返回" onClick={() => navigate(-1)}><Icon name="chevronL" /></button>
        <h1>備份、匯入與匯出</h1>
        <div style={{ width: 44 }} />
      </header>

      <div className="card glass">
        <div>💾 上次備份：<b>{info?.last ? new Date(info.last).toLocaleString('zh-TW', { hourCycle: 'h23' }) : '從未備份'}</b></div>
        <div className="muted" style={{ fontSize: '0.85rem' }}>{info?.txs ?? 0} 筆帳目、{info?.photos ?? 0} 張照片。帳目會自動同步到你的伺服器；收據照片只存在這台裝置，仍建議定期備份。</div>
      </div>

      <div className="section-title">完整備份（JSON）</div>
      <div className="list">
        <div className="field" data-setting-id="backup.encrypt"><LabelHint id="bk.enc" label="用密碼加密備份檔" hint="備份檔含全部帳目與收據，弄丟時別人打不開（AES-256；忘記密碼無法復原）" /><Switch checked={enc} onChange={setEnc} label="加密備份檔" /></div>
        {enc && (
          <>
            <div className="field"><span className="label">備份密碼</span><input type="password" autoComplete="new-password" value={pass} placeholder={`至少 ${MIN_BACKUP_PASSPHRASE} 個字元`} onChange={(e) => setPass(e.target.value)} /></div>
            <div className="field"><span className="label">再輸入一次</span><input type="password" autoComplete="new-password" value={pass2} onChange={(e) => setPass2(e.target.value)} /></div>
          </>
        )}
        <button className="row accent" disabled={!!busy || (enc && (pass.length < MIN_BACKUP_PASSPHRASE || pass !== pass2))} onClick={() => void run('backup', async () => {
          const r = await exportBackup(photos, enc ? pass : undefined);
          if (r !== 'cancelled') snack(r === 'shared' ? '已開啟分享表單，可存到「檔案」或 iCloud Drive' : enc ? '加密備份檔已儲存（請牢記密碼）' : '備份檔已儲存');
        })}>{busy === 'backup' ? '產生中…（加密需要幾秒）' : enc ? '匯出加密備份檔' : '匯出備份檔'}</button>
        {enc && pass && pass2 && pass !== pass2 && <p className="insight-limit" role="alert" style={{ margin: '4px 12px 8px' }}>兩次輸入的密碼不一樣</p>}
      </div>
      <Disclosure summary="進階備份選項" className="set-details" style={{ marginTop: 8 }} focusIds={['backup.photos']}>
        <div className="list" style={{ marginTop: 8 }}>
          <div className="field" data-setting-id="backup.photos"><span className="label" style={{ flex: 1 }}>包含收據照片</span><Switch checked={photos} onChange={setPhotos} label="包含照片" /></div>
        </div>
      </Disclosure>

      <div className="section-title">還原備份</div>
      <div className="list">
        <div className="row" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
          <Segmented value={mode} onChange={setMode} options={[{ value: 'merge', label: '合併（保留現有）' }, { value: 'replace', label: '完全取代' }]} ariaLabel="還原方式" />
        </div>
        <label className="row accent" style={{ cursor: 'pointer' }}>
          {busy === 'restore' ? '還原中…' : '選擇備份檔並還原'}
          <input type="file" accept="application/json,.json" className="sr-only" onChange={async (e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (!f) return;
            if (mode === 'replace' && !await ask(AUTH_ENABLED ? '取代模式會清空並覆蓋備份檔中有包含的資料表（未包含的資料表會保留），並同步到其他裝置，確定？' : '取代模式會清空並覆蓋這台裝置上備份檔中有包含的資料表（未包含的資料表會保留），確定？')) return;
            void (async () => {
              if (await isEncryptedBackup(f)) { setPending({ file: f, action: 'restore' }); setRestorePass(''); setRestoreErr(''); return; } // 加密檔：先問密碼
              await run('restore', async () => {
                const r = await restoreBackup(f, mode);
                useSettings.getState().hydrate(await loadSettings());
                snack(`已還原 ${r.rows} 筆資料`);
              });
            })();
          }} />
        </label>
        <label className="row" style={{ cursor: 'pointer' }}>
          <span className="row-main">
            <span className="row-title">{busy === 'verify' ? '檔案驗證中…' : '驗證備份（不寫入帳本）'}</span>
            <span className="row-sub">檢查格式、欄位、資料關聯與餘額；不代表已實際還原</span>
          </span>
          <input type="file" accept="application/json,.json" className="sr-only" onChange={async (e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (!f) return;
            setVerified(null);
            if (await isEncryptedBackup(f)) { setPending({ file: f, action: 'verify' }); setRestorePass(''); setRestoreErr(''); return; }
            await run('verify', async () => {
              const r = await verifyBackup(f);
              setVerified(r);
              snack(`檔案檢查通過，共 ${r.totalRows} 筆資料`);
            });
          }} />
        </label>
      </div>

      {verified && (
        <div className="card">
          <div className="row-title">備份檔案檢查通過（尚未實際還原）</div>
          <div className="row-sub" style={{ whiteSpace: 'normal', marginTop: 4 }}>
            版本 {verified.version || '未知'}{verified.encrypted ? ' · 已加密' : ''} · 匯出時間 {verified.exportedAt ? new Date(verified.exportedAt).toLocaleString('zh-TW', { hourCycle: 'h23' }) : '未知'}
          </div>
          <div className="row-sub" style={{ whiteSpace: 'normal', marginTop: 4 }}>
            帳目 {verified.counts.transactions} 筆 · 帳戶 {verified.counts.accounts} 個 · 分類 {verified.counts.categories} 個 · 規則 {verified.counts.rules} 條 · 照片 {verified.counts.attachments} 張（共 {verified.totalRows} 筆）
          </div>
        </div>
      )}

      {pending && (
        <div className="card" role="dialog" aria-label="輸入備份密碼">
          <div className="row-title">🔐 這是加密的備份檔</div>
          <div className="row-sub" style={{ whiteSpace: 'normal', margin: '4px 0 8px' }}>{pending.file.name}。請輸入匯出時設定的備份密碼（{pending.action === 'verify' ? '僅檢查檔案，不寫入資料' : `還原方式：${mode === 'merge' ? '合併' : '完全取代'}`}）。</div>
          <input className="input" type="password" autoFocus autoComplete="off" value={restorePass} onChange={(e) => setRestorePass(e.target.value)} aria-label="備份密碼" />
          {restoreErr && <p className="auth-error" role="alert">{restoreErr}</p>}
          <div className="btn-row" style={{ marginTop: 10 }}>
            <button className="btn small secondary" onClick={() => setPending(null)}>取消</button>
            <button className="btn small" disabled={!restorePass || !!busy} onClick={() => void run(pending.action, async () => {
              try {
                if (pending.action === 'verify') {
                  const r = await verifyBackup(pending.file, restorePass);
                  setVerified(r);
                  setPending(null);
                  snack(`檔案檢查通過，共 ${r.totalRows} 筆資料`);
                } else {
                  const r = await restoreBackup(pending.file, mode, restorePass);
                  useSettings.getState().hydrate(await loadSettings());
                  setPending(null);
                  snack(`已還原 ${r.rows} 筆資料`);
                }
              } catch (e) {
                if (e instanceof BackupPassphraseError) { setRestoreErr(e.message); return; }
                throw e;
              }
            })}>{busy === 'verify' ? '驗證中…' : busy === 'restore' ? '還原中…' : pending.action === 'verify' ? '解密並檢查' : '解密並還原'}</button>
          </div>
        </div>
      )}

      <div className="section-title">匯出表格</div>
      <div className="list">
        <DateField label="開始" value={range.start} max={range.end} onChange={(v) => setRange((r) => ({ ...r, start: v }))} />
        <DateField label="結束" value={range.end} min={range.start} onChange={(v) => setRange((r) => ({ ...r, end: v }))} />
        <button className="row accent" disabled={!!busy} onClick={() => void run('csv', () => exportCSV(range, `aster-${range.start}_${range.end}`))}>匯出 CSV</button>
        <button className="row accent" disabled={!!busy} onClick={() => void run('xlsx', () => exportXLSX(range, `aster-${range.start}_${range.end}`))}>匯出 Excel（.xlsx，含帳戶、投資、股利）</button>
        <button className="row accent" onClick={() => navigate(`/reports/print?start=${m.start}&end=${m.end}`)}>本月 PDF 報表（列印／儲存為 PDF）</button>
      </div>

      <div className="section-title"><NewMark since="4.0.0" /> 匯入與對帳</div>
      <div className="list">
        <button className="row" onClick={() => navigate('/settings/import')}>
          <span className="row-main"><span className="row-title">從 CSV 匯入・帳單對帳</span><span className="row-sub" style={{ display: 'block' }}>支援銀行／信用卡對帳單與各類 CSV，可手動對應欄位</span></span>
          <Icon name="chevronR" className="row-chev" />
        </button>
      </div>
    </main>
  );
}
