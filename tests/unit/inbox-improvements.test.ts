import { describe, expect, it } from 'vitest';
import { findDuplicate, normalizeShopWithAliases, shopSimilar } from '@/domain/dedupe';
import { extractDate } from '@/domain/nlp-date';
import { parseEntries } from '@/domain/nlp';
import { reconcile } from '@/domain/reconcile';
import { getChannelHealthSummary, meetsAutoConfidence } from '@/services/inbox';

describe('自動記帳信心門檻與智慧去重改善', () => {
  it('meetsAutoConfidence 依設定正確把關 high / medium / any', () => {
    expect(meetsAutoConfidence('low', 'any')).toBe(true);
    expect(meetsAutoConfidence('low', undefined)).toBe(true);
    expect(meetsAutoConfidence('low', 'medium')).toBe(false);
    expect(meetsAutoConfidence('medium', 'medium')).toBe(true);
    expect(meetsAutoConfidence('high', 'medium')).toBe(true);
    expect(meetsAutoConfidence('medium', 'high')).toBe(false);
    expect(meetsAutoConfidence('high', 'high')).toBe(true);
  });

  it('店名比對支援雙語連鎖別名、使用者別名與 Bigram 模糊比對', () => {
    expect(shopSimilar('UBER *EATS 123', '優食外送')).toBe(true);
    expect(shopSimilar('STARBUCKS TAIPEI 041', '星巴克信義店')).toBe(true);
    expect(shopSimilar('全聯福利中心信義門市', '全聯福利中心大安店')).toBe(true);
    expect(normalizeShopWithAliases('MYCAFE TW', { mycafe: '星巴克' })).toContain('星巴克');
    expect(shopSimilar('MYCAFE 台北店', '星巴克', { mycafe: '星巴克' })).toBe(true);
  });

  it('支援海外手續費 ≤2% 容差與 ±3 天週末延遲入帳比對（判為 weak 提醒）', () => {
    const base = {
      id: 'tx-1',
      date: '2026-11-27',
      amountMinor: 1000_00,
      currency: 'TWD',
      text: 'AGODA.COM',
    };
    // 海外手續費 +1.5% (15 元)
    const feeHit = findDuplicate(
      { date: '2026-11-27', amountMinor: 1015_00, currency: 'TWD', text: '安可達訂房' },
      [base],
      { allowOverseasFee: true },
    );
    expect(feeHit).toEqual({ id: 'tx-1', level: 'weak' });

    // 週五消費、週一通知（差 3 天）
    const weekendHit = findDuplicate(
      { date: '2026-11-30', amountMinor: 1000_00, currency: 'TWD', text: 'AGODA' },
      [base],
      { maxDayGap: 3 },
    );
    expect(weekendHit).toEqual({ id: 'tx-1', level: 'weak' });
  });

  it('同一天買兩杯同價錢咖啡（間隔 > 30 分鐘或具習慣豁免）不判為 strong 封鎖', () => {
    const t9am = new Date('2026-11-28T09:00:00').getTime();
    const t2pm = new Date('2026-11-28T14:00:00').getTime();
    const t901am = new Date('2026-11-28T09:01:00').getTime();

    const firstCoffee = {
      id: 'tx-coffee-1',
      date: '2026-11-28',
      amountMinor: 135_00,
      currency: 'TWD',
      accountId: 'acc-1',
      text: '星巴克',
      eventAt: t9am,
    };

    // 1 分鐘內多通路通知（Apple Pay + 銀行通知）→ 仍判為 strong 重複
    const dupHit = findDuplicate(
      { date: '2026-11-28', amountMinor: 135_00, currency: 'TWD', accountId: 'acc-1', text: 'STARBUCKS', eventAt: t901am },
      [firstCoffee],
    );
    expect(dupHit).toEqual({ id: 'tx-coffee-1', level: 'strong' });

    // 相隔 5 小時買第二杯 → 降為 weak，不擋自動入帳
    const secondCup = findDuplicate(
      { date: '2026-11-28', amountMinor: 135_00, currency: 'TWD', accountId: 'acc-1', text: 'STARBUCKS', eventAt: t2pm },
      [firstCoffee],
    );
    expect(secondCup).toEqual({ id: 'tx-coffee-1', level: 'weak' });

    // 即使沒有時間差資訊，若有「同日多筆消費習慣」豁免也不判為 strong
    const habitHit = findDuplicate(
      { date: '2026-11-28', amountMinor: 135_00, currency: 'TWD', accountId: 'acc-1', text: '星巴克' },
      [{ ...firstCoffee, eventAt: undefined }],
      { habitShops: new Set(['星巴克']) },
    );
    expect(habitHit).toEqual({ id: 'tx-coffee-1', level: 'weak' });
  });

  it('reconcile 使用最佳二分圖配對，不被高分錯配搶走且支援 5 天連假與 8% 差額容差', () => {
    // s1 同時能配 l1（完全吻合 100 分）與 l2（102 分？測試 s1->l1 + s2->l2 的全域最佳解）
    const stmt = [
      { id: 's1', date: '2026-11-05', amountMinor: 500_00, kind: 'expense' as const, text: '星巴克信義' },
      { id: 's2', date: '2026-11-01', amountMinor: 500_00, kind: 'expense' as const, text: '全聯福利中心' },
    ];
    const ledger = [
      { id: 'l1', date: '2026-11-01', accountMinor: 500_00, origMinor: 500_00, origCurrency: 'TWD', kind: 'expense' as const, text: '星巴克' },
      { id: 'l2', date: '2026-11-01', accountMinor: 500_00, origMinor: 500_00, origCurrency: 'TWD', kind: 'expense' as const, text: '全聯' },
    ];
    // s1 與 l1 差 4 天（連假入帳），若舊版 DAY_TOLERANCE=3 會漏掉；現在 5 天內可配對
    const rep = reconcile(stmt, ledger, 'TWD');
    expect(rep.matched).toHaveLength(2);
    expect(rep.matched.find((m) => m.stmt.id === 's1')?.ledger.id).toBe('l1');
    expect(rep.matched.find((m) => m.stmt.id === 's2')?.ledger.id).toBe('l2');
  });

  it('正確解析民國年 114/11/28 與「分期第3期，共12期」分期寫法', () => {
    expect(extractDate('中國信託 114/11/28 消費 NT$500', '2026-11-29').date).toBe('2025-11-28');
    expect(extractDate('114年11月28日 刷卡 300元', '2026-11-29').date).toBe('2025-11-28');
    const parsed = parseEntries('遠傳電信 1200元 分期第3期，共12期', {
      today: '2026-11-29',
      accounts: [],
      categories: [],
    });
    expect(parsed[0]?.installmentPeriods).toBe(12);
  });

  it('通道健康儀表板正確回報四個通道的啟用與異常狀態', async () => {
    const summary = await getChannelHealthSummary({ hasShortcutTokens: true, hasEinvoice: false });
    expect(summary.map((s) => s.source)).toEqual(['applepay', 'notify', 'email', 'einvoice']);
    expect(summary.find((s) => s.source === 'applepay')?.configured).toBe(true);
    expect(summary.find((s) => s.source === 'einvoice')?.status).toBe('idle');
  });
});
