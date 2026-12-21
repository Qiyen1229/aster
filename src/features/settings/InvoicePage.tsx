/**
 * 電子發票：
 * ① 統一發票對獎（含雲端發票專屬獎索引比對與零稅差小獎自動入帳）
 * ② 無法判斷付款帳戶時的預設帳戶（掃描與 CSV 匯入共用）
 * ③ 拍紙本發票左側 QR Code → 預填記帳面板
 * ④ 匯入財政部載具消費明細 CSV（保存完整明細、自動對帳、納入對獎）
 */
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useLiveQuery } from 'dexie-react-hooks';
import { useAccounts, useCategories } from '@/app/hooks';
import { aiClassifyInvoice, aiEnabledLocally, type InvoiceClassifyValue } from '@/services/ai';
import { db } from '@/db/schema';
import type { CarrierInvoiceRow } from '@/db/types';
import {
  existingInvoiceNos, importInvoices, invoiceNote, isVoided, listCarrierInvoices, normInvoiceNo, parseEinvoiceCsv, pruneExpiredCarrierInvoices, saveCarrierInvoices, scanInvoiceImage, type Invoice, type InvoiceImportResult,
} from '@/services/einvoice';
import { suggestAccount, suggestCategory } from '@/services/autocat';
import { useSettings } from '@/stores/settings';
import { useUI, ask } from '@/stores/ui';
import { AccountField } from '@/ui/form';
import { Icon } from '@/ui/Icon';
import { Collapse } from '@/ui/Collapse';

const summary = (r: InvoiceImportResult) =>
  [`新記 ${r.created} 筆`, r.matched ? `對到 ${r.matched} 筆手動記帳` : '', r.skipped ? `略過 ${r.skipped} 張（已記過或作廢）` : '',
    r.usedDefault ? `${r.usedDefault} 筆記到預設帳戶` : ''].filter(Boolean).join('、');

export default function InvoicePage() {
  const navigate = useNavigate();
  const cfg = useSettings((s) => s.einvoice);
  const set = useSettings((s) => s.set);
  const { list: accounts } = useAccounts();
  const { all: categories } = useCategories();
  const [busy, setBusy] = useState('');
  const [aiBusyNo, setAiBusyNo] = useState<string | null>(null);
  const [aiHints, setAiHints] = useState<Record<string, InvoiceClassifyValue>>({});
  const [filter, setFilter] = useState<'all' | 'unbooked' | 'matched' | 'voided'>('all');
  const [expandedNo, setExpandedNo] = useState<string | null>(null);
  const txVer = useLiveQuery(() => db.transactions.count(), []);
  const vaultVer = useLiveQuery(() => db.carrier_invoices.count(), []);
  const savedInvoices = useLiveQuery(
    async () => listCarrierInvoices(),
    [txVer, vaultVer],
  ) ?? [];
  const payable = accounts.filter((a) => a.type !== 'loan' && a.type !== 'brokerage');
  const defaultAcc = payable.find((a) => a.id === cfg.defaultAccountId) ?? payable.find((a) => !a.isLiability) ?? payable[0];
  const snack = (text: string, duration?: number) => useUI.getState().showSnack({ text, duration });
  const update = (patch: Partial<typeof cfg>) => set('einvoice', { ...cfg, ...patch });

  useEffect(() => {
    void pruneExpiredCarrierInvoices();
  }, []);

  const onScan = async (f: File) => {
    setBusy('scan');
    try {
      const { invoice, raw } = await scanInvoiceImage(f);
      if (!invoice) {
        snack(raw?.startsWith('**') ? '讀到的是右側 QR Code，請拍左側（或兩個一起入鏡）' : '找不到發票 QR Code，請拍清楚一點、避免反光');
        return;
      }
      const booked = await existingInvoiceNos([invoice.number]);
      if (booked.has(normInvoiceNo(invoice.number)) || existingRowCheck(invoice.number)) {
        if (!await ask(`發票 ${invoice.number} 已經記過帳，仍要再記一筆？`)) return;
      }
      const note = invoiceNote(invoice);
      const [sug, acc] = await Promise.all([note ? suggestCategory(note, 'expense') : null, note ? suggestAccount(note) : undefined]);
      useUI.getState().openAdd({
        mode: 'expense', amount: String(invoice.amount), date: invoice.date, note, invoiceNo: invoice.number,
        categoryId: sug?.categoryId, tagIds: sug?.tagIds.length ? sug.tagIds : undefined, accountId: acc?.accountId ?? defaultAcc?.id,
      });
    } catch (e) {
      snack(`無法讀取圖片：${(e as Error).message}`);
    } finally { setBusy(''); }
  };

  const existingRowCheck = (no: string) => {
    const norm = normInvoiceNo(no);
    return savedInvoices.some((x) => normInvoiceNo(x.number) === norm && !!x.matchedTxId);
  };

  const onCsv = async (f: File) => {
    setBusy('csv');
    try {
      const buf = await f.arrayBuffer();
      let text = new TextDecoder('utf-8').decode(buf);
      if ((text.match(/\uFFFD/g)?.length ?? 0) > 5) { try { text = new TextDecoder('big5').decode(buf); } catch { /* 不支援 */ } }
      const inv = parseEinvoiceCsv(text);
      if (!inv.length) { snack('檔案中找不到發票資料，請確認是財政部載具的消費明細匯出檔'); return; }
      const r = await saveCarrierInvoices(inv);
      const total = r.saved + r.updated;
      snack(`已保存 ${total} 張發票（已對帳 ${r.matched} 張、未記帳 ${r.unbooked} 張${r.voided ? `、作廢 ${r.voided} 張` : ''}），不記帳也會自動納入對獎`, 7000);
    } catch (e) {
      snack(`匯入失敗：${(e as Error).message}`, 7000);
    } finally {
      setBusy('');
    }
  };

  const toInvoice = (row: CarrierInvoiceRow): Invoice => ({
    number: row.number,
    date: row.date,
    time: row.time,
    amount: row.amount,
    sellerId: row.sellerId ?? '',
    sellerName: row.sellerName,
    status: row.status,
    items: row.items.map((it) => ({ name: it.name, qty: it.qty, price: it.price })),
  });

  const bookRows = async (rows: CarrierInvoiceRow[]) => {
    if (!rows.length || !defaultAcc) return;
    setBusy('import');
    try {
      const r = await importInvoices(rows.map(toInvoice), { defaultAccountId: defaultAcc.id, source: 'carrier' });
      snack(summary(r), 7000);
      await saveCarrierInvoices(rows.map(toInvoice));
    } catch (e) {
      snack(`補記帳失敗：${(e as Error).message}`);
    } finally {
      setBusy('');
    }
  };

  const unbookedRows = savedInvoices.filter((r) => !isVoided(r) && r.amount > 0 && !r.matchedTxId);
  const matchedRows = savedInvoices.filter((r) => !isVoided(r) && !!r.matchedTxId);
  const voidedRows = savedInvoices.filter((r) => isVoided(r));
  const shownRows = filter === 'unbooked' ? unbookedRows
    : filter === 'matched' ? matchedRows
      : filter === 'voided' ? voidedRows
        : savedInvoices;

  return (
    <main className="page">
      <header className="topbar">
        <button className="icon-btn" aria-label="返回" onClick={() => navigate(-1)}><Icon name="chevronL" /></button>
        <h1>電子發票</h1>
        <div style={{ width: 44 }} />
      </header>

      <div className="section-title">對獎</div>
      <div className="list">
        <button className="row accent" onClick={() => navigate('/settings/invoice/prize')}>
          <span className="row-main">🎉 統一發票對獎<span className="row-sub" style={{ display: 'block', whiteSpace: 'normal' }}>每期開獎後自動比對一般獎與雲端發票專屬獎，零稅差小獎自動入帳</span></span>
          <Icon name="chevronR" className="row-chev" />
        </button>
      </div>

      <div className="section-title">記到哪個帳戶</div>
      <div className="list">
        <div data-setting-id="invoice.defaultAccount">
          <AccountField label="預設帳戶" value={defaultAcc?.id ?? ''} onChange={(v) => update({ defaultAccountId: v })} accounts={accounts}
            filter={(a) => a.type !== 'loan' && a.type !== 'brokerage'} />
        </div>
        <button className="row" onClick={() => navigate('/settings/rules')}>
          <span className="row-main"><span className="row-title">依商家指定帳戶</span>
            <span className="row-sub" style={{ display: 'block', whiteSpace: 'normal' }}>先看自動分類規則有沒有指定帳戶（例如「全聯」→ 全支付），再看你在同一商家最常用的帳戶，都沒有才記到預設帳戶</span></span>
          <Icon name="chevronR" className="row-chev" />
        </button>
      </div>

      <div className="section-title">掃描紙本發票</div>
      <div className="list">
        <label className="row accent" style={{ cursor: 'pointer' }}>
          <Icon name="camera" />
          <span className="row-main">{busy === 'scan' ? '辨識中…' : '拍攝發票左側 QR Code'}</span>
          <input type="file" accept="image/*" className="sr-only" disabled={!!busy}
            onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void onScan(f); }} />
        </label>
      </div>

      <div className="section-title">匯入載具消費明細</div>
      <div className="list">
        <label className="row accent" style={{ cursor: 'pointer' }}>
          <Icon name="download" />
          <span className="row-main">選擇消費明細 CSV</span>
          <input type="file" accept=".csv,text/csv,text/plain" className="sr-only"
            onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void onCsv(f); }} />
        </label>
        <div className="row"><span className="row-main row-sub" style={{ whiteSpace: 'normal' }}>
          到財政部電子發票整合服務平台，用手機條碼登入 →「消費明細查詢」→ 匯出 CSV。匯入後會自動保存完整商品明細至該期領獎截止（約 6 個月）、自動對帳已記項目，並納入統一發票與雲端專屬獎對獎。
        </span></div>
      </div>

      {savedInvoices.length > 0 && (
        <>
          <div className="section-title">已保存的載具發票（{savedInvoices.length} 張・保留至領獎截止）</div>
          <div className="wrap-chips" style={{ marginBottom: 10 }}>
            <button type="button" className="pill" aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>全部（{savedInvoices.length}）</button>
            <button type="button" className="pill" aria-pressed={filter === 'unbooked'} onClick={() => setFilter('unbooked')}>未記帳（{unbookedRows.length}）</button>
            <button type="button" className="pill" aria-pressed={filter === 'matched'} onClick={() => setFilter('matched')}>已對帳（{matchedRows.length}）</button>
            {voidedRows.length > 0 && (
              <button type="button" className="pill" aria-pressed={filter === 'voided'} onClick={() => setFilter('voided')}>作廢（{voidedRows.length}）</button>
            )}
          </div>
          {shownRows.length === 0 ? (
            <div className="card muted">這個分類目前沒有發票。</div>
          ) : (
            <div className="list">
              {shownRows.slice(0, 100).map((i) => {
                const voided = isVoided(i);
                const statusLabel = voided ? i.status : i.matchedTxId ? '已對帳' : '未記帳';
                const expanded = expandedNo === i.number;
                return (
                  <div key={i.number} className="row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6, opacity: voided ? 0.5 : 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <button
                        type="button"
                        className="row-main"
                        style={{ textAlign: 'left' }}
                        aria-expanded={expanded}
                        onClick={() => setExpandedNo(expanded ? null : i.number)}
                      >
                        <div className="row-title">{i.sellerName || i.sellerId || i.number}</div>
                        <div className="row-sub row-sub-wrap">
                          {i.date} · {i.number} · {statusLabel}{i.items.length > 0 ? ` · ${i.items.length} 項明細` : ''}
                        </div>
                      </button>
                      <span className="num">{i.amount.toLocaleString()}</span>
                      {!voided && !i.matchedTxId && i.amount > 0 && (
                        <button
                          type="button"
                          className="pill accent-pill"
                          disabled={!!busy || !defaultAcc}
                          onClick={() => void bookRows([i])}
                        >
                          補記帳
                        </button>
                      )}
                    </div>
                    <Collapse open={expanded}>
                      <div className="inbox-note-bar" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 4 }}>
                        <div className="muted" style={{ fontSize: '0.76rem' }}>
                          {invoiceNote(toInvoice(i)) || '無商品明細'} · 領獎至 {i.claimTo}
                        </div>
                        {i.items.map((it, idx) => (
                          <div key={idx} style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.82rem' }}>
                            <span>{it.name} × {it.qty}</span>
                            <span className="num">${it.price.toLocaleString()}</span>
                          </div>
                        ))}
                        {i.items.length > 0 && aiEnabledLocally() && (
                          <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 6 }}>
                            {aiHints[i.number] ? (
                              <div className="muted" style={{ fontSize: '0.8rem' }}>
                                <div>
                                  Cilo 摘要：<b>{aiHints[i.number].summary || '（無）'}</b>
                                  {aiHints[i.number].category ? ` · 建議分類「${aiHints[i.number].category}」` : ''}
                                </div>
                                {aiHints[i.number].splits.length >= 2 && (
                                  <div style={{ marginTop: 4 }}>
                                    拆帳建議：
                                    {aiHints[i.number].splits.map((s, si) => (
                                      <span key={si} style={{ marginRight: 8 }}>
                                        {s.category}（{s.note}）${s.amount.toLocaleString()}
                                      </span>
                                    ))}
                                  </div>
                                )}
                              </div>
                            ) : (
                              <button
                                type="button"
                                className="pill"
                                disabled={aiBusyNo === i.number}
                                onClick={async () => {
                                  const expCats = categories.filter((c) => c.kind === 'expense' && !c.archived && !c.deletedAt && !c.system && c.name !== '其他').map((c) => c.name);
                                  setAiBusyNo(i.number);
                                  try {
                                    const res = await aiClassifyInvoice({
                                      store: i.sellerName || '',
                                      total: i.amount,
                                      currency: 'TWD',
                                      items: i.items.map((it) => ({ name: it.name, amount: Math.max(0, it.price * (it.qty || 1)) })),
                                      categories: expCats,
                                    });
                                    if (res) setAiHints((prev) => ({ ...prev, [i.number]: res }));
                                    else snack('暫時無法分析這張發票明細');
                                  } finally {
                                    setAiBusyNo(null);
                                  }
                                }}
                              >
                                {aiBusyNo === i.number ? '分析中…' : 'Cilo 品項摘要／拆帳建議'}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    </Collapse>
                  </div>
                );
              })}
            </div>
          )}
          {unbookedRows.length > 0 && (
            <button className="btn" disabled={!defaultAcc || !!busy} onClick={() => void bookRows(unbookedRows)}>
              {busy === 'import' ? '補記帳中…' : `補記帳全部未記帳發票（${unbookedRows.length} 張）`}
            </button>
          )}
        </>
      )}
    </main>
  );
}
