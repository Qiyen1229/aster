import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/db/schema';
import { buildDefaultCategories } from '@/db/seed/categories';
import { addAccount } from '@/db/repo/accounts';
import { DEFAULT_SETTINGS } from '@/db/repo/settings';
import { useSettings } from '@/stores/settings';
import { evaluateContextRules, type ContextRule } from '@/domain/contextRules';
import { buildMemory, recallCategory } from '@/domain/rules';
import { parseSourceTemplate } from '@/domain/sourceTemplates';
import { invalidateAutocat, saveRule, suggestCategory } from '@/services/autocat';
import {
  cardAccount,
  draftsFromItem,
  isTrustedLineNotice,
  judgeNotice,
  matchesBlacklist,
  stripNoticeFooter,
  type InboxRaw,
} from '@/services/inbox';
import { parseContext } from '@/services/quickentry';

function makeRaw(patch: Partial<InboxRaw>): InboxRaw {
  return {
    id: 1,
    source: 'notify',
    text: '',
    amount: '',
    merchant: '',
    card: '',
    occurred: '2026-12-01',
    created_at: '2026-12-01T10:00:00Z',
    ...patch,
  };
}

describe('Audit 28 Fixes (A1-A11, B1-B7, C1-C10)', () => {
  beforeEach(async () => {
    await db.delete();
    await db.open();
    await db.categories.bulkAdd(buildDefaultCategories());
    invalidateAutocat();
    useSettings.setState(structuredClone(DEFAULT_SETTINGS));
  });

  it('A1: pending or cancelled refund produces NO bookable income draft', async () => {
    const acc = await addAccount({
      name: '中國信託',
      type: 'bank',
      currency: 'TWD',
      icon: '',
      color: '',
      initialBalanceMinor: 0,
      includeInNetWorth: true,
      isLiability: false,
    });
    const ctx = await parseContext();
    const pending = await draftsFromItem(
      makeRaw({ text: '【中國信託】退款處理中：星巴克 NT$ 150 預計於 5 個工作天退款' }),
      ctx,
      acc.id,
    );
    const cancelled = await draftsFromItem(
      makeRaw({ text: '【中國信託】退款已取消：星巴克 NT$ 150' }),
      ctx,
      acc.id,
    );
    expect(pending).toEqual([]);
    expect(cancelled).toEqual([]);
  });

  it('A2: conditional promo push on non-LINE notify is flagged for review', () => {
    const v = judgeNotice(
      makeRaw({ source: 'notify', card: '國泰世華', text: '單筆消費1000元享現金回饋5%' }),
      true,
    );
    expect(v.trust).toBe('review');
  });

  it('A3: account-only rule does not steal suggestCategory from keyword category rule', async () => {
    const acc = await addAccount({
      name: '國泰Cube',
      type: 'credit',
      currency: 'TWD',
      icon: '',
      color: '',
      initialBalanceMinor: 0,
      includeInNetWorth: true,
      isLiability: true,
    });
    await saveRule({
      keyword: '',
      card: '國泰Cube',
      accountId: acc.id,
      categoryId: '',
      match: 'contains',
      kind: 'expense',
      priority: 10,
      enabled: true,
      status: 'active',
    });
    await saveRule({
      keyword: '牛肉麵',
      categoryId: 'exp-food-drink',
      match: 'contains',
      kind: 'expense',
      priority: 50,
      enabled: true,
      status: 'active',
    });
    const res = await suggestCategory('永康牛肉麵', 'expense', 180, '永康牛肉麵', {
      card: '國泰Cube',
      source: 'notify',
    });
    expect(res?.categoryId).toBe('exp-food-drink');
  });

  it('A4/A5: stripNoticeFooter removes marketing/disclaimer tail before keyword/exclude matching', () => {
    const cleaned = stripNoticeFooter(
      'LINE Pay 付款 NT$ 178 付款完成。商店名稱：牛肉麵：回饋：中信LINE Pay卡一般消費回饋；退款須知：請洽客服',
    );
    expect(cleaned).toContain('牛肉麵');
    expect(cleaned).not.toContain('退款須知');
    expect(cleaned).not.toContain('一般消費回饋');
  });

  it('A6: merchant memory prefix match respects ASCII word boundaries (uber !-> ubereats) while preserving CJK prefix', () => {
    const idx = buildMemory([
      { text: 'Uber', categoryId: 'exp-transport', kind: 'expense', ts: 1000 },
      { text: '星巴克', categoryId: 'exp-food-drink', kind: 'expense', ts: 1000 },
    ]);
    expect(recallCategory(idx, 'UberEats', 'expense')).toBeUndefined();
    expect(recallCategory(idx, 'Uber Trip', 'expense')).toBe('exp-transport');
    expect(recallCategory(idx, '星巴克 拿鐵', 'expense')).toBe('exp-food-drink');
  });

  it('A9 & A11: explicit priority beats score, and cardMatches rejects reverse/partial digit match', () => {
    const rLowScoreHighPrio: ContextRule = {
      id: 'r1',
      rawKeyword: '星巴克',
      priority: 1,
      status: 'active',
      categoryId: 'exp-food-drink',
    };
    const rHighScoreLowPrio: ContextRule = {
      id: 'r2',
      source: 'ctbc',
      card: '中信LINE Pay卡',
      rawKeyword: '星巴克',
      priority: 50,
      status: 'active',
      categoryId: 'exp-shopping',
    };
    const res = evaluateContextRules(
      { source: 'ctbc', card: '中信LINE Pay卡 (8899)', rawText: '星巴克 150元', kind: 'expense' },
      [rHighScoreLowPrio, rLowScoreHighPrio],
    );
    expect(res.primary?.rule.id).toBe('r1');

    // A11: rule card '中信LINE Pay卡 (8899)' must NOT match generic inputCard '中信'
    const specificCardRule: ContextRule = {
      id: 'r3',
      card: '中信LINE Pay卡 (8899)',
      status: 'active',
      categoryId: 'exp-shopping',
    };
    const noRev = evaluateContextRules({ card: '中信', rawText: '消費 100元' }, [specificCardRule]);
    expect(noRev.primary).toBeUndefined();

    // A11: numeric last-4 '1234' must match on non-digit boundaries only
    const last4Rule: ContextRule = { id: 'r4', card: '1234', status: 'active', categoryId: 'exp-shopping' };
    expect(evaluateContextRules({ card: '玉山卡 (1234)', rawText: '消費' }, [last4Rule]).primary?.rule.id).toBe('r4');
    expect(evaluateContextRules({ card: '編號 912345', rawText: '消費' }, [last4Rule]).primary).toBeUndefined();
  });

  it('A10: expanded LINE official senders & concise official format are trusted', () => {
    expect(isTrustedLineNotice('街口支付：付款成功 85元')).toBe(true);
    expect(isTrustedLineNotice('國泰世華銀行：刷卡消費 NT$ 320')).toBe(true);
    expect(isTrustedLineNotice('中國信託商業銀行：簽帳金融卡消費 $178元')).toBe(true);
  });

  it('B1: explicit net-paid amount overrides template gross amount', async () => {
    const acc = await addAccount({
      name: '中信卡',
      type: 'credit',
      currency: 'TWD',
      icon: '',
      color: '',
      initialBalanceMinor: 0,
      includeInNetWorth: true,
      isLiability: true,
    });
    const ctx = await parseContext();
    const drafts = await draftsFromItem(
      makeRaw({ text: '【中國信託】消費金額 NT$100，點數折抵 20 點，實付 NT$80' }),
      ctx,
      acc.id,
    );
    expect(drafts).toHaveLength(1);
    expect(drafts[0].amount).toBe(80);
  });

  it('B4: extractDates ignores 入帳日期 and card expiry, handles Dec/Jan year rollover', () => {
    const parsedPost = parseSourceTemplate('【國泰世華】入帳日期：11/30，交易日期：11/28 消費 NT$ 200', {
      referenceYear: 2026,
      referenceMonth: 12,
    });
    expect(parsedPost.txDate).toBe('2026-11-28');

    const parsedExpiry = parseSourceTemplate('【玉山銀行】卡號末四碼 1234 效期 12/28 消費 NT$ 500', {
      referenceYear: 2026,
      referenceMonth: 12,
    });
    expect(parsedExpiry.txDate).toBeUndefined();

    const parsedRollover = parseSourceTemplate('【台新銀行】於 12/31 消費 NT$ 300', {
      referenceYear: 2027,
      referenceMonth: 1,
    });
    expect(parsedRollover.txDate).toBe('2026-12-31');
  });

  it('B6: payment relay card does not auto-map to literal wallet account', async () => {
    await addAccount({
      name: 'LINE Pay',
      type: 'cash',
      currency: 'TWD',
      icon: '',
      color: '',
      initialBalanceMinor: 0,
      includeInNetWorth: true,
      isLiability: false,
    });
    const ctx = await parseContext();
    expect(cardAccount('LINE錢包', ctx, {})).toBeUndefined();
    expect(cardAccount('Apple Pay', ctx, {})).toBeUndefined();
  });

  it('C1 & C8: matchesBlacklist ignores generic prefixes; new bank templates parse', () => {
    expect(matchesBlacklist(makeRaw({ text: '您於11/28消費100元' }), ['您於1', '您於11', '+886', '【'])).toBe(false);

    const sinopac = parseSourceTemplate('永豐銀行 DAWHO 刷卡消費 NT$ 450');
    expect(sinopac.templateId).toBe('sinopac');
    expect(sinopac.matched).toBe(true);
    expect(sinopac.txAmount).toBe(450);

    const jkopay = parseSourceTemplate('街口支付 付款完成 NT$ 120');
    expect(jkopay.templateId).toBe('jkopay');
    expect(jkopay.matched).toBe(true);
    expect(jkopay.txAmount).toBe(120);
  });
});
