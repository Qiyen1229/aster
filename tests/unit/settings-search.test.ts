import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SETTINGS_INDEX, buildSettingUrl, searchSettings } from '@/features/settings/settingsIndex';

describe('階段二：設定搜尋索引與覆蓋檢查', () => {
  it('常用同義詞（「指紋」「臉部」「鎖定」「通知」「備份」「密碼」「深色」「漲跌色」「載具」「捷徑」）都能搜到正確設定與 focus URL', () => {
    const cases: Array<[string, string, string]> = [
      ['指紋', 'security.biometric', '/settings/security'],
      ['臉部', 'security.biometric', '/settings/security'],
      ['鎖定', 'security.pin', '/settings/security'],
      ['通知', 'hub.notifications', '/settings/notifications'],
      ['備份', 'data.backup', '/settings/backup'],
      ['密碼', 'sec.password', '/settings'],
      ['深色', 'look.theme', '/settings'],
      ['漲跌色', 'look.upColor', '/settings'],
      ['載具', 'auto.invoice', '/settings/invoice'],
      ['捷徑', 'auto.shortcuts', '/settings/shortcuts'],
    ];

    for (const [q, expectedId, expectedPath] of cases) {
      const hits = searchSettings(q, { authEnabled: true });
      expect(hits.length).toBeGreaterThan(0);
      expect(hits.some((h) => h.id === expectedId)).toBe(true);
      const target = hits.find((h) => h.id === expectedId)!;
      const url = buildSettingUrl(target);
      expect(url).toContain(expectedPath);
      expect(url).toContain(`focus=${encodeURIComponent(expectedId)}`);
    }
  });

  it('搜商家名稱（星巴克、麥當勞、牛肉麵、台灣中油）不會污染帳目搜尋', () => {
    for (const merchant of ['星巴克', '麥當勞', '牛肉麵', '台灣中油']) {
      expect(searchSettings(merchant)).toEqual([]);
    }
  });

  it('階段一已收掉的 11 個開關不可出現在設定索引中', () => {
    const removed = [
      '千分位逗號',
      '切到背景時模糊畫面',
      '盤中自動刷新',
      '正數代表支出',
      '略過疑似重複',
      '備份提醒',
      '到價提醒',
    ];
    for (const label of removed) {
      expect(SETTINGS_INDEX.some((item) => item.label === label)).toBe(false);
    }
  });

  it('索引覆蓋檢查：SettingsPage.tsx 中的所有 navTo("/settings/...") 路由都有在 SETTINGS_INDEX 登記', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/features/settings/SettingsPage.tsx'), 'utf8');
    const routes = [...src.matchAll(/navTo\('(\/settings[^']*)'\)/g)].map((m) => m[1]);
    expect(routes.length).toBeGreaterThan(5);

    const indexedRoutes = new Set(SETTINGS_INDEX.map((item) => item.route));
    for (const route of routes) {
      expect(indexedRoutes.has(route)).toBe(true);
    }
  });

  it('階段三搬進進階區的 B 類設定項目皆可透過設定搜尋找到', () => {
    const movedIds = [
      'look.cashflowColor',
      'prefs.monthStartDay',
      'prefs.weekStart',
      'prefs.decimals',
      'notify.daily',
      'notify.cardDueDays',
      'notify.debtRemindDays',
      'security.timeout',
      'ai.autoWeekly',
      'backup.photos',
      'invest.syncToLedger',
      'invoice.autoBook',
      'invoice.defaultAccount',
      'inbox.minConfidence',
      'inbox.defaultAccount',
      'inbox.cardMap',
      'rules.health',
    ];
    for (const id of movedIds) {
      const item = SETTINGS_INDEX.find((x) => x.id === id);
      expect(item).toBeDefined();
      const hits = searchSettings(item!.label, { authEnabled: true });
      expect(hits.some((h) => h.id === id)).toBe(true);
    }
  });

  it('設定搜尋動態樣式遵守 composite-only、無 scale(0)、有 hover/pointer 與 reduced-motion 防護', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/theme/app.css'), 'utf8');
    expect(css).toContain('--ease-out: cubic-bezier(0.23, 1, 0.32, 1);');

    const start = css.indexOf('/* 設定搜尋列與跳頁定位高亮 */');
    expect(start).toBeGreaterThan(-1);
    const block = css.slice(start);

    expect(block).not.toMatch(/transition:\s*all\b/);
    expect(block).not.toMatch(/scale\(0\)/);
    expect(block).not.toMatch(/ease-in\b/);
    expect(block).toContain('@media (hover: hover) and (pointer: fine)');
    expect(block).toContain('@media (prefers-reduced-motion: reduce)');
    expect(block).toContain('animation: fade-in 150ms var(--ease-out) backwards;');
  });
});
