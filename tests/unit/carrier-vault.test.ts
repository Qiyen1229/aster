import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/db/schema';
import { addTransaction } from '@/db/repo/ledger';
import { invoicePeriod } from '@/domain/invoice-prize';
import { existingInvoiceNos, listCarrierInvoices, pruneExpiredCarrierInvoices, saveCarrierInvoices, type Invoice } from '@/services/einvoice';
import { checkPeriod, claimPrize } from '@/services/invoicePrize';

function makeInv(overrides: Partial<Invoice> = {}): Invoice {
  return {
    number: 'AB12345678',
    date: '2026-11-15',
    amount: 250,
    sellerId: '12345678',
    sellerName: '全聯福利中心',
    status: '開立',
    items: [
      { name: '鮮奶', qty: 2, price: 95 },
      { name: '吐司', qty: 1, price: 60 },
    ],
    ...overrides,
  };
}

describe('載具發票倉儲、對帳與合併對獎', () => {
  beforeEach(async () => {
    await Promise.all(db.tables.map((t) => t.clear()));
    await db.accounts.put({
      id: 'acc-cash',
      name: '現金',
      type: 'cash',
      currency: 'TWD',
      initialBalanceMinor: 100000,
      balanceMinor: 100000,
      includeInNetWorth: true,
      isLiability: false,
      icon: '💵',
      color: '#30D158',
      sort: 1,
      archived: 0,
      createdAt: 1,
      updatedAt: 1,
    });
    await db.categories.put({
      id: 'inc-lottery',
      name: '中獎',
      kind: 'income',
      parentId: '',
      icon: '🎉',
      color: '#FFD60A',
      sort: 1,
      archived: 0,
      createdAt: 1,
      updatedAt: 1,
    });
  });

  it('invoicePeriod 正確歸類單數／雙數月份至雙月期別', () => {
    expect(invoicePeriod('2026-01-15')).toBe('2026-01');
    expect(invoicePeriod('2026-12-05')).toBe('2026-11');
  });

  it('saveCarrierInvoices 永久保存逐項明細、自動對帳（不改原備註）、重複匯入不重複建卡並自動清理過期', async () => {
    await addTransaction({
      id: 'tx-manual',
      type: 'expense',
      accountId: 'acc-cash',
      categoryId: 'exp-food',
      amountMinor: 25000,
      currency: 'TWD',
      date: '2026-11-15',
      ts: 1000,
      note: '自己手寫的備註',
      merchant: '全聯福利中心',
      tagIds: [],
    });

    const first = await saveCarrierInvoices([
      makeInv(),
      makeInv({ number: 'CD87654321', amount: 120, sellerName: '星巴克', items: [{ name: '拿鐵', qty: 1, price: 120 }] }),
    ]);
    expect(first.saved).toBe(2);
    expect(first.matched).toBe(1);
    expect(first.unbooked).toBe(1);

    const txAfter = await db.transactions.get('tx-manual');
    expect(txAfter?.invoiceNo).toBe('AB12345678');
    expect(txAfter?.note).toBe('自己手寫的備註');

    const rows = await listCarrierInvoices();
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.number === 'AB12345678')?.items).toHaveLength(2);

    // 重複匯入不產生重複，並更新為 updated
    const second = await saveCarrierInvoices([makeInv()]);
    expect(second.saved).toBe(0);
    expect(second.updated).toBe(1);
    expect(await db.carrier_invoices.count()).toBe(2);

    // 超過領獎截止日後自動清理
    const pruned = await pruneExpiredCarrierInvoices('2027-06-01');
    expect(pruned).toBe(2);
    expect(await db.carrier_invoices.count()).toBe(0);
  });

  it('checkPeriod 與 claimPrize 自動納入未記帳的載具發票並去重，作廢發票排除對獎', async () => {
    await saveCarrierInvoices([
      makeInv({ number: 'EF11223344', amount: 180, sellerName: '超商' }),
      makeInv({ number: 'GH99887766', amount: 100, status: '作廢' }),
    ]);

    const draw = {
      period: '2026-11',
      label: '115年11-12月',
      special: '00000000',
      grand: '11111111',
      firsts: ['99223344'], // 末 6 碼 223344 中三獎 10,000 元
      extraSixth: [],
    };

    const res = await checkPeriod(draw);
    expect(res.checked).toBe(1);
    expect(res.winners).toHaveLength(1);
    expect(res.winners[0].number).toBe('EF11223344');
    expect(res.winners[0].tx).toBeUndefined();
    expect(res.winners[0].carrierInvoice?.number).toBe('EF11223344');

    const prizeTx = await claimPrize(res.winners[0]);
    expect(prizeTx.type).toBe('income');
    // 三獎 10,000 元（未設自動匯款）：扣 20% 所得稅（2,000）與 0.4% 印花稅（40）＝實領 7,960 元
    expect(prizeTx.amountMinor).toBe(796000);
    expect(prizeTx.invoiceNo).toBe('EF11223344');
  });

  it('existingInvoiceNos 可偵測直接記帳於 transactions（QR 掃描路徑）的發票號碼並忽略已刪除帳目', async () => {
    await addTransaction({
      id: 'tx-qr-1',
      type: 'expense',
      accountId: 'acc-cash',
      categoryId: 'exp-food',
      amountMinor: 15000,
      currency: 'TWD',
      date: '2026-12-01',
      ts: 2000,
      note: 'QR 掃描',
      invoiceNo: 'QR11223344',
      tagIds: [],
    });
    await addTransaction({
      id: 'tx-qr-del',
      type: 'expense',
      accountId: 'acc-cash',
      categoryId: 'exp-food',
      amountMinor: 9000,
      currency: 'TWD',
      date: '2026-12-01',
      ts: 2001,
      note: '已刪除',
      invoiceNo: 'QR99887766',
      tagIds: [],
    });
    await db.transactions.update('tx-qr-del', { deletedAt: 3000 });

    const found = await existingInvoiceNos(['qr-11223344', 'QR99887766', 'QR00000000']);
    expect(found.has('QR11223344')).toBe(true);
    expect(found.has('QR99887766')).toBe(false);
    expect(found.has('QR00000000')).toBe(false);
  });

  it('listCarrierInvoices 為純唯讀查詢：於記憶體過濾過期列而不主動刪除 IndexedDB 資料', async () => {
    await db.carrier_invoices.put({
      number: 'OLD11112222',
      date: '2025-01-01',
      amount: 100,
      sellerId: '12345678',
      sellerName: '舊店家',
      status: '開立',
      items: [],
      period: '2025-01',
      claimTo: '2025-07-05',
      importedAt: 1,
      updatedAt: 1,
    });

    const rows = await listCarrierInvoices();
    expect(rows).toHaveLength(0);
    expect(await db.carrier_invoices.count()).toBe(1);

    const pruned = await pruneExpiredCarrierInvoices('2026-12-01');
    expect(pruned).toBe(1);
    expect(await db.carrier_invoices.count()).toBe(0);
  });
});
