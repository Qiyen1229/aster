/**
 * 台灣電子發票：
 * 1. 紙本發票左側 QR Code（財政部電子發票 QR Code 規格）：
 *    發票字軌(10) 開立日期民國 yyyMMdd(7) 隨機碼(4) 銷售額16進位(8) 總計額16進位(8) 買方統編(8) 賣方統編(8) 加密驗證(24)
 *    之後以「:」分隔：營業人自用區 : 品目筆數 : 總品目筆數 : 中文編碼(0=Big5 1=UTF-8 2=Base64) : 品名:數量:單價 …
 *    右側 QR Code 以「**」開頭，只有品目延續，沒有金額。
 * 2. 財政部「手機條碼載具」消費明細 CSV：以 | 分隔的 M（發票）／D（明細）列；也接受一般 CSV（含「發票號碼」「總金額」欄）。
 */
import { normDate } from './importer';
import { parseCSV, detectDelimiter } from './csv';
import { drawSchedule, invoicePeriod } from '@/domain/invoice-prize';
import { todayKey } from '@/domain/period';
import type { CarrierInvoiceRow } from '@/db/types';

export interface InvoiceItem { name: string; qty?: number; price?: number; amount?: number }
export interface Invoice {
  number: string;
  date: string;
  /** 發票時間 HH:mm:ss（載具查詢才有） */
  time?: string;
  /** 總金額（含稅，元） */
  amount: number;
  sellerId: string;
  sellerName: string;
  status: string;
  items: InvoiceItem[];
}

const rocToIso = (s: string) => normDate(s);

/** 解析紙本發票左側 QR Code 的文字。bytes 提供時可解 Big5 品名。右側 QR（** 開頭）回傳 null。 */
export function parseInvoiceQR(text: string, bytes?: Uint8Array): Invoice | null {
  const t = text.trim();
  if (t.startsWith('**') || t.length < 77) return null;
  const number = t.slice(0, 10);
  if (!/^[A-Z]{2}\d{8}$/.test(number)) return null;
  const date = rocToIso(t.slice(10, 17));
  const total = parseInt(t.slice(29, 37), 16);
  if (!date || !Number.isFinite(total)) return null;
  const sellerId = t.slice(45, 53);
  const items: InvoiceItem[] = [];
  const rest = t.slice(77);
  if (rest.startsWith(':')) {
    const parts = rest.slice(1).split(':');
    const enc = parts[3];
    let fields = parts.slice(4);
    if (enc === '0' && bytes) {
      // Big5：用原始位元組重新解碼後再切欄位
      try {
        const decoded = new TextDecoder('big5').decode(bytes);
        fields = decoded.slice(77).slice(1).split(':').slice(4);
      } catch { /* 瀏覽器不支援 Big5 時保留原字串 */ }
    } else if (enc === '2') {
      try {
        fields = new TextDecoder('utf-8').decode(Uint8Array.from(atob(fields.join(':')), (c) => c.charCodeAt(0))).split(':');
      } catch { fields = []; }
    }
    for (let i = 0; i + 2 < fields.length; i += 3) {
      const name = fields[i].trim();
      if (!name) continue;
      const qty = Number(fields[i + 1]), price = Number(fields[i + 2]);
      items.push({ name, qty: Number.isFinite(qty) ? qty : undefined, price: Number.isFinite(price) ? price : undefined });
    }
  }
  return { number, date, amount: total, sellerId: /^\d{8}$/.test(sellerId) ? sellerId : '', sellerName: '', status: '開立', items };
}

/** 解析載具消費明細（M／D 列或一般 CSV） */
export function parseEinvoiceCsv(text: string): Invoice[] {
  const clean = text.replace(/^﻿/, '');
  const lines = clean.split(/\r?\n/).filter((l) => l.trim());
  const pipe = lines.some((l) => /^(M|D)\|/.test(l.trim()));
  if (pipe) {
    const map = new Map<string, Invoice>();
    for (const raw of lines) {
      const f = raw.trim().split('|').map((x) => x.trim());
      if (f[0] === 'M' && f.length >= 9) {
        // M|載具名稱|載具號碼|發票日期|商店統編|商店店名|發票號碼|總金額|發票狀態
        const date = rocToIso(f[3]);
        if (!date) continue;
        map.set(f[6], { number: f[6], date, sellerId: f[4], sellerName: f[5], amount: Number(f[7].replace(/,/g, '')), status: f[8] || '開立', items: [] });
      } else if (f[0] === 'D' && f.length >= 4) {
        // D|發票號碼|小計|品項名稱
        const inv = map.get(f[1]);
        if (inv) inv.items.push({ name: f[3], amount: Number(f[2].replace(/,/g, '')) });
      }
    }
    return [...map.values()].filter((i) => Number.isFinite(i.amount));
  }
  // 一般 CSV：依標題找欄位
  const rows = parseCSV(clean, detectDelimiter(clean));
  const head = rows[0]?.map((h) => h.trim()) ?? [];
  const col = (...names: string[]) => head.findIndex((h) => names.some((n) => h.includes(n)));
  const iNo = col('發票號碼'), iDate = col('發票日期', '消費時間', '日期', '時間'), iAmt = col('總金額', '總計', '金額'),
    iSubAmt = col('小計'), iSeller = col('商店店名', '賣方名稱', '店家名稱', '店名'),
    iSellerId = col('商店統編', '賣方統編'), iStatus = col('發票狀態', '狀態'), iItem = col('品項名稱', '消費品項', '品名');
  if (iNo < 0 || iDate < 0 || iAmt < 0) return [];
  const map = new Map<string, Invoice>();
  for (const r of rows.slice(1)) {
    const no = (r[iNo] ?? '').trim();
    const date = rocToIso(r[iDate] ?? '');
    if (!/^[A-Z]{2}-?\d{8}$/.test(no) || !date) continue;
    const key = no.replace('-', '');
    const rawAmt = (r[iAmt] ?? '').trim().replace(/,/g, '');
    const parsedAmt = rawAmt !== '' ? Number(rawAmt) : Number.NaN;
    let inv = map.get(key);
    if (!inv) {
      inv = {
        number: key,
        date,
        amount: parsedAmt,
        sellerId: iSellerId >= 0 ? r[iSellerId] ?? '' : '',
        sellerName: iSeller >= 0 ? r[iSeller] ?? '' : '',
        status: iStatus >= 0 ? r[iStatus] || '開立' : '開立',
        items: [],
      };
      map.set(key, inv);
    } else if (Number.isNaN(inv.amount) && Number.isFinite(parsedAmt)) {
      inv.amount = parsedAmt;
    }
    if (iItem >= 0 && r[iItem]) {
      const rawSub = iSubAmt >= 0 ? (r[iSubAmt] ?? '').trim().replace(/,/g, '') : '';
      const subAmt = rawSub !== '' ? Number(rawSub) : Number.NaN;
      inv.items.push(Number.isFinite(subAmt) ? { name: r[iItem], amount: subAmt } : { name: r[iItem] });
    }
  }
  return [...map.values()]
    .map((inv) => {
      if (Number.isNaN(inv.amount) && inv.items.some((it) => typeof it.amount === 'number')) {
        const sum = inv.items.reduce((acc, it) => acc + (it.amount ?? 0), 0);
        return { ...inv, amount: sum };
      }
      return inv;
    })
    .filter((i) => Number.isFinite(i.amount));
}

/** 發票是否作廢／折讓（不入帳） */
export const isVoided = (inv: Invoice | CarrierInvoiceRow | { status: string }) => /作廢|註銷|退回|折讓/.test(inv.status);

/** 給記帳用的簡短備註：前 3 個品名 */
export function invoiceNote(inv: Invoice): string {
  const names = inv.items.map((i) => i.name).filter(Boolean);
  const head = names.slice(0, 3).join('、');
  return names.length > 3 ? `${head} 等 ${names.length} 項` : head;
}

/** 從圖片解讀 QR Code：整張 → 左半 → 右半（紙本發票有兩個 QR，左邊才有金額） */
export async function scanInvoiceImage(file: Blob): Promise<{ invoice: Invoice | null; raw: string | null }> {
  const { default: jsQR } = await import('jsqr');
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
  const w = Math.round(bmp.width * scale), h = Math.round(bmp.height * scale);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(bmp, 0, 0, w, h);
  bmp.close?.();
  const regions = [[0, 0, w, h], [0, 0, Math.ceil(w * 0.6), h], [Math.floor(w * 0.4), 0, Math.ceil(w * 0.6), h]];
  let raw: string | null = null;
  for (const [x, y, rw, rh] of regions) {
    const img = ctx.getImageData(x, y, rw, rh);
    const code = jsQR(img.data, rw, rh, { inversionAttempts: 'attemptBoth' });
    if (!code) continue;
    raw ??= code.data;
    const inv = parseInvoiceQR(code.data, Uint8Array.from(code.binaryData));
    if (inv) return { invoice: inv, raw: code.data };
  }
  return { invoice: null, raw };
}

/** 已記帳的發票號碼（避免重複匯入） */
export const normInvoiceNo = (no: string) => no.trim().toUpperCase().replace(/-/g, '');

export async function existingInvoiceNos(numbers: string[]): Promise<Set<string>> {
  const { db } = await import('@/db/schema');
  const norm = [...new Set(numbers.map(normInvoiceNo).filter(Boolean))];
  if (!norm.length) return new Set();
  const rows = await db.transactions.where('invoiceNo').anyOf(norm).toArray();
  return new Set(rows.filter((t) => !t.deletedAt).map((t) => normInvoiceNo(t.invoiceNo!)));
}

export interface InvoiceImportResult {
  /** 新增的帳目 */
  created: number;
  /** 對到手動記過的帳目（補上發票號碼與商家，不重複記帳） */
  matched: number;
  /** 已記過、作廢或金額為 0 而略過 */
  skipped: number;
  /** 用到預設帳戶的張數（無法判斷付款帳戶） */
  usedDefault: number;
}

/**
 * 批次把發票記成支出：
 * - 已記過的發票號碼、作廢發票略過
 * - 手動記過同一筆（同金額、日期相差 1 天內、商家相近且唯一候選、還沒有發票號碼的支出）→ 補上發票號碼與商家，不重複記帳
 * - 帳戶：自動分類規則指定的帳戶 → 過去同一商家最常用的帳戶 → 預設帳戶
 * - 分類：自動分類規則與商家記憶，找不到則記「其他支出」
 */
export async function importInvoices(list: Invoice[], opts: { defaultAccountId: string; source?: 'carrier' | 'manual' }): Promise<InvoiceImportResult> {
  const [{ db }, { addTransaction, resolveAmounts, restoreTransactions }, { suggestAccount, suggestCategory }, { toMinor, convertMinor }, { getRate }, { getSetting }, { shopSimilar }, aiMod] = await Promise.all([
    import('@/db/schema'), import('@/db/repo/ledger'), import('./autocat'), import('@/domain/money'), import('./fx'), import('@/db/repo/settings'), import('@/domain/dedupe'), import('./ai').catch(() => null),
  ]);
  const base = (await getSetting('baseCurrency')) || 'TWD';
  const accounts = new Map((await db.accounts.toArray()).filter((a) => !a.archived && !a.deletedAt).map((a) => [a.id, a]));
  const cats = (await db.categories.toArray()).filter((c) => !c.archived && !c.deletedAt && !c.system && c.kind === 'expense');
  const expCatNames = cats.filter((c) => c.name !== '其他').map((c) => c.name);
  const canAiClassify = Boolean(aiMod?.aiEnabledLocally?.() && typeof aiMod?.aiClassifyInvoice === 'function' && expCatNames.length);
  let aiClassifyBudget = 8;
  const fallback = accounts.get(opts.defaultAccountId) ?? [...accounts.values()].find((a) => !a.isLiability) ?? [...accounts.values()][0];
  if (!fallback) throw new Error('請先新增帳戶');
  const res: InvoiceImportResult = { created: 0, matched: 0, skipped: 0, usedDefault: 0 };
  const shift = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

  // 先在交易外完成匯率查詢與建議計算，避免 Dexie transaction 內發生非同步網路 await
  type PreparedInv = {
    inv: Invoice;
    normNo: string;
    note: string;
    invTwdMinor: number;
    invBaseMinor: number | null;
    suggestedAcc: Awaited<ReturnType<typeof suggestAccount>>;
    account: NonNullable<typeof fallback>;
    isDefaultAcc: boolean;
    txInput: import('@/db/repo/ledger').TxInput;
    amounts: Awaited<ReturnType<typeof resolveAmounts>>;
  };
  const prepared: PreparedInv[] = [];
  for (const inv of [...list].sort((a, b) => a.date.localeCompare(b.date))) {
    const normNo = normInvoiceNo(inv.number);
    if (!normNo || isVoided(inv) || !(inv.amount > 0)) { res.skipped++; continue; }
    let note = invoiceNote(inv) || inv.sellerName;
    const text = [inv.sellerName, note].filter(Boolean).join(' ');
    const invTwdMinor = toMinor(inv.amount, 'TWD');
    let invBaseMinor: number | null = null;
    if (base === 'TWD') {
      invBaseMinor = invTwdMinor;
    } else {
      const rateTwdToBase = await getRate('TWD', base);
      if (rateTwdToBase) invBaseMinor = convertMinor(invTwdMinor, 'TWD', base, rateTwdToBase);
    }
    const suggestedAcc = await suggestAccount(text, 'expense');
    const account = (suggestedAcc && accounts.get(suggestedAcc.accountId)) || fallback;
    const isDefaultAcc = account === fallback && !(suggestedAcc && accounts.has(suggestedAcc.accountId));
    const sug = await suggestCategory(text, 'expense');
    let categoryId = sug?.categoryId || 'exp-other_exp';
    let categorySource: import('@/db/repo/ledger').TxInput['categorySource'] = sug?.source ?? 'default';
    if (canAiClassify && aiClassifyBudget > 0 && inv.items.length > 0 && categoryId === 'exp-other_exp' && aiMod?.aiClassifyInvoice) {
      aiClassifyBudget -= 1;
      const aiRes = await aiMod.aiClassifyInvoice({
        store: inv.sellerName || '',
        total: inv.amount,
        currency: 'TWD',
        items: inv.items.map((it) => ({ name: it.name, amount: Math.max(0, (it.price ?? 0) * (it.qty || 1)) })),
        categories: expCatNames,
      }).catch(() => null);
      if (aiRes) {
        if (aiRes.summary) note = aiRes.summary;
        const hitCat = aiRes.category ? cats.find((c) => c.name === aiRes.category) : undefined;
        if (hitCat) {
          categoryId = hitCat.id;
          categorySource = 'memory';
        }
      }
    }
    let fxRateDec: string | undefined;
    if (account.currency !== 'TWD') {
      const rate = await getRate('TWD', account.currency);
      if (rate) fxRateDec = rate.toString();
    }
    const txInput: import('@/db/repo/ledger').TxInput = {
      id: `inv-${normNo}`,
      type: 'expense',
      accountId: account.id,
      categoryId,
      amountMinor: invTwdMinor,
      currency: 'TWD',
      date: inv.date,
      ts: new Date(`${inv.date}T${/^\d{2}:\d{2}/.test(inv.time ?? '') ? inv.time!.slice(0, 5) : '12:00'}:00`).getTime(),
      note,
      merchant: inv.sellerName || undefined,
      invoiceNo: normNo,
      tagIds: sug?.tagIds ?? [],
      fxRateDec,
      accountSource: suggestedAcc?.source ?? 'default',
      categorySource,
    };
    const amounts = await resolveAmounts(txInput);
    prepared.push({ inv, normNo, note, invTwdMinor, invBaseMinor, suggestedAcc, account, isDefaultAcc, txInput, amounts });
  }

  if (!prepared.length) return res;

  const matchedWithDecision: Array<{ txId: string; decisionId: string }> = [];
  await db.transaction('rw', [db.transactions, db.transfers, db.accounts, db.attachments, db.durables, db.debts, db.stock_trades], async () => {
    const seenInBatch = new Set<string>();
    const used = new Set<string>();
    for (const p of prepared) {
      if (seenInBatch.has(p.normNo)) { res.skipped++; continue; }
      const byId = await db.transactions.get(p.txInput.id!);
      const byNo = await db.transactions.where('invoiceNo').equals(p.normNo).toArray();
      const activeExists = (byId && !byId.deletedAt) || byNo.some((t) => t.type === 'expense' && !t.deletedAt);
      const deletedExists = (byId && byId.deletedAt != null) || byNo.some((t) => t.type === 'expense' && t.deletedAt != null);
      if (activeExists || (deletedExists && opts.source === 'carrier')) {
        seenInBatch.add(p.normNo);
        res.skipped++;
        continue;
      }

      const candidates = (await db.transactions.where('date').between(shift(p.inv.date, -1), shift(p.inv.date, 1), true, true).toArray())
        .filter((t) => !t.deletedAt && t.type === 'expense' && !t.invoiceNo && !used.has(t.id));
      const invShop = (p.inv.sellerName || p.note || '').trim();
      const matches = candidates.filter((t) => {
        if (Math.abs(Date.parse(t.date) - Date.parse(p.inv.date)) > 86400000) return false;
        const amtOk = t.currency === 'TWD' ? t.amountMinor === p.invTwdMinor : (p.invBaseMinor !== null && t.baseAmountMinor === p.invBaseMinor);
        if (!amtOk) return false;
        const tShop = (t.merchant || t.note || '').trim();
        if (tShop && invShop && !shopSimilar(tShop, invShop)) return false;
        if (p.suggestedAcc && t.accountId !== p.suggestedAcc.accountId) return false;
        return true;
      });
      if (matches.length === 1) {
        const hit = matches[0];
        used.add(hit.id);
        await db.transactions.update(hit.id, {
          invoiceNo: p.normNo,
          merchant: hit.merchant || p.inv.sellerName || undefined,
          note: hit.note || p.note,
          updatedAt: Date.now(),
        });
        if (hit.decisionId) {
          matchedWithDecision.push({ txId: hit.id, decisionId: hit.decisionId });
        }
        seenInBatch.add(p.normNo);
        res.matched++;
        continue;
      }

      if (byId && byId.deletedAt != null) {
        await db.transactions.update(byId.id, {
          ...p.txInput,
          ...p.amounts,
          updatedAt: Date.now(),
        });
        await restoreTransactions([byId.id]);
      } else {
        await addTransaction(p.txInput, p.amounts);
      }
      if (p.isDefaultAcc) res.usedDefault++;
      seenInBatch.add(p.normNo);
      res.created++;
    }
  });
  if (matchedWithDecision.length > 0) {
    void import('./decisionLog')
      .then(({ recordFeedback }) =>
        Promise.all(
          matchedWithDecision.map((m) =>
            recordFeedback({
              decisionId: m.decisionId,
              txId: m.txId,
              signalType: 'external_einvoice',
            }).catch(() => undefined),
          ),
        ),
      )
      .catch(() => undefined);
  }
  return res;
}

export interface CarrierSaveResult {
  saved: number;
  updated: number;
  matched: number;
  unbooked: number;
  voided: number;
  pruned: number;
}

/** 清理已超過該期領獎截止日的載具發票紀錄 */
export async function pruneExpiredCarrierInvoices(today = todayKey()): Promise<number> {
  const { db } = await import('@/db/schema');
  const expired = await db.carrier_invoices.where('claimTo').below(today).primaryKeys();
  if (!expired.length) return 0;
  await db.carrier_invoices.bulkDelete(expired);
  return expired.length;
}

/** 保存載具發票明細至本機倉儲，並自動與帳本交易對帳（僅補發票號碼，不覆寫既有備註） */
export async function saveCarrierInvoices(list: Invoice[]): Promise<CarrierSaveResult> {
  const [{ db }, { toMinor, convertMinor }, { getRate }, { getSetting }, { shopSimilar }] = await Promise.all([
    import('@/db/schema'),
    import('@/domain/money'),
    import('./fx'),
    import('@/db/repo/settings'),
    import('@/domain/dedupe'),
  ]);
  const pruned = await pruneExpiredCarrierInvoices();
  const base = (await getSetting('baseCurrency')) || 'TWD';
  const shift = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
  const res: CarrierSaveResult = { saved: 0, updated: 0, matched: 0, unbooked: 0, voided: 0, pruned };
  if (!list.length) return res;

  // 先預查外幣換算基準（若主幣別非 TWD）
  let rateTwdToBase: Awaited<ReturnType<typeof getRate>> = null;
  if (base !== 'TWD') {
    rateTwdToBase = await getRate('TWD', base);
  }

  const now = Date.now();
  const seen = new Set<string>();
  await db.transaction('rw', [db.carrier_invoices, db.transactions], async () => {
    const usedTx = new Set<string>();
    for (const inv of [...list].sort((a, b) => a.date.localeCompare(b.date))) {
      const normNo = normInvoiceNo(inv.number);
      if (!normNo || seen.has(normNo)) continue;
      seen.add(normNo);

      const period = invoicePeriod(inv.date);
      if (!period) continue;
      const claimTo = drawSchedule(period).claimTo;
      if (claimTo < todayKey()) continue;

      const existingRow = await db.carrier_invoices.get(normNo);
      const voided = isVoided(inv);
      let matchedTxId: string | undefined;

      if (!voided && inv.amount > 0) {
        const byNo = (await db.transactions.where('invoiceNo').equals(normNo).toArray()).find(
          (t) => !t.deletedAt && t.type === 'expense',
        );
        if (byNo) {
          matchedTxId = byNo.id;
          usedTx.add(byNo.id);
        } else {
          const invTwdMinor = toMinor(inv.amount, 'TWD');
          const invBaseMinor = base === 'TWD'
            ? invTwdMinor
            : (rateTwdToBase ? convertMinor(invTwdMinor, 'TWD', base, rateTwdToBase) : null);
          const invShop = (inv.sellerName || invoiceNote(inv) || '').trim();
          const candidates = (await db.transactions.where('date').between(shift(inv.date, -1), shift(inv.date, 1), true, true).toArray())
            .filter((t) => !t.deletedAt && t.type === 'expense' && !t.invoiceNo && !usedTx.has(t.id));
          const hits = candidates.filter((t) => {
            if (Math.abs(Date.parse(t.date) - Date.parse(inv.date)) > 86400000) return false;
            const amtOk = t.currency === 'TWD'
              ? t.amountMinor === invTwdMinor
              : (invBaseMinor !== null && t.baseAmountMinor === invBaseMinor);
            if (!amtOk) return false;
            const tShop = (t.merchant || t.note || '').trim();
            if (tShop && invShop && !shopSimilar(tShop, invShop)) return false;
            return true;
          });
          if (hits.length === 1) {
            const hit = hits[0];
            usedTx.add(hit.id);
            matchedTxId = hit.id;
            await db.transactions.update(hit.id, {
              invoiceNo: normNo,
              merchant: hit.merchant || inv.sellerName || undefined,
              updatedAt: now,
            });
          }
        }
      }

      const items = inv.items.length
        ? inv.items.map((it) => ({
            name: it.name,
            qty: Number(it.qty ?? 1) || 1,
            price: Number(it.price ?? it.amount ?? 0) || 0,
          }))
        : (existingRow?.items ?? []);

      const row: CarrierInvoiceRow = {
        number: normNo,
        date: inv.date,
        time: inv.time || existingRow?.time,
        amount: inv.amount,
        sellerId: inv.sellerId || existingRow?.sellerId,
        sellerName: inv.sellerName || existingRow?.sellerName || '',
        status: inv.status || existingRow?.status || '正常',
        items,
        period,
        claimTo,
        matchedTxId,
        importedAt: existingRow?.importedAt ?? now,
        updatedAt: now,
      };
      await db.carrier_invoices.put(row);

      if (existingRow) res.updated++;
      else res.saved++;

      if (voided) res.voided++;
      else if (matchedTxId) res.matched++;
      else res.unbooked++;
    }
  });
  return res;
}

/** 取得目前有效的載具發票清單（唯讀查詢：於記憶體過濾過期發票，並同步最新對帳狀態） */
export async function listCarrierInvoices(): Promise<CarrierInvoiceRow[]> {
  const { db } = await import('@/db/schema');
  const today = todayKey();
  const rows = (await db.carrier_invoices.toArray()).filter((r) => !r.claimTo || r.claimTo >= today);
  if (!rows.length) return [];

  const nos = rows.map((r) => r.number);
  const txs = (await db.transactions.where('invoiceNo').anyOf(nos).toArray())
    .filter((t) => !t.deletedAt && t.type === 'expense');
  const txByNo = new Map(txs.map((t) => [normInvoiceNo(t.invoiceNo!), t.id]));

  const synced = rows.map((r) => {
    const freshMatched = isVoided(r) ? undefined : txByNo.get(r.number);
    return freshMatched === r.matchedTxId ? r : { ...r, matchedTxId: freshMatched };
  });
  return synced.sort((a, b) => b.date.localeCompare(a.date) || b.number.localeCompare(a.number));
}
