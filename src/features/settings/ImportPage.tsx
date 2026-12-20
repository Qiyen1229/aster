/**
 * CSV 匯入精靈：① 選檔 ② 欄位對應（自動辨識 Moze、套用已存的銀行格式）③ 預覽與檢查（疑似重複、自動分類）④ 匯入
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { parseCSV } from '@/services/csv';
import {
  autoMap, enrichRows, enrichRowsWithAi, FIELD_LABELS, headerSignature, parseRows, planImport, runImport, type FieldKey, type ImportPlan, type Mapping, type ParsedRow,
} from '@/services/importer';
import { uid } from '@/db/schema';
import { categoryLabel, useAccounts, useCategories } from '@/app/hooks';
import { CustomSelect } from '@/ui/form';
import { Disclosure } from '@/ui/Collapse';
import { useSettings } from '@/stores/settings';
import { askInput, useUI } from '@/stores/ui';
import { Icon } from '@/ui/Icon';
import { NewMark } from '@/ui/NewMark';
import { Intro } from '@/ui/Hint';
import { aiEnabledLocally, aiMapColumns, aiStatement, quotaLabel, type StatementEntry } from '@/services/ai';
import { ReconcilePanel } from './ReconcilePanel';

function inferPositiveIsExpense(rows: string[][], amountCol: number): boolean {
  let pos = 0;
  let neg = 0;
  for (const r of rows) {
    const raw = (r[amountCol] ?? '').replace(/[,\s$NTWD¥€£]/gi, '').trim();
    if (!raw) continue;
    const n = Number(raw);
    if (!Number.isFinite(n) || n === 0) continue;
    if (n > 0) pos += 1;
    else neg += 1;
  }
  const total = pos + neg;
  if (!total) return false;
  return pos > neg && neg / total < 0.35;
}

/** 帳戶名稱建議（匯入到既有帳戶） */
function AccountNames() {
  const { list } = useAccounts();
  return <datalist id="import-accounts">{list.map((a) => <option key={a.id} value={a.name} />)}</datalist>;
}

export default function ImportPage() {
  const navigate = useNavigate();
  const base = useSettings((s) => s.baseCurrency);
  const [step, setStep] = useState(0);
  const [fileName, setFileName] = useState('');
  const [rows, setRows] = useState<string[][]>([]);
  const [mapping, setMapping] = useState<Mapping>({});
  const [isMoze, setIsMoze] = useState(false);
  // 從帳戶頁的「帳單對帳」進來：?mode=reconcile&account=帳戶名稱——只顯示對帳，並預選該帳戶
  const [qp] = useSearchParams();
  const reconOnly = qp.get('mode') === 'reconcile';
  const [defAccount, setDefAccount] = useState(qp.get('account') || '匯入帳戶');
  const [plan, setPlan] = useState<ImportPlan | null>(null);
  const [busy, setBusy] = useState(false);
  const [positiveIsExpense, setPositiveIsExpense] = useState(false);
  const [hasSavedProfile, setHasSavedProfile] = useState(false);
  const [includedDupLines, setIncludedDupLines] = useState<Set<number>>(() => new Set());
  const [enriched, setEnriched] = useState<ParsedRow[]>([]);
  const previewRevRef = useRef(0);
  const [profileName, setProfileName] = useState('');
  /** 對帳模式：不匯入，只拿帳單跟帳本核對（CSV 或帳單截圖） */
  const [mode, setMode] = useState<'import' | 'reconcile'>(reconOnly ? 'reconcile' : 'import');
  const [recon, setRecon] = useState<{ csv?: ParsedRow[]; ai?: StatementEntry[]; total?: number | null } | null>(null);
  const profiles = useSettings((s) => s.importProfiles);
  const { map: catMap } = useCategories();
  const header = rows[0] ?? [];
  const body = rows.slice(1);
  const dupRows = useMemo(() => enriched.filter((r) => r.dup && !r.error), [enriched]);
  const parsed = useMemo(() => enriched.filter((r) => !(r.dup && !includedDupLines.has(r.line))), [enriched, includedDupLines]);
  useEffect(() => { if (step === 2) void planImport(parsed).then(setPlan); }, [parsed, step]);

  const onShot = async (files: FileList | null) => {
    const list = [...(files ?? [])].slice(0, 4);
    if (!list.length) return;
    setBusy(true);
    try {
      const all: StatementEntry[] = [];
      let total: number | null = null, quota = '';
      for (const f of list) {
        const r = await aiStatement(f);
        all.push(...r.entries);
        if (r.total) total = (total ?? 0) + r.total; // 多張截圖各自的合計相加
        quota = quotaLabel(r.quota);
      }
      // 多張截圖可能重疊截到同一筆：日期＋金額＋說明完全相同的只留一筆
      const seen = new Set<string>();
      const uniq = all.filter((e) => { const k = `${e.date}|${e.amount}|${e.merchant}|${e.type}`; if (seen.has(k)) return false; seen.add(k); return true; });
      setMode('reconcile'); setRecon({ ai: uniq, total: list.length > 1 ? null : total }); setStep(2);
      useUI.getState().showSnack({ text: `讀到 ${uniq.length} 筆明細（${quota}）` });
    } catch (e) { useUI.getState().showSnack({ text: (e as Error).message }); } finally { setBusy(false); }
  };

  const onFile = async (f: File) => {
    const buf = await f.arrayBuffer();
    // 先試 UTF-8；出現大量亂碼時改用 Big5（舊版 Excel 匯出的中文 CSV）
    let text = new TextDecoder('utf-8').decode(buf);
    if ((text.match(/�/g)?.length ?? 0) > 5) { try { text = new TextDecoder('big5').decode(buf); } catch { /* 不支援 */ } }
    const r = parseCSV(text);
    if (r.length < 2) { useUI.getState().showSnack({ text: '檔案沒有資料列' }); return; }
    setRows(r);
    setFileName(f.name);
    const m = autoMap(r[0]);
    const saved = useSettings.getState().importProfiles.find((p) => p.header === headerSignature(r[0]));
    if (saved && !m.isMoze) {
      setMapping(saved.mapping);
      setDefAccount(saved.defAccount);
      setPositiveIsExpense(saved.positiveIsExpense);
      setHasSavedProfile(true);
      setProfileName(saved.name);
      useUI.getState().showSnack({ text: `已套用格式「${saved.name}」` });
    } else {
      setMapping(m.mapping);
      setHasSavedProfile(false);
      setProfileName('');
      const hasAmt = m.mapping.amount !== undefined || m.mapping.debit !== undefined || m.mapping.credit !== undefined;
      if ((m.mapping.date === undefined || !hasAmt) && aiEnabledLocally()) {
        const sig = headerSignature(r[0]);
        void aiMapColumns(r[0], r.slice(1, 4)).then((aiMap) => {
          const validKeys = Object.keys(FIELD_LABELS) as FieldKey[];
          let filled = 0;
          setMapping((prev) => {
            if (headerSignature(r[0]) !== sig) return prev;
            const next = { ...prev };
            for (const k of validKeys) {
              const col = aiMap[k];
              if (next[k] === undefined && typeof col === 'number' && col >= 0 && col < r[0].length) {
                next[k] = col;
                filled += 1;
              }
            }
            return filled ? next : prev;
          });
          if (filled > 0) useUI.getState().showSnack({ text: 'Cilo 已協助猜測缺少的欄位，請確認後繼續' });
        }).catch(() => undefined);
      }
    }
    setIncludedDupLines(new Set());
    setIsMoze(m.isMoze);
    setStep(1);
  };

  const preview = async (overridePositive?: boolean) => {
    const hasAmount = mapping.amount !== undefined || mapping.debit !== undefined || mapping.credit !== undefined;
    if (mapping.date === undefined || !hasAmount) { useUI.getState().showSnack({ text: '至少要對應「日期」與「金額」（或支出／存入金額）' }); return; }
    const nextPos = overridePositive !== undefined
      ? overridePositive
      : (mapping.type === undefined && mapping.amount !== undefined && !hasSavedProfile)
        ? inferPositiveIsExpense(body, mapping.amount)
        : positiveIsExpense;
    if (nextPos !== positiveIsExpense) setPositiveIsExpense(nextPos);
    setBusy(true);
    try {
      setPlan(null);
      const parsedRows = parseRows(body, mapping, { currency: base, account: defAccount }, { positiveIsExpense: nextPos });
      if (mode === 'reconcile') { setRecon({ csv: parsedRows }); setStep(2); return; }
      setIncludedDupLines(new Set());
      const localEnriched = await enrichRows(parsedRows);
      setEnriched(localEnriched);
      setStep(2);
      const rev = ++previewRevRef.current;
      if (aiEnabledLocally()) {
        void enrichRowsWithAi(localEnriched).then(({ rows: aiRows, changed }) => {
          if (changed > 0 && previewRevRef.current === rev) {
            setEnriched(aiRows);
            useUI.getState().showSnack({ text: `Cilo 已協助補齊／精簡 ${changed} 筆匯入內容` });
          }
        }).catch(() => undefined);
      }
    } finally { setBusy(false); }
  };

  const saveProfile = async () => {
    const name = profileName.trim() || await askInput({ title: '格式名稱', placeholder: '例如：玉山信用卡', defaultValue: fileName.replace(/\.csv$/i, ''), required: true, maxLength: 40, confirmText: '儲存' });
    if (!name) return;
    const sig = headerSignature(header);
    const rest = profiles.filter((p) => p.header !== sig);
    useSettings.getState().set('importProfiles', [...rest, { id: uid(), name, header: sig, mapping, defAccount, positiveIsExpense }]);
    setProfileName(name);
    useUI.getState().showSnack({ text: `已儲存格式「${name}」，下次匯入同樣欄位的檔案會自動套用` });
  };

  return (
    <main className="page">
      <header className="topbar">
        <button className="icon-btn" aria-label="返回" onClick={() => { if (step === 2 && mode === 'reconcile' && recon?.ai) { setStep(0); setRecon(null); setMode(reconOnly ? 'reconcile' : 'import'); } else if (step) setStep(step - 1); else navigate(-1); }}><Icon name="chevronL" /></button>
        <h1>{mode === 'reconcile' ? '帳單對帳' : '匯入 CSV'}</h1>
        <div style={{ width: 44 }} />
      </header>
      {mode !== 'reconcile' && (
        <div className="steps" aria-hidden="true">{Array.from({ length: 4 }, (_, i) => <i key={i} className={i === step ? 'on' : ''} />)}</div>
      )}

      {step === 0 && (
        <>
          {!reconOnly && (
            <>
          <div className="card">
            <p style={{ marginTop: 0 }}><b>支援格式</b></p>
            <ul className="muted" style={{ paddingLeft: 20, fontSize: '0.9rem', lineHeight: 1.7 }}>
              <li><b>銀行／信用卡對帳單</b>：網銀下載的 CSV。支援支出／存入分兩欄與民國年日期；疑似重複會略過，沒有分類時依「自動分類規則」帶入</li>
              <li><b>電子發票</b>：請改用「設定 → 電子發票匯入」</li>
              <li>其他記帳 App 或 Excel 匯出的 CSV（UTF-8 或 Big5），下一步可手動對應欄位</li>
              <li>找不到的帳戶、分類、標籤會自動建立；匯入完成後自動重算所有帳戶餘額</li>
            </ul>
            <p className="muted" style={{ fontSize: '0.85rem', marginBottom: 0 }}>建議先到「備份」匯出一份備份再匯入。</p>
          </div>
          <label className="btn" style={{ cursor: 'pointer' }} onClick={() => setMode('import')}>
            選擇 CSV 檔（匯入）
            <input type="file" accept=".csv,text/csv,text/plain" className="sr-only" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; setMode('import'); if (f) void onFile(f); }} />
          </label>
            </>
          )}
          <div className="card" style={{ marginTop: reconOnly ? 0 : 12 }}>
            <p style={{ marginTop: 0 }}><NewMark since="4.0.0" /> <b>🧾 對帳：核對帳單和你的帳本</b></p>
            <p className="muted" style={{ fontSize: '0.88rem', marginTop: 0, whiteSpace: 'normal' }}>拿信用卡或銀行帳單核對帳本：找出漏記和金額有差的，一鍵補齊。</p>
            <label className="btn tinted" style={{ cursor: 'pointer' }}>
              用帳單 CSV 對帳
              <input type="file" accept=".csv,text/csv,text/plain" className="sr-only" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; setMode('reconcile'); if (f) void onFile(f); }} />
            </label>
            {aiEnabledLocally() ? (
              <label className="btn tinted" style={{ cursor: 'pointer', marginTop: 8 }} aria-disabled={busy}>
                {busy ? 'Cilo 讀取中…' : '📄 用帳單截圖／PDF 對帳（Cilo，每份 2 點額度）'}
                <input type="file" accept="image/*,.pdf,application/pdf" multiple className="sr-only" disabled={busy} onChange={(e) => { const f = e.target.files; void onShot(f).finally(() => { e.target.value = ''; }); }} />
              </label>
            ) : <p className="row-sub" style={{ marginBottom: 0, whiteSpace: 'normal' }}>開啟 Cilo 後也能直接上傳帳單截圖或 PDF 對帳（設定 → Cilo）。</p>}
            <Intro id="import.recon">日期容差 ±3 天，金額與商家一起比對，全程在你的手機完成，補齊後可復原。截圖／PDF 只送給 Cilo 讀取（不保存），讀到的加總會和帳單合計驗證；截圖一次最多 4 張，PDF 建議 4 MB 內。</Intro>
          </div>
        </>
      )}

      {step === 1 && (
        <>
          <div className="card glass">
            <div><b>{fileName}</b></div>
            <div className="muted" style={{ fontSize: '0.85rem' }}>{body.length} 列資料{isMoze ? '・已辨識為 Moze 匯出格式 ✓' : ''}</div>
          </div>
          <div className="section-title">欄位對應</div>
          <div className="list">
            {(Object.keys(FIELD_LABELS) as FieldKey[]).map((k) => (
              <div key={k} className="field">
                <span className="label">{FIELD_LABELS[k]}</span>
                <CustomSelect
                  title={FIELD_LABELS[k]}
                  value={mapping[k] === undefined ? '' : String(mapping[k])}
                  onChange={(val) => setMapping((m) => ({ ...m, [k]: val === '' ? undefined : Number(val) }))}
                  options={[
                    { value: '', label: '（不使用）' },
                    ...header.map((h, i) => ({ value: String(i), label: `${h || `第 ${i + 1} 欄`}（例：${(body[0]?.[i] ?? '').slice(0, 12)}）` })),
                  ]}
                />
              </div>
            ))}
            {mapping.account === undefined && (
              <div className="field"><span className="label">{mode === 'reconcile' ? '對帳的帳戶' : '匯入到帳戶'}</span><input value={defAccount} onChange={(e) => setDefAccount(e.target.value)} list="import-accounts" aria-label="匯入到帳戶" /></div>
            )}
          </div>
          <AccountNames />
          <p className="muted" style={{ fontSize: '0.8rem', margin: '0 8px 12px' }}>沒有「類型」欄位時，系統會在預覽頁依金額正負分布自動判斷支出／收入方向。帳戶名稱和現有帳戶相同就記入，否則建立新帳戶。</p>
          {!isMoze && <button className="btn tinted" style={{ marginBottom: 8 }} onClick={saveProfile}>{profileName ? `更新格式「${profileName}」` : '把這個欄位對應存成格式'}</button>}
          <button className="btn" disabled={busy} onClick={() => void preview()}>{busy ? '檢查中…' : '下一步：預覽'}</button>
        </>
      )}

      {step === 2 && mode === 'reconcile' && recon && (
        <ReconcilePanel csvRows={recon.csv} aiEntries={recon.ai} printedTotal={recon.total} defaultAccountName={defAccount} onDone={() => navigate('/ledger')} />
      )}

      {step === 2 && mode === 'import' && plan && (
        <>
          <div className="card glass">
            <div className="stat-grid">
              <div className="stat"><div className="k">帳目</div><div className="v num">{plan.txs}</div></div>
              <div className="stat"><div className="k">轉帳</div><div className="v num">{plan.transfers}</div></div>
              <div className="stat"><div className="k">略過</div><div className="v num">{plan.skipped + plan.errors.length + dupRows.filter((r) => !includedDupLines.has(r.line)).length}</div></div>
            </div>
            {mapping.type === undefined && mapping.amount !== undefined && (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
                <span className="muted" style={{ fontSize: '0.82rem' }}>
                  自動判為：{positiveIsExpense ? '正數＝支出（負數＝退款）' : '負數＝支出（正數＝收入）'}
                </span>
                <button type="button" className="pill" disabled={busy} onClick={() => void preview(!positiveIsExpense)}>
                  切換正負方向
                </button>
              </div>
            )}
            {dupRows.length > 0 && (
              <Disclosure
                className="set-details"
                summary={<span>已自動略過 {dupRows.filter((r) => !includedDupLines.has(r.line)).length} 筆疑似重複（點開檢視／復原）</span>}
              >
                <div className="list" style={{ marginTop: 8 }}>
                  {dupRows.map((r) => {
                    const included = includedDupLines.has(r.line);
                    return (
                      <div key={r.line} className="row">
                        <div className="row-main">
                          <div className="row-title">{r.note || r.sub || r.main || '（無備註）'}</div>
                          <div className="row-sub">{r.date} · {r.amount.abs().toString()} {r.currency} · {r.dup}</div>
                        </div>
                        <button
                          type="button"
                          className="pill"
                          aria-pressed={included}
                          onClick={() => setIncludedDupLines((prev) => {
                            const next = new Set(prev);
                            if (next.has(r.line)) next.delete(r.line);
                            else next.add(r.line);
                            return next;
                          })}
                        >
                          {included ? '維持略過' : '仍要匯入'}
                        </button>
                      </div>
                    );
                  })}
                </div>
              </Disclosure>
            )}
            {enriched.some((r) => r.autoCategoryId) && <p style={{ fontSize: '0.85rem' }}>🪄 {enriched.filter((r) => r.autoCategoryId).length} 筆依規則／過去記帳自動分類</p>}
            {plan.newAccounts.length > 0 && <p style={{ fontSize: '0.85rem' }}>將建立帳戶：{plan.newAccounts.join('、')}</p>}
            {plan.newCategories.length > 0 && <p style={{ fontSize: '0.85rem' }}>將建立分類：{plan.newCategories.slice(0, 12).join('、')}{plan.newCategories.length > 12 ? ` 等 ${plan.newCategories.length} 個` : ''}</p>}
            {plan.skipped > 0 && <p className="muted" style={{ fontSize: '0.8rem' }}>「應收／應付款項」類型 {plan.skipped} 列會略過，可在「分帳」手動建立。</p>}
          </div>
          {plan.errors.length > 0 && (
            <>
              <div className="section-title">無法匯入的列（{plan.errors.length}）</div>
              <div className="list">{plan.errors.slice(0, 20).map((r) => <div key={r.line} className="row"><span className="num muted">第 {r.line} 列</span><span className="row-main">{r.error}</span></div>)}</div>
            </>
          )}
          <div className="section-title">預覽（前 15 列）</div>
          <div className="list">
            {parsed.filter((r) => !r.error).slice(0, 15).map((r) => (
              <div key={r.line} className="row">
                <div className="row-main">
                  <div className="row-title">{r.note || r.sub || r.main || '（無備註）'}</div>
                  <div className="row-sub">{r.date} · {r.kind === 'transfer_out' ? `轉出 ${r.account}` : r.kind === 'transfer_in' ? `轉入 ${r.account}` : `${r.main ? `${r.main}${r.sub ? ` › ${r.sub}` : ''}` : r.autoCategoryId ? `🪄 ${categoryLabel(catMap, r.autoCategoryId)}` : '其他'} · ${r.account}`}{r.dup ? ` · ⚠️ 疑似重複（${r.dup}）` : ''}</div>
                </div>
                <span className="num">{r.kind === 'income' || r.kind === 'transfer_in' ? '+' : r.kind === 'adjust' ? '±' : '-'}{r.amount.abs().toString()} {r.currency}</span>
              </div>
            ))}
          </div>
          <button className="btn" disabled={busy || plan.txs + plan.transfers === 0} onClick={async () => {
            setBusy(true);
            try {
              const r = await runImport(parsed, base);
              useUI.getState().showSnack({ text: `匯入完成：${r.txs} 筆帳目、${r.transfers} 筆轉帳` });
              setStep(3);
            } catch (e) { useUI.getState().showSnack({ text: `匯入失敗：${(e as Error).message}` }); }
            finally { setBusy(false); }
          }}>{busy ? '匯入中…' : `確認匯入 ${plan.txs + plan.transfers} 筆`}</button>
        </>
      )}

      {step === 3 && (
        <div className="card" style={{ textAlign: 'center' }}>
          <div style={{ fontSize: 48 }}>🎉</div>
          <h3>匯入完成</h3>
          <p className="muted">帳戶餘額已依匯入的帳目重新計算。若期初餘額與實際不同，可到帳戶頁使用「調整餘額」。</p>
          <button className="btn" onClick={() => navigate('/ledger')}>查看帳目</button>
        </div>
      )}
    </main>
  );
}
