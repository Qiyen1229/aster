import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { desaturateColor } from '@/features/reports/chart-theme';

// Vitest 預設把 CSS import 換成空字串，改讀原始檔檢查 token 架構。
const css = [
  readFileSync(new URL('../../src/theme/app.css', import.meta.url), 'utf8'),
  readFileSync(new URL('../../src/theme/travel.css', import.meta.url), 'utf8'),
].join('\n');

function ruleBody(selector: RegExp): string {
  const m = css.match(selector);
  expect(m, `找不到規則：${selector}`).not.toBeNull();
  return m![1];
}

describe('階段一設計 Token 收斂', () => {
  it('圓角分級收斂為 --radius-s: 8px、--radius: 12px、--radius-l: 12px', () => {
    const root = ruleBody(/:root\s*\{([^}]*)\}/);
    expect(root).toContain('--radius-s: 8px');
    expect(root).toContain('--radius: 12px');
    expect(root).toContain('--radius-l: 12px');
  });

  it('字體棧移除 ui-rounded 與 SF Pro Rounded', () => {
    expect(css).not.toContain('ui-rounded');
    expect(css).not.toContain('SF Pro Rounded');
    expect(css).toContain("-apple-system, 'SF Pro', 'PingFang TC', 'Noto Sans TC', sans-serif");
  });

  it('單一黑金品牌色：淺色 #8a5f14（白字達 AA 5.63:1）、深色 #e5b869（霧面黑曜石 #0b0c0f / #1b1f26）', () => {
    const root = ruleBody(/:root\s*\{([^}]*)\}/);
    const dark = ruleBody(/:root\[data-theme='dark'\]\s*\{([^}]*)\}/);
    expect(root).toContain('--accent: #8a5f14');
    expect(root).toContain('--accent-text: #7d560f');
    expect(root).toContain('--surface-2: #e4e4e9');
    expect(root).toContain('--surface-3: #d9d9e0');
    expect(root).toContain('--border: rgba(15, 23, 42, 0.16)');
    expect(root).toContain('--divider: rgba(15, 23, 42, 0.14)');
    expect(root).toContain('--on-danger: #ffffff');
    expect(dark).toContain('--bg: #0b0c0f');
    expect(dark).toContain('--surface: #1b1f26');
    expect(dark).toContain('--border: rgba(255, 255, 255, 0.13)');
    expect(dark).toContain('--accent: #e5b869');
    expect(css).not.toContain(":root[data-palette='obsidian']");
    expect(css).not.toContain(":root[data-accent='purple']");
  });

  it('旅遊淺色主題修正次要文字與成功色對比並補齊邊框 token', () => {
    const travel = ruleBody(/:root\[data-mode='travel'\]\s*\{([^}]*)\}/);
    expect(travel).toContain('--text-2: #2c4c56');
    expect(travel).toContain('--text-3: #3d606b');
    expect(travel).toContain('--success: #1f7a33');
    expect(travel).toContain('--card-border: var(--border)');
  });

  it('設定頁群組移除密集外框，分隔線採內縮 0.5px 細線', () => {
    expect(css).toContain('.settings-page .list { border: 0; box-shadow: none; margin-bottom: 14px; }');
    expect(css).toContain('left: 14px; right: 14px; height: 0.5px;');
  });

  it('.card 為實色 surface、1px 邊框、扁平陰影、tighter padding/margin、無毛玻璃', () => {
    const card = ruleBody(/\.card\s*\{([^}]*)\}/);
    expect(card).toContain('background: var(--surface)');
    expect(card).toContain('border: 1px solid var(--card-border)');
    expect(card).toContain('padding: 12px');
    expect(card).toContain('margin-bottom: 8px');
    expect(card).not.toContain('backdrop-filter');
  });
});

describe('中央品牌按鈕平面化（與首頁＋同一套霧面語言）', () => {
  it('mode-logo 是 48px 霧面實色圓盤，沒有漸層與立體變體', () => {
    const body = ruleBody(/\.dynamic-fab\.mode-logo\s*\{([^}]*)\}/);
    expect(body).toContain('width: 48px');
    expect(body).toContain('background: var(--surface)');
    expect(body).not.toMatch(/gradient/);
    expect(css).not.toContain('.dynamic-fab.mode-logo::before');
    expect(css).not.toContain(":root:not([data-theme='dark']) .dynamic-fab.mode-logo");
  });
});

describe('簡潔化設計收斂（實色貼底導航列、卡片框線二選一、霧藍支出、降飽和圖表色）', () => {
  it('導航列改為滿版貼底實色列，無毛玻璃與透鏡泡泡，保留靜態提醒點', () => {
    const cap = ruleBody(/\.tabbar-capsule\s*\{([^}]*)\}/);
    expect(cap).toContain('width: 100%');
    expect(cap).toContain('border-radius: 0');
    expect(cap).toContain('background: var(--surface)');
    expect(cap).toContain('border-top: 1px solid var(--sep)');
    expect(cap).not.toContain('backdrop-filter');
    expect(css).not.toContain('.dock-lens');
    const dot = ruleBody(/\.fab-orbit-dot\s*\{([^}]*)\}/);
    expect(dot).toContain('background: var(--danger)');
    expect(dot).toContain('animation: none');
  });

  it('列表型卡片（.list）去外框只留分隔線，--cf-out 採霧藍', () => {
    const list = ruleBody(/\.list\s*\{([^}]*)\}/);
    expect(list).toContain('border: 0');
    expect(css).toContain('--cf-out: #4a6583');
    expect(css).toContain('--cf-out: #8aa2bd');
  });

  it('desaturateColor 可將高飽和分類 hex 降飽和，無效色回傳 fallback', () => {
    expect(desaturateColor('#FF9F0A', '#8a5f14')).not.toBe('#ff9f0a');
    expect(desaturateColor('#0A84FF', '#8a5f14')).toMatch(/^#[0-9a-f]{6}$/);
    expect(desaturateColor(undefined, '#8a5f14')).toBe('#8a5f14');
    expect(desaturateColor('var(--accent)', '#8a5f14')).toBe('#8a5f14');
  });
});
