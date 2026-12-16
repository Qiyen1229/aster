import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/db/schema';
import { runReminderChecks } from '@/services/notifications';
import { useSettings } from '@/stores/settings';
import { addDays, todayKey } from '@/domain/period';

describe('credit card autopay shortfall alert', () => {
  beforeEach(async () => {
    await db.delete();
    await db.open();
    useSettings.setState((s) => ({
      ...s,
      notify: { ...s.notify, daily: false, weekly: false, monthly: false, cardDueDays: 5 },
    }));
  });

  it('已設自動扣繳且扣款帳戶餘額足夠時不通知；餘額不足時預警；未設自動扣繳維持一般提醒', async () => {
    const today = todayKey();
    const dueDate = addDays(today, 2);
    const dueDay = Number(dueDate.slice(8, 10));
    const statementDay = ((dueDay - 16 + 28) % 28) + 1;
    const now = Date.now();

    await db.accounts.bulkPut([
      {
        id: 'bank-ok',
        name: '富邦夠錢',
        type: 'bank',
        icon: '🏦',
        color: '#2563eb',
        currency: 'TWD',
        initialBalanceMinor: 500_000,
        balanceMinor: 500_000,
        includeInNetWorth: true,
        isLiability: false,
        archived: 0,
        sort: 0,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'bank-low',
        name: '中信餘額不足',
        type: 'bank',
        icon: '🏦',
        color: '#059669',
        currency: 'TWD',
        initialBalanceMinor: 100_000,
        balanceMinor: 100_000,
        includeInNetWorth: true,
        isLiability: false,
        archived: 0,
        sort: 0,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'card-ok',
        name: '自動扣繳卡A',
        type: 'credit',
        icon: '💳',
        color: '#111111',
        currency: 'TWD',
        initialBalanceMinor: -300_000,
        balanceMinor: -300_000,
        includeInNetWorth: true,
        isLiability: true,
        archived: 0,
        credit: { limitMinor: 5_000_000, statementDay, dueDay, autoPayAccountId: 'bank-ok' },
        sort: 2,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'card-low',
        name: '自動扣繳卡B',
        type: 'credit',
        icon: '💳',
        color: '#222222',
        currency: 'TWD',
        initialBalanceMinor: -350_000,
        balanceMinor: -350_000,
        includeInNetWorth: true,
        isLiability: true,
        archived: 0,
        credit: { limitMinor: 5_000_000, statementDay, dueDay, autoPayAccountId: 'bank-low' },
        sort: 3,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'card-manual',
        name: '手動繳費卡C',
        type: 'credit',
        icon: '💳',
        color: '#333333',
        currency: 'TWD',
        initialBalanceMinor: -200_000,
        balanceMinor: -200_000,
        includeInNetWorth: true,
        isLiability: true,
        archived: 0,
        credit: { limitMinor: 5_000_000, statementDay, dueDay },
        sort: 4,
        createdAt: now,
        updatedAt: now,
      },
    ]);

    await runReminderChecks(new Date());
    const reminders = await db.reminders.toArray();
    const ids = reminders.map((r) => r.id);

    expect(ids.some((id) => id.startsWith('card-shortfall:card-ok:'))).toBe(false);
    expect(ids.some((id) => id.startsWith('card:card-ok:'))).toBe(false);

    const shortfall = reminders.find((r) => r.id.startsWith('card-shortfall:card-low:'));
    expect(shortfall).toBeDefined();
    expect(shortfall?.title).toContain('自動扣繳餘額不足');
    expect(shortfall?.body).toContain('中信餘額不足');

    const manual = reminders.find((r) => r.id.startsWith('card:card-manual:'));
    expect(manual).toBeDefined();
    expect(manual?.title).toContain('繳款提醒');
  });
});
