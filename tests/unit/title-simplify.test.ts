import { describe, expect, it } from 'vitest';
import { needsAiTitleSimplify, simplifyAutoTitle } from '@/domain/titleSimplify';

describe('simplifyAutoTitle 自動入帳標題精簡', () => {
  it('台灣中油冗長條碼支付與場站名精簡為「中油」', () => {
    expect(simplifyAutoTitle('台灣中油條碼支付台北處人工島', { kind: 'expense', categoryName: '加油' })).toEqual({
      title: '中油',
      simplified: true,
    });
    expect(simplifyAutoTitle('統一超商台北信義門市', { kind: 'expense' })).toEqual({
      title: '7-ELEVEN',
      simplified: true,
    });
  });

  it('銀行存款殘句依分類轉為白話入帳標題', () => {
    expect(simplifyAutoTitle('您於 有一筆 的 存款 通知', { kind: 'income', categoryName: '薪資' })).toEqual({
      title: '薪資入帳',
      simplified: true,
    });
    expect(simplifyAutoTitle('您於 有一筆 的 存款 通知', { kind: 'income', categoryName: '利息' })).toEqual({
      title: '存款利息',
      simplified: true,
    });
  });

  it('一般手寫備註維持原貌且不觸發 AI 改寫', () => {
    expect(simplifyAutoTitle('牛肉麵')).toEqual({ title: '牛肉麵', simplified: false });
    expect(needsAiTitleSimplify('牛肉麵')).toBe(false);
    expect(needsAiTitleSimplify('中油')).toBe(false);
    expect(needsAiTitleSimplify('遠東百貨板橋中山分公司')).toBe(true);
  });
});
