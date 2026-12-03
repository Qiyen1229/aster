import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Vitest 預設把 CSS import 換成空字串，改讀原始檔檢查 token 架構。
const css = readFileSync(new URL('../../src/theme/app.css', import.meta.url), 'utf8');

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

  it('單一黑金品牌色：淺色 #b88428、深色 #e5b869（霧面黑曜石 #0b0c0f / #14161b），並移除多餘調色盤覆寫', () => {
    const root = ruleBody(/:root\s*\{([^}]*)\}/);
    const dark = ruleBody(/:root\[data-theme='dark'\]\s*\{([^}]*)\}/);
    expect(root).toContain('--accent: #b88428');
    expect(dark).toContain('--bg: #0b0c0f');
    expect(dark).toContain('--surface: #14161b');
    expect(dark).toContain('--accent: #e5b869');
    expect(css).not.toContain(":root[data-palette='obsidian']");
    expect(css).not.toContain(":root[data-accent='purple']");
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
