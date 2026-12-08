// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as settingsRepo from '@/db/repo/settings';
import { DEFAULT_SETTINGS, type Settings, type ThemePalette } from '@/db/repo/settings';

const DARK_QUERY = '(prefers-color-scheme: dark)';
const media = Object.assign(new EventTarget(), {
  matches: false,
  media: DARK_QUERY,
  onchange: null,
  addListener: vi.fn(),
  removeListener: vi.fn(),
});

const palettes = [
  { palette: 'default', light: '#f1f2f3', dark: '#111213' },
  { palette: 'graphite', light: '#e1e2e3', dark: '#212223' },
  { palette: 'jade', light: '#e1f2e3', dark: '#213223' },
  { palette: 'obsidian', light: '#f6f6f8', dark: '#0b0c0f' },
] as const;

let applyTheme: typeof import('@/stores/settings')['applyTheme'];
let useSettings: typeof import('@/stores/settings')['useSettings'];
let style: HTMLStyleElement;
let metas: HTMLMetaElement[];

beforeAll(async () => {
  // settings 在模組載入時捕捉 MediaQueryList，必須先 stub 再 dynamic import。
  vi.stubGlobal('matchMedia', vi.fn((query: string) => {
    expect(query).toBe(DARK_QUERY);
    return media;
  }));
  // viewport 會快取字級；部分 Node / jsdom 組合沒有可用的 global localStorage。
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); },
    clear: () => storage.clear(),
    key: (index: number) => [...storage.keys()][index] ?? null,
    get length() { return storage.size; },
  } satisfies Storage);
  ({ applyTheme, useSettings } = await import('@/stores/settings'));
});

beforeEach(() => {
  media.matches = false;
  useSettings.setState({ ...structuredClone(DEFAULT_SETTINGS), ready: false });
  vi.spyOn(settingsRepo, 'saveSetting').mockResolvedValue(undefined);
  style = document.createElement('style');
  // 用不同於產品的色票，確保 meta 取自 CSS 而非另一份硬編碼。
  style.textContent = `
    :root { font-size: 17px; }
    ${palettes.map(({ palette, light, dark }) => `
      :root[data-palette='${palette}'][data-theme='light'] { --bg: ${light}; }
      :root[data-palette='${palette}'][data-theme='dark'] { --bg: ${dark}; }
    `).join('\n')}
  `;
  metas = ['light', 'dark'].map((theme) => {
    const meta = document.createElement('meta');
    meta.name = 'theme-color';
    meta.media = `(prefers-color-scheme: ${theme})`;
    meta.content = '#ffffff';
    return meta;
  });
  document.head.append(style, ...metas);
});

afterEach(() => {
  style.remove();
  metas.forEach((meta) => meta.remove());
  for (const name of ['data-theme', 'data-palette', 'data-accent', 'data-updown', 'data-cashflow', 'style']) {
    document.documentElement.removeAttribute(name);
  }
  localStorage.removeItem('clure.fontSize');
  vi.restoreAllMocks();
});

afterAll(() => {
  vi.unstubAllGlobals();
});

function expectMetaColor(color: string) {
  expect(metas.map((meta) => meta.content)).toEqual([color, color]);
}

function changeSystemTheme(dark: boolean) {
  media.matches = dark;
  media.dispatchEvent(Object.assign(new Event('change'), { matches: dark, media: DARK_QUERY }));
}

describe('applyTheme', () => {
  it.each(palettes.flatMap(({ palette, light, dark }) => [
    { palette, theme: 'light' as const, expected: light },
    { palette, theme: 'dark' as const, expected: dark },
  ]))('$palette / $theme：收斂為單一品牌藍 (default/blue) 並同步兩個 theme-color meta', ({ palette, theme, expected }) => {
    const input = Object.freeze({ theme, themePalette: palette, accent: 'purple' as const, upColor: 'red' as const });
    // 手動模式必須忽略相反的系統偏好。
    media.matches = theme === 'light';
    applyTheme(input);
    expect(document.documentElement.dataset).toMatchObject({
      theme,
      palette: 'default',
      accent: 'gold',
      updown: 'red',
    });
    const expectedBg = theme === 'light' ? '#f1f2f3' : '#111213';
    expect(getComputedStyle(document.documentElement).getPropertyValue('--bg').trim()).toBe(expectedBg);
    expectMetaColor(expectedBg);
    expect(expected).toBeTruthy();
    expect(settingsRepo.saveSetting).not.toHaveBeenCalled();
  });

  it('每次套用都重新讀取 --bg，並去除首尾空白', () => {
    const input: Settings = { ...structuredClone(DEFAULT_SETTINGS), theme: 'dark', themePalette: 'jade' };
    applyTheme(input);
    expectMetaColor('#111213');
    document.documentElement.style.setProperty('--bg', '  #abcdef \n ');
    applyTheme(input);
    expectMetaColor('#abcdef');
  });

  it('沒有 themePalette 時一律套用 default 與品牌藍，保留收支配色', () => {
    applyTheme({ theme: 'light', accent: 'gold', upColor: 'green' });
    expect(document.documentElement.dataset).toMatchObject({ theme: 'light', palette: 'default', accent: 'gold', updown: 'green' });
    expectMetaColor('#f1f2f3');
  });
});

describe('hydrate 主題偏好', () => {
  const cases: [unknown, ThemePalette][] = [
    ['default', 'default'],
    ['graphite', 'graphite'],
    ['jade', 'jade'],
    ['obsidian', 'obsidian'],
    ['oled', 'graphite'],
    ['slate', 'graphite'],
    ['ocean', 'graphite'],
    ['forest', 'jade'],
    ['amber', 'obsidian'],
    ['oat', 'obsidian'],
    [undefined, 'obsidian'],
    [null, 'obsidian'],
    ['unknown', 'obsidian'],
  ];

  it.each(cases)('%j → %s，套用新主題但不改其他設定或輸入物件', (value, expected) => {
    // 模擬舊備份／同步資料尚未通過 normalize 的邊界輸入。
    const input = {
      ...structuredClone(DEFAULT_SETTINGS),
      themePalette: value,
      theme: 'light',
      accent: 'purple',
      upColor: 'red',
      fontSize: 19,
      locale: 'en',
      hideAmounts: true,
      calendarCollapsed: false,
      homeWidgets: ['bills', 'networth'],
      quote: { ...structuredClone(DEFAULT_SETTINGS.quote), refreshSec: 120 },
      notify: { ...DEFAULT_SETTINGS.notify, dailyTime: '19:45' },
    } as Settings;
    const before = structuredClone(input);
    useSettings.getState().hydrate(input);
    expect(useSettings.getState()).toEqual({
      ...before,
      themePalette: expected,
      ready: true,
      personSettleAccMap: {},
      hydrate: expect.any(Function),
      set: expect.any(Function),
      setPersonSettleAcc: expect.any(Function),
    });
    expect(input).toEqual(before);
    expect(document.documentElement.dataset).toMatchObject({ theme: 'light', palette: 'default', accent: 'gold', updown: 'red' });
    expectMetaColor('#f1f2f3');
    expect(document.documentElement.style.fontSize).toBe('19px');
    expect(settingsRepo.saveSetting).not.toHaveBeenCalled();
  });

  it('缺少 themePalette 的舊設定也會在 store 補上 obsidian', () => {
    const input = structuredClone(DEFAULT_SETTINGS);
    delete input.themePalette;
    useSettings.setState({ themePalette: 'jade' });
    useSettings.getState().hydrate(input);
    expect(useSettings.getState().themePalette).toBe('obsidian');
    expect(document.documentElement.dataset.palette).toBe('default');
    expect(input).not.toHaveProperty('themePalette');
    expect(settingsRepo.saveSetting).not.toHaveBeenCalled();
  });

  it.each(['graphite', 'jade', 'obsidian'] as const)('切到 %s 再回 default，套用層一律維持單一黑金品牌色 (default/gold)', (palette) => {
    useSettings.getState().hydrate({ ...structuredClone(DEFAULT_SETTINGS), theme: 'light', accent: 'pink', upColor: 'red' });
    useSettings.getState().set('themePalette', palette);
    expect(useSettings.getState()).toMatchObject({ themePalette: palette, accent: 'pink', upColor: 'red' });
    expect(document.documentElement.dataset).toMatchObject({ palette: 'default', accent: 'gold', updown: 'red' });
    useSettings.getState().set('themePalette', 'default');
    expect(useSettings.getState()).toMatchObject({ themePalette: 'default', accent: 'pink', upColor: 'red' });
    expect(document.documentElement.dataset).toMatchObject({ palette: 'default', accent: 'gold', updown: 'red' });
    expect(settingsRepo.saveSetting).toHaveBeenCalledTimes(2);
    expect(settingsRepo.saveSetting).toHaveBeenNthCalledWith(1, 'themePalette', palette);
    expect(settingsRepo.saveSetting).toHaveBeenNthCalledWith(2, 'themePalette', 'default');
  });
});

describe('非外觀設定', () => {
  it('寫入提醒偏好不讀取畫面樣式，保留目前主題', () => {
    useSettings.getState().hydrate({ ...structuredClone(DEFAULT_SETTINGS), theme: 'dark', themePalette: 'jade' });
    const readStyle = vi.spyOn(globalThis, 'getComputedStyle');
    const insights = { ...DEFAULT_SETTINGS.insights, anomaly: false };
    useSettings.getState().set('insights', insights);
    expect(readStyle).not.toHaveBeenCalled();
    expect(settingsRepo.saveSetting).toHaveBeenCalledWith('insights', insights);
    expect(document.documentElement.dataset).toMatchObject({ theme: 'dark', palette: 'default' });
    expectMetaColor('#111213');
  });
});

describe('系統深淺色事件', () => {
  it.each([false, true])('system 模式載入當前 matches=%s，之後雙向跟隨 change', (initialDark) => {
    media.matches = initialDark;
    useSettings.getState().hydrate({ ...structuredClone(DEFAULT_SETTINGS), theme: 'system', themePalette: 'jade' });
    expect(document.documentElement.dataset.theme).toBe(initialDark ? 'dark' : 'light');
    expectMetaColor(initialDark ? '#111213' : '#f1f2f3');
    for (const dark of [!initialDark, initialDark]) {
      changeSystemTheme(dark);
      expect(document.documentElement.dataset).toMatchObject({ theme: dark ? 'dark' : 'light', palette: 'default' });
      expectMetaColor(dark ? '#111213' : '#f1f2f3');
      expect(useSettings.getState().theme).toBe('system');
    }
    expect(settingsRepo.saveSetting).not.toHaveBeenCalled();
    useSettings.getState().set('themePalette', 'obsidian');
    changeSystemTheme(!initialDark);
    expect(document.documentElement.dataset.palette).toBe('default');
    expectMetaColor(initialDark ? '#f1f2f3' : '#111213');
    expect(settingsRepo.saveSetting).toHaveBeenCalledTimes(1);
    expect(settingsRepo.saveSetting).toHaveBeenCalledWith('themePalette', 'obsidian');
  });

  it.each(['light', 'dark'] as const)('手動 %s 優先於 system change；改回 system 後才跟隨', (theme) => {
    media.matches = theme === 'light';
    useSettings.getState().hydrate({ ...structuredClone(DEFAULT_SETTINGS), theme, themePalette: 'graphite' });
    for (const dark of [!media.matches, media.matches]) {
      changeSystemTheme(dark);
      expect(document.documentElement.dataset.theme).toBe(theme);
      expectMetaColor(theme === 'dark' ? '#111213' : '#f1f2f3');
      expect(useSettings.getState().theme).toBe(theme);
    }
    expect(settingsRepo.saveSetting).not.toHaveBeenCalled();
    useSettings.getState().set('theme', 'system');
    expect(document.documentElement.dataset.theme).toBe(media.matches ? 'dark' : 'light');
    expectMetaColor(media.matches ? '#111213' : '#f1f2f3');
    changeSystemTheme(!media.matches);
    expect(document.documentElement.dataset.theme).toBe(media.matches ? 'dark' : 'light');
    expectMetaColor(media.matches ? '#111213' : '#f1f2f3');
    expect(settingsRepo.saveSetting).toHaveBeenCalledTimes(1);
    expect(settingsRepo.saveSetting).toHaveBeenCalledWith('theme', 'system');
  });
});

describe('獨立收支顏色設定（不影響股票漲跌）', () => {
  it('切換 cashflowColor 只更新 data-cashflow，不改動 data-updown', () => {
    useSettings.getState().hydrate({ ...structuredClone(DEFAULT_SETTINGS), upColor: 'red', cashflowColor: 'neutral' });
    expect(document.documentElement.dataset.updown).toBe('red');
    expect(document.documentElement.dataset.cashflow).toBe('neutral');

    useSettings.getState().set('cashflowColor', 'green-red');
    expect(document.documentElement.dataset.cashflow).toBe('green-red');
    expect(document.documentElement.dataset.updown).toBe('red');
    expect(settingsRepo.saveSetting).toHaveBeenCalledWith('cashflowColor', 'green-red');
  });
});
