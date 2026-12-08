import { Capacitor } from '@capacitor/core';
import { Browser } from '@capacitor/browser';
import { api, getApiOrigin } from '../api';
import { useAuth } from '@/stores/auth';
import type { EmailForwardBinding, InboxToken } from './types';

export const hookUrl = () => `${getApiOrigin() || location.origin}/api/hook/inbox`;

/** 預先做好、簽署過的捷徑（scripts/make-shortcuts.py 產生 public/shortcuts/aster-<key>.shortcut）；name＝匯入後的捷徑名稱 */
export const SHORTCUTS = [
  {
    key: 'auto',
    name: 'Aster 自動記帳',
    icon: '⚡',
    title: 'iPhone 自動記帳捷徑',
    automation: '通知與交易',
    icloud: 'd965a9d8a48642aea3bb847b6525cdaa',
    hint: '一次涵蓋銀行 App、LINE Pay、街口、簡訊與 Apple Pay 感應付款',
  },
] as const;

type ShortcutDef = (typeof SHORTCUTS)[number];
export const shortcutFileUrl = (s: ShortcutDef) => `/shortcuts/aster-${s.key}.shortcut`;

/**
 * 加入捷徑：直接開 iCloud 分享連結（https://www.icloud.com/shortcuts/<id>），iOS 會用通用連結交給「捷徑」App，跳出「加入捷徑」。
 * 兩個捷徑都是通用範本（不含你的連結碼或權杖；連結碼是匯入時才貼上的），所以全部使用者共用同一組 iCloud 連結。
 * 不要用 `shortcuts://import-shortcut?url=<iCloud 連結>`：那個網址要的是「.shortcut 檔案網址」，給 iCloud 網頁連結會顯示「檔案的格式不正確」；
 * 給自架的檔案網址則是「提供的捷徑 URL 無效」。檔案版（`shortcutFileUrl`）只留作備用下載。
 * 捷徑內容更新時：用 scripts/make-shortcuts.py 重做 → 匯入 Mac「捷徑」App → 分享 →「拷貝 iCloud 連結」→ 換掉這裡的 `icloud` 識別碼。
 */
export const shortcutIcloudUrl = (s: ShortcutDef) => `https://www.icloud.com/shortcuts/${s.icloud}`;

export function openShortcutImport(s: ShortcutDef): void {
  const url = shortcutIcloudUrl(s);
  if (Capacitor.isNativePlatform()) {
    void Browser.open({ url });
    return;
  }
  location.href = url;
}

/** 連結碼＝網址＋?t=權杖：捷徑匯入時只要貼上這一串。存在這台裝置（依使用者區分），之後加其他捷徑可重用 */
export const linkCode = (token: string) => `${hookUrl()}?t=${token}`;
const linkKey = () => `clure.inbox.link.${useAuth.getState().user?.id ?? 0}`;

export function savedLink(): { id: number; code: string } | null {
  try {
    const v = JSON.parse(localStorage.getItem(linkKey()) ?? 'null') as { id: number; code: string } | null;
    return v && typeof v.code === 'string' ? v : null;
  } catch { return null; }
}

interface AsterHookNativePlugin {
  syncCredentials(opts: { hookUrl: string; token: string }): Promise<void>;
  clearCredentials(): Promise<void>;
}

async function syncNativeHookCredentials(code: string): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  try {
    const cap = await import('@capacitor/core');
    if (typeof cap.registerPlugin !== 'function') return;
    const parsed = new URL(code);
    const token = parsed.searchParams.get('t') ?? '';
    if (!token) return;
    const plugin = cap.registerPlugin<AsterHookNativePlugin>('AsterHook');
    await plugin.syncCredentials({ hookUrl: `${parsed.origin}${parsed.pathname}`, token });
  } catch { /* 非原生或外掛尚未註冊時略過 */ }
}

export async function clearNativeHookCredentials(): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  try {
    const cap = await import('@capacitor/core');
    if (typeof cap.registerPlugin !== 'function') return;
    const plugin = cap.registerPlugin<AsterHookNativePlugin>('AsterHook');
    await plugin.clearCredentials();
  } catch { /* 略過 */ }
}

export function forgetLink() {
  try { localStorage.removeItem(linkKey()); } catch { /* 私密瀏覽 */ }
  void clearNativeHookCredentials();
}

/**
 * 這台裝置的名稱（已連結的裝置清單用）。網頁拿不到 iPhone 的確切型號（iOS 不提供），所以用螢幕尺寸推算：
 * 「iPhone 6.9 吋」「iPad」「Android（SM-S918B）」「Mac」。
 */
export function deviceLabel(nav: Pick<Navigator, 'userAgent'> = navigator, scr: { width: number; height: number } = screen): string {
  const ua = nav.userAgent;
  if (/iPhone/.test(ua)) {
    const w = Math.min(scr.width, scr.height), h = Math.max(scr.width, scr.height);
    const inch: Record<string, string> = { '440x956': '6.9', '430x932': '6.7', '428x926': '6.7', '414x896': '6.1／6.5', '412x915': '6.7', '402x874': '6.3', '393x852': '6.1', '390x844': '6.1', '375x812': '5.4／5.8', '375x667': '4.7', '320x568': '4' };
    const s = inch[`${w}x${h}`];
    return s ? `iPhone ${s} 吋` : 'iPhone';
  }
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && (navigator.maxTouchPoints ?? 0) > 1)) return 'iPad';
  const android = ua.match(/Android[^;]*;\s*([^;)]+?)(?:\s+Build|\)|;)/);
  if (android) return `Android（${android[1].trim()}）`;
  if (/Macintosh/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'Windows';
  return '這台裝置';
}

/** 取得這台裝置的連結碼；沒有就建立一組以裝置名稱命名的權杖 */
export async function ensureLink(): Promise<{ id: number; code: string; created?: InboxToken }> {
  const saved = savedLink();
  if (saved) {
    void syncNativeHookCredentials(saved.code);
    return saved;
  }
  const r = await createToken(deviceLabel());
  const link = { id: r.item.id, code: linkCode(r.token) };
  try { localStorage.setItem(linkKey(), JSON.stringify(link)); } catch { /* 私密瀏覽：這次仍可用 */ }
  void syncNativeHookCredentials(link.code);
  return { ...link, created: r.item };
}

export const listTokens = () => api<InboxToken[]>('/inbox/tokens');
export const createToken = (name: string) => api<{ token: string; item: InboxToken }>('/inbox/tokens', { method: 'POST', body: { name } });
export const revokeToken = (id: number) => api(`/inbox/tokens/${id}`, { method: 'DELETE' });

export function emailForwardStatusLabel(binding: EmailForwardBinding | null | undefined): {
  kind: 'unconfigured' | 'pending' | 'connected';
  label: string;
} {
  if (!binding) return { kind: 'unconfigured', label: '未啟用' };
  if (binding.received_count > 0 || binding.last_received_at) {
    return { kind: 'connected', label: `已連線 · 已接收 ${binding.received_count} 筆` };
  }
  if (binding.status === 'verified') {
    return { kind: 'connected', label: '已連線 · 已接收 0 筆' };
  }
  return { kind: 'pending', label: '設定中' };
}

export const getEmailForwardBinding = () => api<EmailForwardBinding | null>('/inbox/email-forward');
export const setupEmailForward = (sourceEmail: string) =>
  api<EmailForwardBinding>('/inbox/email-forward', { method: 'POST', body: { source_email: sourceEmail } });
export const markEmailForwardVerified = () =>
  api<EmailForwardBinding>('/inbox/email-forward/verify', { method: 'POST', body: {} });
export const removeEmailForward = async (): Promise<void> => {
  await api('/inbox/email-forward', { method: 'DELETE' });
};

