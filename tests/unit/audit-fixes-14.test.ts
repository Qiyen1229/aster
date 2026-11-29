import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/db/schema';
import { addAccount } from '@/db/repo/accounts';
import { addTransaction, deleteTransactions, restoreTransactions } from '@/db/repo/ledger';
import { addInstallment, addLoan, settleDebt } from '@/db/repo/plan';
import { parseEntries, type ParseContext } from '@/domain/nlp';
import { isNonCompletedRefund } from '@/domain/sourceTemplates';
import { resolveDraft, scheduleDrafts } from '@/services/quickentry';
import { loadLedgerRows, resolveStmtFromCsv, stmtFromCsv } from '@/services/reconcile';
import { computeRuleConfidence, recordDecision, recordFeedback, recordRuleExposure } from '@/services/decisionLog';
import { learnImplicitMapping, saveRule } from '@/services/autocat';
import { effectiveChannelSource } from '@/services/inbox';

const nlpCtx: ParseContext = {
  today: '2026-11-29',
  accounts: [{ id: 'acc-1', name: '玉山', type: 'credit' }],
  categories: [
    { id: 'exp-food-breakfast', name: '早餐', kind: 'expense', parentId: '' },
    { id: 'exp-food-lunch', name: '午餐', kind: 'expense', parentId: '' },
    { id: 'exp-other_exp', name: '其他', kind: 'expense', parentId: '' },
    { id: 'inc-other_inc', name: '其他收入', kind: 'income', parentId: '' },
  ],
};

describe('14 項稽核修正驗證', () => {
  beforeEach(async () => {
    await db.delete();
    await db.open();
  });

  it('#1 NLP：分段幣別不外溢、小額獨立項目不漏記、未完成或取消退款不記為收入', () => {
    const multiCur = parseEntries('午餐120元，美金10', nlpCtx);
    expect(multiCur).toHaveLength(2);
    expect(multiCur[0].amount).toBe(120);
    expect(multiCur[0].currency).toBeUndefined();
    expect(multiCur[1].amount).toBe(10);
    expect(multiCur[1].currency).toBe('USD');

    const smallAmt = parseEntries('早餐5 午餐120元', nlpCtx);
    expect(smallAmt).toHaveLength(2);
    expect(smallAmt[0].amount).toBe(5);
    expect(smallAmt[1].amount).toBe(120);

    expect(isNonCompletedRefund('退款申請處理中1200')).toBe(true);
    expect(isNonCompletedRefund('退款取消990')).toBe(true);
    const pendingRefund = parseEntries('退款申請處理中1200', nlpCtx);
    expect(pendingRefund[0].kind).toBe('expense');
    const cancelledRefund = parseEntries('退款取消990', nlpCtx);
    expect(cancelledRefund[0].kind).toBe('expense');
  });

  it('#2 未來分期排程應直接建立 Installment 而非單次週期帳目', async () => {
    const acc = await addAccount({ name: '台新', type: 'credit', currency: 'TWD', initialBalanceMinor: 0, icon: '💳', color: '#000', includeInNetWorth: true, isLiability: true });
    const [draft] = parseEntries('明天手機12000元分12期', {
      ...nlpCtx,
      accounts: [{ id: acc.id, name: '台新', type: 'credit' }],
    });
    expect(draft.installmentPeriods).toBe(12);
    const resolved = await resolveDraft(draft, acc.id);
    const ids = await scheduleDrafts([resolved]);
    expect(ids).toHaveLength(1);
    const inst = await db.installments.get(ids[0]);
    expect(inst?.periods).toBe(12);
    expect(inst?.schedule).toHaveLength(12);
    expect(await db.recurring_rules.count()).toBe(0);
  });

  it('#3 & #10 CSV 對帳支援列幣別換匯、缺匯率阻擋，且同原帳目多筆調整會累加', async () => {
    expect(() => stmtFromCsv([
      { date: '2026-11-01', amount: { abs: () => 10 } as never, currency: 'USD', kind: 'expense', note: 'Steam', merchant: 'Steam' } as never,
    ], 'TWD')).toThrow(/缺少 USD→TWD 匯率/);

    await db.exchange_rates.put({ base: 'USD', quote: 'TWD', rateDec: '30', source: 'manual', updatedAt: Date.now() });
    const res = await resolveStmtFromCsv([
      { date: '2026-11-01', amount: { abs: () => 10 } as never, currency: 'USD', kind: 'expense', note: 'Steam', merchant: 'Steam' } as never,
    ], 'TWD');
    expect(res.missingFx).toEqual([]);
    expect(res.rows[0].amountMinor).toBe(30000);
    expect(res.rows[0].foreignCurrency).toBe('USD');
    expect(res.rows[0].foreignMinor).toBe(1000);

    const acc = await addAccount({ name: '玉山', type: 'credit', currency: 'TWD', initialBalanceMinor: 0, icon: '💳', color: '#000', includeInNetWorth: true, isLiability: true });
    const orig = await addTransaction({
      type: 'expense', accountId: acc.id, categoryId: 'exp-other_exp',
      amountMinor: 10000, currency: 'TWD', date: '2026-11-10', ts: Date.now(), note: '海外網購',
    });
    await addTransaction({
      type: 'expense', accountId: acc.id, categoryId: 'exp-other_exp',
      amountMinor: 500, currency: 'TWD', date: '2026-11-10', ts: Date.now(),
      note: `海外網購 匯差／手續費調整（對帳）·${orig.id.slice(-10)}`, reconcileTargetId: orig.id,
    });
    await addTransaction({
      type: 'expense', accountId: acc.id, categoryId: 'exp-other_exp',
      amountMinor: 500, currency: 'TWD', date: '2026-11-11', ts: Date.now(),
      note: `海外網購 匯差／手續費調整（對帳）·${orig.id.slice(-10)}`, reconcileTargetId: orig.id,
    });
    const rows = await loadLedgerRows(acc.id, [{ id: 's1', date: '2026-11-10', amountMinor: 11000, kind: 'expense', text: '海外網購' }]);
    expect(rows).toHaveLength(1);
    expect(rows[0].accountMinor).toBe(11000);
  });

  it('#4 & #5 & #9 跨幣別結算檢查、刪除還款後還原重新結清、固定分期 ID 冪等', async () => {
    const twdAcc = await addAccount({ name: '現金', type: 'cash', currency: 'TWD', initialBalanceMinor: 0, icon: '💵', color: '#000', includeInNetWorth: true, isLiability: false });
    const loan = await addLoan({
      direction: 'they_owe_me', personName: '小明', amountMinor: 10000, currency: 'USD', date: '2026-11-01', ts: Date.now(), note: '代墊',
    });
    await expect(settleDebt(loan.debtId, twdAcc.id, { currency: 'TWD' })).rejects.toThrow(/幣別/);

    await db.exchange_rates.put({ base: 'USD', quote: 'TWD', rateDec: '30', source: 'manual', updatedAt: Date.now() });
    await settleDebt(loan.debtId, twdAcc.id, { currency: 'USD', requireUnsettled: true });
    let debt = await db.debts.get(loan.debtId);
    expect(debt?.settled).toBe(1);
    const settleTxId = debt!.settleTransferId!;

    await deleteTransactions([settleTxId]);
    debt = await db.debts.get(loan.debtId);
    expect(debt?.settled).toBe(0);

    await restoreTransactions([settleTxId]);
    debt = await db.debts.get(loan.debtId);
    expect(debt?.settled).toBe(1);
    expect(debt?.settleTransferId).toBe(settleTxId);

    // #9 固定分期 ID 冪等
    const id1 = await addInstallment({
      id: 'inbox-999-0', name: '筆電', accountId: twdAcc.id, categoryId: 'exp-other_exp',
      principalMinor: 1200000, currency: 'TWD', periods: 3, aprDec: '0', feeMinor: 0, feeMode: 'first', firstDate: '2026-11-01',
    });
    const id2 = await addInstallment({
      id: 'inbox-999-0', name: '筆電', accountId: twdAcc.id, categoryId: 'exp-other_exp',
      principalMinor: 1200000, currency: 'TWD', periods: 3, aprDec: '0', feeMinor: 0, feeMode: 'first', firstDate: '2026-11-01',
    });
    expect(id1).toBe('inbox-999-0');
    expect(id2).toBe('inbox-999-0');
    expect(await db.installments.count()).toBe(1);
  });

  it('#6 & #7 & #14 shadow 不會自我轉正、序列回饋、曝光統計、近期視窗暫停、作用域保護與帳戶歸因隔離', async () => {
    const catRule = await saveRule({
      keyword: '星巴克', match: 'contains', kind: 'expense', categoryId: 'exp-food-lunch',
      tagIds: [], enabled: true, priority: 50, status: 'active',
    });
    const scopedRule = await saveRule({
      keyword: '星巴克', match: 'contains', kind: 'expense', categoryId: 'exp-food-breakfast',
      card: '玉山 Pi', tagIds: [], enabled: true, priority: 80, status: 'active',
    });

    // 隱式學習（未帶 card）不可覆寫帶 card 作用域的 active 規則
    await learnImplicitMapping({ rawKeyword: '星巴克', note: '咖啡', categoryId: 'exp-other_exp', kind: 'expense' });
    const scopedAfter = await db.rules.get(scopedRule.id);
    expect(scopedAfter?.categoryId).toBe('exp-food-breakfast');

    // 曝光與自動入帳累加
    await recordRuleExposure(catRule.id, { shown: true });
    await recordRuleExposure(catRule.id, { autoBooked: true });
    const afterExp = await db.rules.get(catRule.id);
    expect(afterExp?.stats?.shown).toBe(1);
    expect(afterExp?.stats?.autoBooked).toBe(1);

    // 帳戶編輯不可錯罰純分類規則
    const dec = await recordDecision({
      source: 'notify', outcome: 'review', rawText: '星巴克 120', matchedRuleId: catRule.id,
    });
    await recordFeedback({ decisionId: dec.id, signalType: 'edit_field', field: 'account', beforeValue: 'a1', afterValue: 'a2' });
    expect((await db.rules.get(catRule.id))?.stats?.editedAccount ?? 0).toBe(0);

    // 舊好評不可掩護近期錯誤（超過 30 天前 10 次好評 + 近期 3 次修正 → 仍應暫停）
    const now = Date.now();
    const oldTs = now - 60 * 86_400_000;
    for (let i = 0; i < 10; i++) {
      await recordFeedback({ ruleId: catRule.id, signalType: 'confirm_clean', ts: oldTs + i });
    }
    expect((await db.rules.get(catRule.id))?.status).toBe('active');
    for (let i = 0; i < 3; i++) {
      await recordFeedback({ ruleId: catRule.id, signalType: 'edit_field', field: 'category', ts: now - (3 - i) * 1000 });
    }
    const paused = await db.rules.get(catRule.id);
    expect(paused?.status).toBe('paused');
    expect(computeRuleConfidence(paused!).level).toBeDefined();

    // shadow 規則靠外部對帳確認仍可轉正
    const shadow = await saveRule({
      keyword: '路易莎', match: 'contains', kind: 'expense', categoryId: 'exp-food-lunch',
      tagIds: [], enabled: true, priority: 50, status: 'shadow',
    });
    await recordFeedback({ ruleId: shadow.id, signalType: 'external_reconcile' });
    await recordFeedback({ ruleId: shadow.id, signalType: 'external_einvoice' });
    expect((await db.rules.get(shadow.id))?.status).toBe('active');
  });

  it('#11 Apple Pay Wallet 觸發形狀應歸類為 applepay 健康通道', () => {
    expect(effectiveChannelSource({ source: 'notify', amount: '120', merchant: '7-ELEVEN', text: '' })).toBe('applepay');
    expect(effectiveChannelSource({ source: 'notify', amount: '', merchant: '', text: '刷卡消費 120 元' })).toBe('notify');
    expect(effectiveChannelSource({ source: 'applepay', amount: '120', merchant: '7-ELEVEN', text: '' })).toBe('applepay');
  });
});
