import { describe, expect, it } from 'vitest';
import { cleanDisplayNote } from '@/domain/displayNote';

describe('cleanDisplayNote 顯示層標題清洗', () => {
  it('一般手寫備註維持原貌', () => {
    expect(cleanDisplayNote('午餐・便當')).toEqual({ title: '午餐・便當' });
    expect(cleanDisplayNote('星巴克那堤')).toEqual({ title: '星巴克那堤' });
  });

  it('拆解外層括號與回饋／卡別副標', () => {
    expect(cleanDisplayNote('（巧之味手工水餃：回饋：中信LINE Pay卡一般）')).toEqual({
      title: '巧之味手工水餃',
      meta: '中信LINE Pay卡一般',
    });
  });

  it('剝除銀行罐頭警語與通知前綴', () => {
    expect(cleanDisplayNote('🔔 消費通知：台灣中油 請款後計入持卡人信用卡帳單，本行網路銀行之交易明細為準')).toEqual({
      title: '台灣中油',
    });
    expect(cleanDisplayNote('【刷卡通知】全聯福利中心 ｜ 國泰CUBE卡')).toEqual({
      title: '全聯福利中心',
      meta: '國泰CUBE卡',
    });
    expect(cleanDisplayNote('中國信託 🔔LINE Pay簽帳金融卡消費通知')).toEqual({
      title: '中國信託 LINE Pay簽帳金融卡',
    });
  });

  it('空白或僅剩罐頭字時優雅退回 fallback', () => {
    expect(cleanDisplayNote('', '餐飲')).toEqual({ title: '餐飲' });
    expect(cleanDisplayNote('請款後計入持卡人信用卡帳單...', '信用卡消費')).toEqual({ title: '信用卡消費' });
  });
});
