/** 由目前 CSS token 取得圖表配色（不依賴 ECharts，可在任何地方引用） */
import { useEffect, useState } from 'react';
import { useSettings } from '@/stores/settings';

export function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

/** 將分類 hex 色降飽和（轉 HSL 後調降飽和度），供 ECharts Canvas 圖表使用，與 DOM color-mix 視覺對齊 */
export function desaturateColor(color: string | undefined, fallback: string, factor = 0.45): string {
  if (!color) return fallback;
  const raw = color.trim();
  if (!raw.startsWith('#')) return fallback;
  let hex = raw.slice(1);
  if (hex.length === 3) hex = hex.split('').map((c) => c + c).join('');
  if (hex.length !== 6 || /[^0-9a-fA-F]/.test(hex)) return fallback;

  const r = parseInt(hex.slice(0, 2), 16) / 255;
  const g = parseInt(hex.slice(2, 4), 16) / 255;
  const b = parseInt(hex.slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let h = 0;
  let s = 0;
  const l = (max + min) / 2;

  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h /= 6;
  }

  const ns = Math.max(0, Math.min(1, s * factor));
  const hue2rgb = (p: number, q: number, t: number) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  let rr = l;
  let gg = l;
  let bb = l;
  if (ns > 0) {
    const q = l < 0.5 ? l * (1 + ns) : l + ns - l * ns;
    const p = 2 * l - q;
    rr = hue2rgb(p, q, h + 1 / 3);
    gg = hue2rgb(p, q, h);
    bb = hue2rgb(p, q, h - 1 / 3);
  }
  const toHex = (v: number) => Math.round(v * 255).toString(16).padStart(2, '0');
  return `#${toHex(rr)}${toHex(gg)}${toHex(bb)}`;
}

/** 由目前 CSS token 組出圖表共用樣式 */
export function chartTheme() {
  return {
    text: cssVar('--text'),
    text2: cssVar('--text-2'),
    text3: cssVar('--text-3'),
    sep: cssVar('--sep'),
    accent: cssVar('--accent'),
    pos: cssVar('--c-pos'),
    neg: cssVar('--c-neg'),
    cfIn: cssVar('--cf-in'),
    cfOut: cssVar('--cf-out'),
    surface: cssVar('--surface'),
    font: getComputedStyle(document.body).fontFamily,
  };
}

/** 追蹤影響圖表配色的全部設定與系統深淺色狀態 */
export function useChartTheme(): string {
  const pref = useSettings((s) => `${s.theme}-${s.themePalette}-${s.accent}-${s.upColor}-${s.cashflowColor}-${s.travelModeProjectId ?? ''}`);
  const [sysDark, setSysDark] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : false,
  );
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent) => setSysDark(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return `${pref}-${sysDark ? 'd' : 'l'}`;
}

