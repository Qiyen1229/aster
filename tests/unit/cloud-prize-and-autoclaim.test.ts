import { describe, expect, it } from 'vitest';
import { calculatePrizeTax, pickHigherPrize } from '@/domain/invoice-prize';

describe('雲端發票專屬獎與法定稅額試算', () => {
  it('六獎 200 元不論有無自動匯款皆零稅差可自動入帳', () => {
    expect(calculatePrizeTax(200, false)).toEqual({
      gross: 200, incomeTax: 0, stampDuty: 0, net: 200, canAutoClaim: true,
    });
    expect(calculatePrizeTax(200, true)).toEqual({
      gross: 200, incomeTax: 0, stampDuty: 0, net: 200, canAutoClaim: true,
    });
  });

  it('500～4,000 元未設自動匯款需扣 0.4% 印花稅（不可自動入帳），設自動匯款後免扣並可自動入帳', () => {
    expect(calculatePrizeTax(500, false)).toEqual({
      gross: 500, incomeTax: 0, stampDuty: 2, net: 498, canAutoClaim: false,
    });
    expect(calculatePrizeTax(800, false)).toEqual({
      gross: 800, incomeTax: 0, stampDuty: 3, net: 797, canAutoClaim: false,
    });
    expect(calculatePrizeTax(1000, false)).toEqual({
      gross: 1000, incomeTax: 0, stampDuty: 4, net: 996, canAutoClaim: false,
    });
    expect(calculatePrizeTax(2000, true)).toEqual({
      gross: 2000, incomeTax: 0, stampDuty: 0, net: 2000, canAutoClaim: true,
    });
    expect(calculatePrizeTax(4000, true)).toEqual({
      gross: 4000, incomeTax: 0, stampDuty: 0, net: 4000, canAutoClaim: true,
    });
  });

  it('三獎（10,000）以上與雲端百萬專屬獎扣繳 20% 所得稅，一律不可自動入帳', () => {
    expect(calculatePrizeTax(10_000, true)).toEqual({
      gross: 10_000, incomeTax: 2_000, stampDuty: 0, net: 8_000, canAutoClaim: false,
    });
    expect(calculatePrizeTax(1_000_000, false)).toEqual({
      gross: 1_000_000, incomeTax: 200_000, stampDuty: 4_000, net: 796_000, canAutoClaim: false,
    });
    expect(calculatePrizeTax(1_000_000, true)).toEqual({
      gross: 1_000_000, incomeTax: 200_000, stampDuty: 0, net: 800_000, canAutoClaim: false,
    });
  });

  it('pickHigherPrize 同時對中一般獎與雲端專屬獎時只取最高金額', () => {
    const sixth = { level: 'sixth' as const, name: '六獎', amount: 200, against: '12345678' };
    const cloud500 = { level: 'cloud500' as const, name: '雲端專屬獎 500 元', amount: 500, against: 'AB12345678' };
    const fourth = { level: 'fourth' as const, name: '四獎', amount: 4000, against: '12345678' };
    expect(pickHigherPrize(sixth, cloud500)).toEqual(cloud500);
    expect(pickHigherPrize(fourth, cloud500)).toEqual(fourth);
    expect(pickHigherPrize(null, cloud500)).toEqual(cloud500);
    expect(pickHigherPrize(sixth, null)).toEqual(sixth);
  });
});
