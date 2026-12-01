import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/db/schema';
import { matchCategory } from '@/domain/nlp-entities';
import { evaluateContextRules } from '@/domain/contextRules';
import { parseSourceTemplate } from '@/domain/sourceTemplates';
import { findDuplicate } from '@/domain/dedupe';
import { invalidateAutocat, saveRule, suggestAccount } from '@/services/autocat';
import { resolveDraft } from '@/services/quickentry';

const CATS = [
  { id: 'exp-food', name: '飲食', kind: 'expense' as const, parentId: '' },
  { id: 'exp-food-breakfast', name: '早餐', kind: 'expense' as const, parentId: 'exp-food' },
  { id: 'exp-food-lunch', name: '午餐', kind: 'expense' as const, parentId: 'exp-food' },
  { id: 'exp-food-dinner', name: '晚餐', kind: 'expense' as const, parentId: 'exp-food' },
];

describe('餐別時段判斷與帳戶規則優先權', () => {
  beforeEach(async () => {
    await Promise.all([db.accounts.clear(), db.categories.clear(), db.rules.clear(), db.transactions.clear(), db.merchant_aliases.clear()]);
    invalidateAutocat();
    const now = Date.now();
    await db.accounts.bulkPut([
      { id: 'cash', name: '現金', icon: '💵', color: '#34C759', type: 'cash', currency: 'TWD', initialBalanceMinor: 0, balanceMinor: 0, includeInNetWorth: true, isLiability: false, sort: 1, archived: 0, createdAt: now, updatedAt: now },
      { id: 'ctbc', name: '中國信託', icon: '🏦', color: '#007AFF', type: 'bank', currency: 'TWD', initialBalanceMinor: 0, balanceMinor: 0, includeInNetWorth: true, isLiability: false, sort: 2, archived: 0, createdAt: now, updatedAt: now },
    ]);
    await db.categories.bulkPut(CATS.map((c, i) => ({ ...c, icon: '🍽️', color: '#FF9F0A', sort: i + 1, archived: 0, createdAt: now, updatedAt: now })));
  });

  it('一般餐飲名稱依時段判斷早餐／午餐／晚餐，明確寫出餐別時不覆蓋', () => {
    expect(matchCategory('麥當勞', CATS, 'expense', 8)?.category.name).toBe('早餐');
    expect(matchCategory('麥當勞', CATS, 'expense', 12)?.category.name).toBe('午餐');
    expect(matchCategory('麥當勞', CATS, 'expense', 19)?.category.name).toBe('晚餐');
    expect(matchCategory('火鍋', CATS, 'expense', 12)?.category.name).toBe('午餐');
    expect(matchCategory('吃飯', CATS, 'expense', 20)?.category.name).toBe('晚餐');
    expect(matchCategory('昨天晚餐', CATS, 'expense', 8)?.category.name).toBe('晚餐');
  });

  it('規則指定帳戶（如中信）優先於文字推測帳戶，且卡片欄位也能命中關鍵字規則', async () => {
    await saveRule({
      keyword: '中信',
      match: 'contains',
      kind: 'expense',
      categoryId: '',
      accountId: 'ctbc',
      priority: 10,
      enabled: true,
      status: 'active',
    });

    const acc = await suggestAccount('全聯消費 320 元', 'expense', 320, '全聯', { card: '中信LINE Pay卡' });
    expect(acc?.source).toBe('rule');
    expect(acc?.accountId).toBe('ctbc');

    const resolved = await resolveDraft(
      { date: '2026-11-30', dateGiven: true, note: '中信 咖啡', raw: '中信 咖啡 120', kind: 'expense', amount: 120, accountId: 'cash' },
      'cash',
    );
    expect(resolved.accountId).toBe('ctbc');
    expect(resolved.accountSource).toBe('rule');
  });

  it('contextRules 忽略空白與標點差異比對關鍵字', () => {
    const res = evaluateContextRules(
      { rawText: '中信 LINE Pay 消費 120' },
      [{ id: 'r1', status: 'active', rawKeyword: '中信LINE', accountId: 'ctbc' }],
    );
    expect(res.primary?.rule.id).toBe('r1');
  });

  it('中信簽帳金融卡推播可辨識為中國信託，且同日同額跨通道於 5 分鐘內判為 strong 重複', () => {
    const parsed = parseSourceTemplate('【刷卡通知】您於 2026/12/01 18:03 簽帳金融卡消費 $178 元');
    expect(parsed.matched).toBe(true);
    expect(parsed.templateId).toBe('ctbc');
    expect(parsed.card).toBe('中國信託');
    expect(parsed.txAmount).toBe(178);

    const t0 = new Date('2026-12-01T18:03:00+08:00').getTime();
    const hit = findDuplicate(
      {
        date: '2026-12-01',
        amountMinor: 17800,
        currency: 'TWD',
        accountId: 'ctbc',
        text: '2026/12/01 18:03簽帳金融卡',
        source: 'notify',
        eventAt: t0 + 30_000,
      },
      [
        {
          id: 'tx-linepay',
          date: '2026-12-01',
          amountMinor: 17800,
          currency: 'TWD',
          accountId: 'ctbc',
          text: '遠東百貨板橋分公司 牛肉麵',
          source: 'linepay',
          eventAt: t0,
        },
      ],
    );
    expect(hit?.level).toBe('strong');
  });
});
