import { describe, expect, it } from 'vitest';
import { evaluateContextRules, type ContextRule } from '@/domain/contextRules';
import { findDuplicateRule } from '@/services/autocat';
import type { CategoryRule } from '@/db/types';

describe('規則改進：excludeKeyword 正規化一致性與重複規則檢查', () => {
  it('evaluateContextRules 排除關鍵字忽略空白與標點（LINE Pay 可排除 LINEPay）', () => {
    const rule: ContextRule = {
      id: 'r1',
      status: 'active',
      rawKeyword: '星巴克',
      excludeKeyword: 'LINE Pay',
      kind: 'expense',
      categoryId: 'exp-food',
    };
    const res = evaluateContextRules(
      { rawText: '星巴克 LINEPay 刷卡', kind: 'expense' },
      [rule],
    );
    expect(res.primary).toBeUndefined();

    const resKeep = evaluateContextRules(
      { rawText: '星巴克 現金消費', kind: 'expense' },
      [rule],
    );
    expect(resKeep.primary?.rule.id).toBe('r1');
  });

  it('findDuplicateRule 偵測相同條件規則，並略過自身、已刪除或已停用規則', () => {
    const base: CategoryRule = {
      id: 'r-existing',
      keyword: '全聯福利中心',
      match: 'contains',
      kind: 'expense',
      categoryId: 'exp-food',
      priority: 100,
      enabled: true,
      hits: 0,
      status: 'active',
      source: 'notify',
      card: '中信LINE Pay',
      createdAt: 1,
      updatedAt: 1,
    };
    const retired: CategoryRule = { ...base, id: 'r-retired', status: 'retired' };
    const deleted: CategoryRule = { ...base, id: 'r-deleted', deletedAt: 100 };

    expect(findDuplicateRule([retired, deleted], { ...base, id: undefined })).toBeUndefined();
    expect(findDuplicateRule([base], { ...base, id: 'r-existing' })).toBeUndefined();
    expect(findDuplicateRule([base], { ...base, id: undefined, card: '中信 line pay' })?.id).toBe('r-existing');
    expect(findDuplicateRule([base], { ...base, id: undefined, card: '國泰CUBE' })).toBeUndefined();
    expect(findDuplicateRule([base], { ...base, id: undefined, source: 'email' })).toBeUndefined();
  });
});
