/**
 * 認證狀態（Zustand）。
 * status：
 *  - loading     啟動檢查中
 *  - authed      已登入（伺服器確認）
 *  - offline     伺服器連不上，但此裝置曾登入過 → 允許以離線模式使用本機資料
 *  - anon        未登入 → 導向 /login
 *  - unreachable 伺服器連不上且此裝置沒有登入紀錄
 * 只在 localStorage 保存「上次登入者的 id／名稱／角色」以支援離線開啟，不保存任何權杖或記帳資料。
 */
import { create } from 'zustand';
import { api, ApiError, clearAuthTokens, setUnauthorizedHandler } from '@/services/api';

export interface AuthUser {
  id: number;
  username: string;
  email: string;
  role: 'user' | 'admin';
  must_change_password: boolean;
  needs_profile_setup?: boolean;
  created_at: string;
  last_login_at: string | null;
  totp_enabled?: boolean;
}

type Status = 'loading' | 'authed' | 'offline' | 'anon' | 'unreachable';
const SESSION_KEY = 'clure.session';

/** 是否啟用帳號系統（建置時 VITE_AUTH_MODE=off 可關閉，回到純本機模式） */
export const AUTH_ENABLED = import.meta.env.VITE_AUTH_MODE !== 'off';

function saveSession(u: AuthUser | null) {
  try {
    if (u) localStorage.setItem(SESSION_KEY, JSON.stringify({ id: u.id, username: u.username, email: u.email, role: u.role }));
    else localStorage.removeItem(SESSION_KEY);
  } catch { /* 私密瀏覽等情況忽略 */ }
}

function cachedSession(): AuthUser | null {
  try {
    const v = JSON.parse(localStorage.getItem(SESSION_KEY) ?? 'null');
    return v && typeof v.id === 'number' ? { must_change_password: false, created_at: '', last_login_at: null, ...v } : null;
  } catch { return null; }
}

interface AuthState {
  status: Status;
  user: AuthUser | null;
  init: () => Promise<void>;
  login: (identifier: string, password: string, totp?: string) => Promise<AuthUser>;
  register: (username: string, email: string, password: string, verificationCode?: string, verificationToken?: string) => Promise<AuthUser>;
  setupProfile: (username: string, password: string) => Promise<AuthUser>;
  logout: (force?: boolean) => Promise<void>;
  changePassword: (current: string, next: string, totp?: string) => Promise<void>;
}

// 這台裝置曾登入過就先當作已登入，直接開啟本機資料庫；/auth/me 在背景確認，過期再導向登入頁。
// 這樣直接輸入網址或重新整理時不會先卡在載入畫面等伺服器回應。
const initialCached = AUTH_ENABLED ? cachedSession() : null;

export const useAuth = create<AuthState>((set, get) => ({
  status: initialCached ? 'authed' : 'loading',
  user: initialCached,

  init: async () => {
    try {
      const user = await api<AuthUser>('/auth/me');
      const prev = cachedSession();
      saveSession(user);
      if (prev && prev.id !== user.id) { location.replace('/'); return; } // Cookie 屬於另一位使用者：重新載入以切換資料庫
      set({ status: 'authed', user });
    } catch (e) {
      if (e instanceof ApiError && e.status === 0) {
        const cached = cachedSession();
        set(cached ? { status: 'offline', user: cached } : { status: 'unreachable', user: null });
      } else if (e instanceof ApiError && (e.status === 502 || e.status === 503 || e.status === 504)) {
        const cached = cachedSession();
        set(cached ? { status: 'offline', user: cached } : { status: 'unreachable', user: null });
        } else {
        saveSession(null);
        clearAuthTokens();
        void import('@/services/inbox').then((m) => m.clearNativeHookCredentials()).catch(() => undefined);
        void import('@/services/sync').then((m) => m.stopSync()).catch(() => undefined);
        set({ status: 'anon', user: null });
      }
    }
  },

  login: async (identifier, password, totp) => {
    const user = await api<AuthUser>('/auth/login', { method: 'POST', body: { identifier, password, ...(totp ? { totp } : {}) } });
    const prev = cachedSession();
    if (prev && prev.id !== user.id) {
      void import('@/services/inbox').then((m) => m.clearNativeHookCredentials()).catch(() => undefined);
    }
    saveSession(user);
    // 換人登入：重新載入以確保切換到新使用者的資料庫與設定
    if (prev && prev.id !== user.id && get().status !== 'anon') location.replace('/');
    set({ status: 'authed', user });
    return user;
  },

  register: async (username, email, password, verificationCode, verificationToken) => {
    const prev = cachedSession();
    const user = await api<AuthUser>('/auth/register', {
      method: 'POST',
      body: {
        username,
        email,
        password,
        ...(verificationCode ? { verification_code: verificationCode } : {}),
        ...(verificationToken ? { verification_token: verificationToken } : {}),
      },
    });
    if (prev && prev.id !== user.id) {
      void import('@/services/inbox').then((m) => m.clearNativeHookCredentials()).catch(() => undefined);
    }
    saveSession(user);
    set({ status: 'authed', user });
    return user;
  },

  setupProfile: async (username, password) => {
    const user = await api<AuthUser>('/auth/setup-profile', { method: 'POST', body: { username, password } });
    saveSession(user);
    set({ user });
    return user;
  },

  logout: async (force = false) => {
    // 登出前先把尚未上傳的帳目送出；若仍有未上傳項目且未強制登出，拋錯讓 UI 確認
    const res = await import('@/services/sync').then((m) => m.flushBeforeLogout()).catch(() => ({ ok: true, remaining: 0 }));
    if (!force && res.remaining > 0) {
      throw new Error(`仍有 ${res.remaining} 筆資料尚未同步到伺服器`);
    }
    await api('/auth/logout', { method: 'POST' }).catch(() => undefined);
    void import('@/services/inbox').then((m) => m.clearNativeHookCredentials()).catch(() => undefined);
    saveSession(null);
    set({ status: 'anon', user: null });
    // 重新載入，清除記憶體中的資料與設定
    if (typeof location !== 'undefined') location.replace('/login');
  },

  changePassword: async (current, next, totp) => {
    const user = await api<AuthUser>('/auth/change-password', { method: 'POST', body: { current_password: current, new_password: next, totp: totp || undefined } });
    saveSession(user);
    set({ user });
  },
}));

// 任何 API 在刷新權杖後仍為 401：視為登出（含離線重連時權杖過期）
setUnauthorizedHandler(() => {
  const s = useAuth.getState();
  if (s.status === 'authed' || s.status === 'offline') {
    saveSession(null);
    clearAuthTokens();
    void import('@/services/inbox').then((m) => m.clearNativeHookCredentials()).catch(() => undefined);
    void import('@/services/sync').then((m) => m.stopSync()).catch(() => undefined);
    location.replace('/login?expired=1');
  }
});

// 恢復連線或回到前景時重新驗證離線模式的身分
if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    if (useAuth.getState().status === 'offline') void useAuth.getState().init();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && useAuth.getState().status === 'offline') {
      void useAuth.getState().init();
    }
  });
}
