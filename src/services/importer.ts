/**
 * CSV 匯入精靈的核心：欄位自動對應（含 Moze 匯出格式）、資料列轉換、轉帳配對、建立缺少的帳戶與分類、批次寫入。
 *
 * Moze 匯出 CSV 欄位（Moze 3／4）：
 *   帳戶, 幣種, 記錄類型, 主類別, 子類別, 金額, 手續費, 折扣, 名稱, 商家, 日期, 時間, 專案, 描述, 標籤, 對象
 * 記錄類型：支出／收入／轉出／轉入／餘額調整／應收款項／應付款項…；支出金額為負數。
 * 轉帳在 Moze 中以「轉出」「轉入」兩列表示，本工具會依日期、時間、金額配對成一筆轉帳。
 *
 * 銀行／信用卡對帳單：
 * - 支出、存入分成兩欄（提款／存入、支出金額／收入金額）時對應到「支出金額」「存入金額」
 * - 民國年日期（113/10/01、1131001）與 20241001 自動轉換
 * - 信用卡帳單金額為正數代表消費時，勾選「正數代表支出」
 * - 疑似重複：同帳戶、同金額、日期相差一天內的既有帳目（或同一張電子發票）預設略過
 * - 沒有分類欄位時，依自動分類規則與商家記憶帶入分類
 * - 欄位對應可存成「格式」，下次匯入同一家銀行的檔案自動套用
 */
import Decimal from 'decimal.js';
import { db, uid } from '@/db/schema';
import type { Account, Category, CategoryKind, Transaction, Transfer, TxType } from '@/db/types';
import { recomputeBalances } from '@/db/repo/accounts';
import { convertMinor, currencyInfo, toMinor } from '@/domain/money';
import { resolveRate } from './fx';
import { CATEGORY_COLORS } from '@/db/seed/categories';
import { suggestCategory } from './autocat';

export type FieldKey = 'date' | 'time' | 'type' | 'amount' | 'debit' | 'credit' | 'currency' | 'account' | 'toAccount' | 'main' | 'sub' | 'note' | 'merchant' | 'tags' | 'project' | 'fee' | 'desc';

export const FIELD_LABELS: Record<FieldKey, string> = {
  date: '日期 *', time: '時間', type: '類型', amount: '金額 *', debit: '支出金額', credit: '存入金額', currency: '幣別', account: '帳戶 *', toAccount: '轉入帳戶',
  main: '主分類', sub: '子分類', note: '名稱／備註', merchant: '商家', tags: '標籤', project: '專案', fee: '手續費', desc: '描述',
};

const ALIASES: Record<FieldKey, string[]> = {
  date: ['日期', 'date', '交易日期', '交易日', '消費日', '消費日期', '帳務日期', '入帳日', '入帳日期'],
  time: ['時間', 'time', '交易時間'],
  type: ['記錄類型', '類型', 'type', '收支'],
  amount: ['金額', 'amount', '價格', '新臺幣金額', '新台幣金額', '台幣金額', '臺幣金額', '消費金額', '交易金額'],
  debit: ['支出', '提款', '支出金額', '提款金額', '支出(元)', '轉出金額', 'debit', 'withdrawal'],
  credit: ['存入', '收入', '存入金額', '收入金額', '存入(元)', '轉入金額', 'credit', 'deposit'],
  currency: ['幣種', '幣別', 'currency'],
  account: ['帳戶', 'account', '付款帳戶', '轉出帳戶'],
  toAccount: ['轉入帳戶', 'to account', 'toaccount'],
  main: ['主類別', '主分類', '分類', 'category'],
  sub: ['子類別', '子分類', 'subcategory'],
  note: ['名稱', '備註', 'note', 'memo', '項目', '摘要', '說明', '交易說明', '消費明細', '交易摘要', '帳單說明', '交易內容'],
  merchant: ['商家', 'merchant', '店家', '特店名稱', '商店名稱', '交易對象'],
  tags: ['標籤', 'tags', 'tag'],
  project: ['專案', 'project'],
  fee: ['手續費', 'fee'],
  desc: ['描述', 'description'],
};

export type Mapping = Partial<Record<FieldKey, number>>;

export function autoMap(header: string[]): { mapping: Mapping; isMoze: boolean } {
  const norm = header.map((h) => h.trim().toLowerCase());
  const mapping: Mapping = {};
  (Object.keys(ALIASES) as FieldKey[]).forEach((k) => {
    const i = norm.findIndex((h) => ALIASES[k].some((a) => h === a.toLowerCase()));
    if (i >= 0) mapping[k] = i;
  });
  const isMoze = ['帳戶', '幣種', '記錄類型', '主類別', '子類別', '金額'].every((h) => header.includes(h));
  return { mapping, isMoze };
}

export interface ParsedRow {
  line: number;
  kind: 'expense' | 'income' | 'adjust' | 'transfer_out' | 'transfer_in' | 'skip';
  date: string;
  time: string;
  amount: Decimal; // 絕對值
  signed: Decimal;
  currency: string;
  account: string;
  toAccount: string;
  main: string;
  sub: string;
  note: string;
  tags: string[];
  project: string;
  fee: Decimal;
  error?: string;
  /** 疑似與既有帳目重複 */
  dup?: string;
  /** 自動分類結果（沒有分類欄位時） */
  autoCategoryId?: string;
  merchant?: string;
}

/** 年月日是否為真實存在的日期 */
function validYMD(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1) return false;
  return d <= new Date(y, m, 0).getDate();
}

/**
 * 日期正規化為 YYYY-MM-DD。支援 YYYY/MM/DD、YYYY年M月D日、MM/DD/YYYY、DD/MM/YYYY。
 * 前兩段都 ≤ 12 時無法分辨，依美式 MM/DD/YYYY；第一段 > 12 則判定為 DD/MM/YYYY。不存在的日期回傳 null。
 */
export function normDate(s: string): string | null {
  const isExplicitRoc = /^民國/.test(s.trim());
  const t = s.trim().replace(/[年月]/g, '/').replace(/日/, '').replace(/^民國/, '');
  const fmt = (y: number, m: number, d: number) => (validYMD(y, m, d) ? `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}` : null);
  const m = t.match(/^(\d{4})[/.-](\d{1,2})[/.-](\d{1,2})/);
  if (m) return fmt(+m[1], +m[2], +m[3]);
  // 民國年或西元兩位數年：
  // 1) 明確標記民國（如 民國113/10/01、民國24/10/01）或 3 位數（如 113/10/01）：+1911
  // 2) 2 位數無民國標記（如 24/10/01）：視為西元 YY/MM/DD（2024-10-01），避免 24+1911=1935 誤判
  const roc = t.match(/^(\d{2,3})[/.-](\d{1,2})[/.-](\d{1,2})(?!\d)/);
  if (roc) {
    const yr = +roc[1];
    if (isExplicitRoc || yr >= 100) {
      if (yr < 200) return fmt(yr + 1911, +roc[2], +roc[3]);
    } else {
      const ceYear = yr < 70 ? yr + 2000 : yr + 1900;
      return fmt(ceYear, +roc[2], +roc[3]);
    }
  }
  // 連續數字：20241001、1131001（民國）
  const compact = t.match(/^(\d{7,8})(?!\d)/);
  if (compact) {
    const v = compact[1];
    return v.length === 8 ? fmt(+v.slice(0, 4), +v.slice(4, 6), +v.slice(6, 8)) : fmt(+v.slice(0, 3) + 1911, +v.slice(3, 5), +v.slice(5, 7));
  }
  const m2 = t.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})/);
  if (m2) {
    const a = +m2[1], b = +m2[2], y = +m2[3];
    return a > 12 && b <= 12 ? fmt(y, b, a) : fmt(y, a, b);
  }
  return null;
}

function normType(s: string, signed: Decimal): ParsedRow['kind'] {
  const t = s.trim().toLowerCase();
  if (/轉出|transfer.?out/.test(t)) return 'transfer_out';
  if (/轉入|transfer.?in/.test(t)) return 'transfer_in';
  if (/轉帳|transfer/.test(t)) return signed.isNegative() ? 'transfer_out' : 'transfer_in';
  if (/餘額|調整|adjust|balance/.test(t)) return 'adjust';
  if (/應收|應付|receivable|payable/.test(t)) return 'skip';
  if (/收入|income|退款|refund/.test(t)) return 'income';
  if (/支出|expense|消費/.test(t)) return 'expense';
  return signed.isNegative() ? 'expense' : t ? 'expense' : 'income';
}

const num = (raw: string): Decimal | null => {
  let s = raw.trim().replace(/[\s$NT＄元]/g, '').replace(/^\((.*)\)$/, '-$1');
  if (!s) return null;
  const lastDot = s.lastIndexOf('.');
  const lastComma = s.lastIndexOf(',');

  if (lastDot !== -1 && lastComma !== -1) {
    if (lastComma > lastDot) {
      // 歐式格式：1.000,50 或 1.234.567,89 -> 點是千分位，逗號是小數點
      s = s.replace(/\./g, '').replace(',', '.');
    } else {
      // 美式/標準：1,000.50 -> 逗號是千分位
      s = s.replace(/,/g, '');
    }
  } else if (lastComma !== -1 && lastDot === -1) {
    // 只有逗號：若逗號後恰好有 1 或 2 位數且只有一個逗號（如 12,50），為歐式小數點；
    // 若為 1,000（3 位數千分位）或多個逗號（1,000,000），則為千分位
    if (/^[+-]?\d+,\d{1,2}$/.test(s)) {
      s = s.replace(',', '.');
    } else {
      s = s.replace(/,/g, '');
    }
  } else if (lastDot !== -1 && lastComma === -1) {
    // 只有點號：若有多個點號（如歐式千分位整數 1.000.000），則是千分位
    if ((s.match(/\./g) || []).length > 1) {
      s = s.replace(/\./g, '');
    }
  }

  try { const d = new Decimal(s); return d.isNaN() ? null : d; } catch { return null; }
};

export interface ParseOptions {
  /** 信用卡帳單：金額為正數代表消費（支出） */
  positiveIsExpense?: boolean;
}

export function parseRows(rows: string[][], mapping: Mapping, defaults: { currency: string; account: string }, opts: ParseOptions = {}): ParsedRow[] {
  const get = (r: string[], k: FieldKey) => (mapping[k] !== undefined ? (r[mapping[k]!] ?? '').trim() : '');
  const split = mapping.amount === undefined && (mapping.debit !== undefined || mapping.credit !== undefined);
  return rows.map((r, i) => {
    let signed: Decimal;
    if (split) {
      // 支出、存入分兩欄：存入 − 支出
      const d = num(get(r, 'debit')), c = num(get(r, 'credit'));
      signed = d === null && c === null ? new Decimal(NaN) : (c ?? new Decimal(0)).abs().minus((d ?? new Decimal(0)).abs());
    } else {
      signed = num(get(r, 'amount')) ?? new Decimal(NaN);
      if (opts.positiveIsExpense && mapping.type === undefined && !signed.isNaN()) signed = signed.negated();
    }
    const date = normDate(get(r, 'date'));
    const note = [get(r, 'note'), get(r, 'merchant') && get(r, 'merchant') !== get(r, 'note') ? `@${get(r, 'merchant')}` : '', get(r, 'desc')].filter(Boolean).join(' ');
    let fee: Decimal;
    try { fee = new Decimal(get(r, 'fee').replace(/,/g, '') || 0).abs(); } catch { fee = new Decimal(0); }
    const row: ParsedRow = {
      line: i + 2, kind: normType(get(r, 'type'), signed), date: date ?? '', time: (get(r, 'time') || '12:00').slice(0, 5),
      amount: signed.isNaN() ? new Decimal(0) : signed.abs(), signed, currency: (get(r, 'currency') || defaults.currency).toUpperCase(),
      account: get(r, 'account') || defaults.account, toAccount: get(r, 'toAccount'), main: get(r, 'main'), sub: get(r, 'sub'),
      note, tags: get(r, 'tags').split(/[|,，、#\s]+/).map((x) => x.trim()).filter(Boolean), project: get(r, 'project'), fee,
      merchant: get(r, 'merchant') || undefined,
    };
    if (!date) row.error = '日期格式無法辨識';
    else if (signed.isNaN()) row.error = '金額不是數字';
    else if (signed.isZero() && row.kind !== 'adjust') row.error = '金額為 0';
    else if (!row.account) row.error = '缺少帳戶';
    else if ((row.kind === 'transfer_out' || row.kind === 'transfer_in') && row.toAccount && row.toAccount === row.account) row.error = '轉出與轉入帳戶不能相同';
    if (row.kind === 'adjust') row.amount = signed; // 調整保留正負
    return row;
  });
}

export interface ImportPlan {
  /** 疑似重複（預設略過）的列數 */
  dups: number;
  txs: number;
  transfers: number;
  skipped: number;
  errors: ParsedRow[];
  newAccounts: string[];
  newCategories: string[];
}

/** 配對轉出／轉入；有 toAccount 欄位的單列轉帳直接成立 */
function pairTransfers(rows: ParsedRow[]) {
  const pairs: { out: ParsedRow; in?: ParsedRow }[] = [];
  const ins = rows.filter((r) => r.kind === 'transfer_in' && !r.error);
  const used = new Set<ParsedRow>();
  for (const o of rows.filter((r) => r.kind === 'transfer_out' && !r.error)) {
    if (o.toAccount) { pairs.push({ out: o }); continue; }
    const match = ins.find((i) => !used.has(i) && i.date === o.date && i.time === o.time && i.account !== o.account)
      ?? ins.find((i) => !used.has(i) && i.date === o.date && i.account !== o.account && (i.currency !== o.currency || i.amount.eq(o.amount)));
    if (match) used.add(match);
    pairs.push({ out: o, in: match });
  }
  const orphanIns = ins.filter((i) => !used.has(i) && !i.toAccount);
  return { pairs, orphanIns };
}

export async function planImport(rows: ParsedRow[]): Promise<ImportPlan> {
  const accounts = await db.accounts.toArray();
  const cats = await db.categories.toArray();
  const accNames = new Set(accounts.map((a) => a.name));
  const newAccounts = new Set<string>();
  const newCategories = new Set<string>();
  for (const r of rows) {
    if (r.error || r.kind === 'skip') continue;
    for (const n of [r.account, r.toAccount]) if (n && !accNames.has(n)) newAccounts.add(n);
    if ((r.kind === 'expense' || r.kind === 'income') && r.main) {
      const kind: CategoryKind = r.kind;
      const main = cats.find((c) => c.kind === kind && !c.parentId && c.name === r.main);
      if (!main) newCategories.add(`${kind === 'expense' ? '支出' : '收入'}：${r.main}${r.sub ? ` › ${r.sub}` : ''}`);
      else if (r.sub && !cats.some((c) => c.parentId === main.id && c.name === r.sub)) newCategories.add(`${r.main} › ${r.sub}`);
    }
  }
  const { pairs, orphanIns } = pairTransfers(rows);
  return {
    dups: rows.filter((r) => r.dup && !r.error).length,
    txs: rows.filter((r) => !r.error && ['expense', 'income', 'adjust'].includes(r.kind)).length + orphanIns.length + pairs.filter((p) => !p.in && !p.out.toAccount).length,
    transfers: pairs.filter((p) => p.in || p.out.toAccount).length,
    skipped: rows.filter((r) => r.kind === 'skip').length,
    errors: rows.filter((r) => r.error),
    newAccounts: [...newAccounts],
    newCategories: [...newCategories],
  };
}

/** 執行匯入：批次寫入後全量重算帳戶餘額。回傳寫入筆數 */
export async function runImport(rows: ParsedRow[], base: string): Promise<{ txs: number; transfers: number }> {
  const now = Date.now();
  const accounts = await db.accounts.toArray();
  const cats = await db.categories.toArray();
  const projects = await db.projects.toArray();
  const tags = await db.tags.toArray();
  const rates = new Map((await db.exchange_rates.toArray()).map((r) => [`${r.base}>${r.quote}`, r]));
  const accByName = new Map(accounts.map((a) => [a.name, a]));
  const newAccs: Account[] = [];
  const newCats: Category[] = [];
  const newTags = new Map<string, string>();

  const account = (name: string, currency: string): Account => {
    let a = accByName.get(name);
    if (!a) {
      const credit = /卡|card|credit/i.test(name);
      a = {
        id: uid(), name, icon: credit ? '💳' : '🏦', color: CATEGORY_COLORS[(accByName.size + 6) % CATEGORY_COLORS.length],
        type: credit ? 'credit' : /現金|cash|錢包/i.test(name) ? 'cash' : 'bank', currency: currencyInfo(currency).code,
        initialBalanceMinor: 0, balanceMinor: 0, includeInNetWorth: true, isLiability: credit, sort: accByName.size, archived: 0, createdAt: now, updatedAt: now,
      };
      accByName.set(name, a);
      newAccs.push(a);
    }
    return a;
  };
  const category = (kind: CategoryKind, main: string, sub: string): string => {
    if (!main) return kind === 'expense' ? 'exp-other_exp' : 'inc-other_inc';
    const all = [...cats, ...newCats];
    let m = all.find((c) => c.kind === kind && !c.parentId && c.name === main);
    if (!m) {
      m = { id: uid(), kind, parentId: '', name: main, icon: '🏷️', color: CATEGORY_COLORS[all.length % CATEGORY_COLORS.length], sort: 100 + newCats.length, archived: 0, createdAt: now, updatedAt: now };
      newCats.push(m);
    }
    if (!sub) return m.id;
    let s = all.find((c) => c.parentId === m!.id && c.name === sub);
    if (!s) {
      s = { id: uid(), kind, parentId: m.id, name: sub, icon: m.icon, color: m.color, sort: 100 + newCats.length, archived: 0, createdAt: now, updatedAt: now };
      newCats.push(s);
    }
    return s.id;
  };
  const tagIds = (names: string[]) => names.map((n) => {
    const t = tags.find((x) => x.name === n);
    if (t) return t.id;
    if (!newTags.has(n)) newTags.set(n, uid());
    return newTags.get(n)!;
  });
  const projectId = (name: string) => (name ? projects.find((p) => p.name === name)?.id : undefined);
  const amounts = (amountMinor: number, cur: string, acc: Account) => {
    const r1 = cur === acc.currency ? '1' : resolveRate(rates, cur, acc.currency);
    if (cur !== acc.currency && !r1) {
      throw new Error(`缺少匯率：找不到 ${cur} 兌換至帳戶幣別 ${acc.currency} 的匯率，請先在「設定 > 匯率」新增匯率`);
    }
    const accountAmountMinor = convertMinor(amountMinor, cur, acc.currency, r1 ?? 1);
    const r2 = acc.currency === base ? '1' : resolveRate(rates, acc.currency, base);
    if (acc.currency !== base && !r2) {
      throw new Error(`缺少匯率：找不到帳戶幣別 ${acc.currency} 兌換至本位幣 ${base} 的匯率，請先在「設定 > 匯率」新增匯率`);
    }
    return { accountAmountMinor, baseAmountMinor: convertMinor(accountAmountMinor, acc.currency, base, r2 ?? 1), fxRateDec: cur === acc.currency ? undefined : r1?.toString() };
  };

  const txs: Transaction[] = [];
  const trs: Transfer[] = [];
  const ts = (r: ParsedRow) => new Date(`${r.date}T${/^\d{1,2}:\d{2}/.test(r.time) ? r.time.padStart(5, '0') : '12:00'}:00`).getTime();
  const mkTx = (r: ParsedRow, type: TxType, categoryId: string) => {
    const acc = account(r.account, r.currency);
    const amt = toMinor(r.amount, r.currency);
    const a = amounts(amt, r.currency, acc);
    txs.push({
      id: uid(), type, accountId: acc.id, categoryId, amountMinor: amt, currency: r.currency, ...a,
      baseAmountMinor: type === 'adjust' ? a.baseAmountMinor : Math.abs(a.baseAmountMinor),
      date: r.date, ts: ts(r), note: r.note, merchant: r.merchant, tagIds: tagIds(r.tags), projectId: projectId(r.project), attachmentIds: [],
      excludeFromStats: type === 'adjust', createdAt: now, updatedAt: now,
    });
  };

  for (const r of rows) {
    if (r.error || r.kind === 'skip' || r.kind === 'transfer_in' || r.kind === 'transfer_out') continue;
    if (r.kind === 'adjust') mkTx(r, 'adjust', 'sys-adjust');
    else mkTx(r, r.kind, !r.main && r.autoCategoryId ? r.autoCategoryId : category(r.kind, r.main, r.sub));
    if (r.fee.gt(0) && (r.kind === 'expense' || r.kind === 'income')) {
      mkTx({ ...r, amount: r.fee, note: `${r.note} 手續費`.trim() }, 'expense', 'exp-tax-bankfee');
    }
  }
  const { pairs, orphanIns } = pairTransfers(rows);
  for (const p of pairs) {
    const o = p.out;
    const toName = o.toAccount || p.in?.account;
    if (!toName) { mkTx(o, 'expense', category('expense', o.main || '轉帳', '')); continue; }
    const from = account(o.account, o.currency);
    const to = account(toName, p.in?.currency ?? o.currency);
    if (from.id === to.id) throw new Error('轉出與轉入帳戶不能相同');
    const fromAmt = toMinor(o.amount, from.currency);
    const toAmt = p.in ? toMinor(p.in.amount, to.currency) : from.currency === to.currency ? fromAmt : amounts(fromAmt, from.currency, to).accountAmountMinor;
    const id = uid();
    const feeMinor = o.fee.gt(0) ? toMinor(o.fee, from.currency) : 0;
    let feeTransactionId: string | undefined;
    if (feeMinor) {
      const a = amounts(feeMinor, from.currency, from);
      feeTransactionId = uid();
      txs.push({ id: feeTransactionId, type: 'transfer_fee', accountId: from.id, categoryId: 'sys-transfer-fee', amountMinor: feeMinor, currency: from.currency, ...a, baseAmountMinor: Math.abs(a.baseAmountMinor), date: o.date, ts: ts(o), note: '轉帳手續費', tagIds: [], attachmentIds: [], transferId: id, createdAt: now, updatedAt: now });
    }
    trs.push({
      id, fromAccountId: from.id, toAccountId: to.id, fromAmountMinor: fromAmt, toAmountMinor: toAmt, feeMinor,
      feeAccountId: feeMinor ? from.id : undefined, feeTransactionId, date: o.date, ts: ts(o), note: o.note, tagIds: tagIds(o.tags),
      projectId: projectId(o.project), createdAt: now, updatedAt: now,
    });
  }
  for (const i of orphanIns) mkTx(i, 'income', category('income', i.main || '轉入', ''));

  await db.transaction('rw', [db.accounts, db.categories, db.tags, db.transactions, db.transfers], async () => {
    if (newAccs.length) await db.accounts.bulkAdd(newAccs);
    if (newCats.length) await db.categories.bulkAdd(newCats);
    if (newTags.size) await db.tags.bulkAdd([...newTags].map(([name, id], k) => ({ id, name, color: CATEGORY_COLORS[k % CATEGORY_COLORS.length], sort: tags.length + k, createdAt: now, updatedAt: now })));
    await db.transactions.bulkAdd(txs);
    await db.transfers.bulkAdd(trs);
  });
  await recomputeBalances(true);
  return { txs: txs.filter((t) => !t.transferId).length, transfers: trs.length };
}

/**
 * 匯入前的準備（會讀資料庫）：
 * - 沒有分類的支出／收入：依自動分類規則與商家記憶帶入
 * - 疑似重複：同一個帳戶（依名稱）已有「同金額、日期相差 1 天內」的帳目
 * 回傳新的陣列（不修改原本的列）。
 */
export async function enrichRows(rows: ParsedRow[]): Promise<ParsedRow[]> {
  const accounts = await db.accounts.toArray();
  const accByName = new Map(accounts.map((a) => [a.name, a]));
  const dates = rows.filter((r) => r.date).map((r) => r.date).sort();
  const existing = dates.length
    ? (await db.transactions.where('date').between(shiftDate(dates[0], -1), shiftDate(dates[dates.length - 1], 1), true, true).toArray()).filter((t) => !t.deletedAt)
    : [];
  const byAccount = new Map<string, Transaction[]>();
  for (const t of existing) byAccount.set(t.accountId, [...(byAccount.get(t.accountId) ?? []), t]);
  const used = new Set<string>();
  const out: ParsedRow[] = [];
  for (const r of rows) {
    const row = { ...r };
    if (!row.error && (row.kind === 'expense' || row.kind === 'income')) {
      if (!row.main) {
        const text = [row.merchant, row.note].filter(Boolean).join(' ');
        const sug = text ? await suggestCategory(text, row.kind) : null;
        if (sug) row.autoCategoryId = sug.categoryId;
      }
      const acc = accByName.get(row.account);
      if (acc) {
        const amt = toMinor(row.amount, row.currency);
        const hit = (byAccount.get(acc.id) ?? []).find((t) => !used.has(t.id) && t.type === row.kind && t.amountMinor === amt
          && t.currency === row.currency && Math.abs(dayDiff(t.date, row.date)) <= 1);
        if (hit) { used.add(hit.id); row.dup = `${hit.date} ${hit.note || ''}`.trim(); }
      }
    }
    out.push(row);
  }
  return out;
}

/** 背景批次以 Cilo（免費）補齊未分類列與精簡冗長銀行摘要；不改動金額、日期與重複標記 */
export async function enrichRowsWithAi(rows: ParsedRow[]): Promise<{ rows: ParsedRow[]; changed: number }> {
  const ai = await import('./ai').catch(() => null);
  if (!ai?.aiEnabledLocally?.()) return { rows, changed: 0 };
  const cats = (await db.categories.toArray()).filter((c) => !c.archived && !c.deletedAt && !c.system && c.name !== '其他');
  const next = rows.map((r) => ({ ...r }));
  let changed = 0;

  const { needsAiTitleSimplify } = await import('@/domain/titleSimplify');
  const tasks: Promise<void>[] = [];

  for (const kind of ['expense', 'income'] as const) {
    const targets = next
      .map((r, idx) => ({ r, idx }))
      .filter(({ r }) => !r.error && r.kind === kind && !r.main && (!r.autoCategoryId || r.autoCategoryId === 'exp-other_exp' || r.autoCategoryId === 'inc-other_inc') && (r.merchant || r.note).trim().length >= 2)
      .slice(0, 40);
    const kindCats = cats.filter((c) => c.kind === kind);
    if (!targets.length || !kindCats.length) continue;
    tasks.push((async () => {
      const map = await ai.aiCategorizeNotes(
        targets.map(({ r }) => [r.merchant, r.note].filter(Boolean).join(' ').trim()),
        kindCats.map((c) => c.name),
        kind,
      );
      for (const [k, catName] of map) {
        const hit = kindCats.find((c) => c.name === catName);
        const t = targets[k];
        if (hit && t && next[t.idx].autoCategoryId !== hit.id) {
          next[t.idx].autoCategoryId = hit.id;
          changed += 1;
        }
      }
    })().catch(() => undefined));
  }

  const titleTargets = next
    .map((r, idx) => ({ r, idx }))
    .filter(({ r }) => !r.error && (r.kind === 'expense' || r.kind === 'income') && r.note && needsAiTitleSimplify(r.note))
    .slice(0, 30);
  if (titleTargets.length) {
    tasks.push((async () => {
      const catById = new Map(cats.map((c) => [c.id, c.name]));
      const map = await ai.aiSimplifyTitles(
        titleTargets.map(({ r }) => ({
          note: r.note,
          category: r.autoCategoryId ? catById.get(r.autoCategoryId) : undefined,
          kind: r.kind === 'income' ? 'income' : 'expense',
        })),
      );
      for (const [k, clean] of map) {
        const t = titleTargets[k];
        if (t && clean && next[t.idx].note !== clean) {
          next[t.idx].note = clean;
          changed += 1;
        }
      }
    })().catch(() => undefined));
  }

  await Promise.all(tasks);
  return { rows: next, changed };
}

function shiftDate(d: string, n: number): string {
  const x = new Date(`${d}T00:00:00Z`);
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
}
function dayDiff(a: string, b: string): number {
  return (Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86400000;
}

/** 欄位對應「格式」：以標題列辨識同一家銀行的檔案 */
export interface ImportProfile {
  id: string;
  name: string;
  header: string;
  mapping: Mapping;
  defAccount: string;
  positiveIsExpense: boolean;
}
export const headerSignature = (header: string[]) => header.map((h) => h.trim()).join('|');
