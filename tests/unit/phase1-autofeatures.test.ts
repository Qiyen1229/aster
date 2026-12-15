// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { db } from '@/db/schema';
import { DEFAULT_SETTINGS } from '@/db/repo/settings';
import { useSettings } from '@/stores/settings';
import { Amount } from '@/ui/controls';
import { addAccount } from '@/db/repo/accounts';
import { checkPriceAlerts } from '@/db/repo/invest';
import { runReminderChecks } from '@/services/notifications';
import { computeInsights, insightsOn } from '@/services/insights';
import { addDays, todayKey } from '@/domain/period';

describe('階段一：收掉假開關後舊設定為 false 仍固定開啟', () => {
  beforeEach(async () => {
    await db.delete();
    await db.open();
    useSettings.setState({
      ...DEFAULT_SETTINGS,
      baseCurrency: 'TWD',
      thousands: false,
      blurOnHide: false,
      notify: {
        ...DEFAULT_SETTINGS.notify,
        enabled: false,
        cardDue: false,
        cardDueDays: 5,
        budget: false,
        subscription: false,
        priceAlert: false,
        debtRemind: false,
        backup: false,
        backupDays: 60,
      },
      insights: {
        ...DEFAULT_SETTINGS.insights,
        anomaly: false,
        budgetWarn: false,
      },
    } as never);
  });

  it('Amount 元件即使 thousands=false 仍顯示千分位逗號', () => {
    const html = renderToStaticMarkup(createElement(Amount, { minor: 123456, currency: 'TWD', tone: 'none' }));
    expect(html).toContain('1,234.56');
  });

  it('insightsOn 與 computeInsights 即使舊設定為 false 仍正常運作', async () => {
    expect(insightsOn()).toBe(true);
    const snap = await computeInsights(todayKey());
    expect(snap).toBeDefined();
    expect(Array.isArray(snap.findings)).toBe(true);
    expect(Array.isArray(snap.warnings)).toBe(true);
  });

  it('checkPriceAlerts 即使 notify.priceAlert=false 仍依觀察清單條件觸發', async () => {
    await db.stocks.add({
      id: 's-2330',
      symbol: '2330',
      name: '台積電',
      market: 'TWSE',
      currency: 'TWD',
      assetType: 'stock',
      lotSize: 1000,
      createdAt: 1,
      updatedAt: 1,
    });
    await db.price_cache.put({
      stockId: 's-2330',
      priceDec: '1050',
      prevCloseDec: '1040',
      changeDec: '10',
      changePctDec: '0.96',
      marketTime: Date.now(),
      updatedAt: Date.now(),
      isManual: false,
      source: 'test',
    });
    await db.watchlist.add({
      id: 'w-2330',
      stockId: 's-2330',
      sort: 0,
      alerts: [{ op: '>=', priceDec: '1000', enabled: true }],
      createdAt: 1,
      updatedAt: 1,
    });

    const hits = await checkPriceAlerts();
    expect(hits).toHaveLength(1);
    expect(hits[0].title).toContain('台積電');
  });

  it('信用卡繳款提醒在 notify.cardDue=false 時仍提醒，但已設自動扣繳者略過', async () => {
    const today = todayKey();
    const dueDate = addDays(today, 2);
    const dueDayNum = Number(dueDate.slice(8, 10));
    const stmtDayNum = dueDayNum > 15 ? dueDayNum - 14 : dueDayNum + 14;

    const bank = await addAccount({
      name: '玉山銀行',
      icon: 'bank',
      color: '#10b981',
      type: 'bank',
      currency: 'TWD',
      isLiability: false,
      initialBalanceMinor: 50_000,
      includeInNetWorth: true,
    });

    const manualCard = await addAccount({
      name: '手動繳費卡',
      icon: 'credit',
      color: '#f59e0b',
      type: 'credit',
      currency: 'TWD',
      isLiability: true,
      initialBalanceMinor: -5_000,
      includeInNetWorth: true,
      credit: { limitMinor: 100_000, statementDay: stmtDayNum, dueDay: dueDayNum },
    });

    const autoCard = await addAccount({
      name: '自動扣繳卡',
      icon: 'credit',
      color: '#3b82f6',
      type: 'credit',
      currency: 'TWD',
      isLiability: true,
      initialBalanceMinor: -8_000,
      includeInNetWorth: true,
      credit: { limitMinor: 100_000, statementDay: stmtDayNum, dueDay: dueDayNum, autoPayAccountId: bank.id },
    });

    await runReminderChecks(new Date(`${today}T10:00:00`));
    const reminders = await db.reminders.toArray();
    const cardReminders = reminders.filter((r) => r.kind === 'card_due');
    expect(cardReminders.some((r) => r.id.includes(manualCard.id))).toBe(true);
    expect(cardReminders.some((r) => r.id.includes(autoCard.id))).toBe(false);
  });
});
