// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const apiMocks = vi.hoisted(() => ({
  api: vi.fn(),
  clearAuthTokens: vi.fn(),
  clearNativeHookCredentials: vi.fn(async () => undefined),
  stopSync: vi.fn(),
  saveImageAttachment: vi.fn(),
  discardAttachments: vi.fn(async () => undefined),
}));

vi.mock('@/services/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/api')>();
  return {
    ...actual,
    api: apiMocks.api,
    clearAuthTokens: apiMocks.clearAuthTokens,
  };
});

vi.mock('@/services/inbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/inbox')>();
  return {
    ...actual,
    clearNativeHookCredentials: apiMocks.clearNativeHookCredentials,
  };
});

vi.mock('@/services/sync', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/sync')>();
  return {
    ...actual,
    stopSync: apiMocks.stopSync,
  };
});

vi.mock('@/services/attachments', () => ({
  saveImageAttachment: apiMocks.saveImageAttachment,
  discardAttachments: apiMocks.discardAttachments,
  compressForAi: vi.fn(),
}));

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, String(value)); },
    removeItem: (key: string) => { map.delete(key); },
    clear: () => map.clear(),
    key: (index: number) => [...map.keys()][index] ?? null,
    get length() { return map.size; },
  };
}

describe('Batch 1 UI 修復驗證 (UI-1, UI-2, UI-4, UI-12)', () => {
  beforeAll(() => {
    vi.stubGlobal('localStorage', createMemoryStorage());
    vi.stubGlobal('sessionStorage', createMemoryStorage());
    window.matchMedia = vi.fn(() => ({
      matches: false,
      media: '',
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia;
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  describe('UI-1 預算健康語義色獨立於 cfFollow / upColor', () => {
    it('app.css 定義獨立於漲跌色的 .success 與 .danger，且預算與首頁元件改用該語義色', () => {
      const css = readFileSync(join(process.cwd(), 'src/theme/app.css'), 'utf8');
      expect(css).toContain('.success { color: var(--success); }');
      expect(css).toContain('.danger { color: var(--danger); }');

      const budgetsSrc = readFileSync(join(process.cwd(), 'src/features/plan/budgets.tsx'), 'utf8');
      expect(budgetsSrc).not.toContain('tone={s.remaining < 0 ? \'cf-out\' : \'none\'}');
      expect(budgetsSrc).not.toContain('minor={s.todayLeft} currency={b.currency} tone="cf-net"');
      expect(budgetsSrc).toContain("className={s.remaining < 0 ? 'danger' : ''}");
      expect(budgetsSrc).toContain("className={s.todayLeft > 0 ? 'success' : s.todayLeft < 0 ? 'danger' : ''}");

      const heroSrc = readFileSync(join(process.cwd(), 'src/features/home/HomeHero.tsx'), 'utf8');
      expect(heroSrc).not.toContain('今日還可花 <Amount minor={data.left} currency={base} tone="cf-net"');
      expect(heroSrc).toContain("className={data.left > 0 ? 'success' : data.left < 0 ? 'danger' : ''}");

      const widgetsSrc = readFileSync(join(process.cwd(), 'src/features/home/Widgets.tsx'), 'utf8');
      expect(widgetsSrc).not.toContain('minor={b.status.todayLeft} currency={b.budget.currency} tone="cf-net"');
      expect(widgetsSrc).toContain("className={b.status.todayLeft > 0 ? 'success' : b.status.todayLeft < 0 ? 'danger' : ''}");
    });

    it('HomeHero 的今日還可花在 data-cf-follow=1 + upColor=red 下仍輸出 success/danger 語義 class', async () => {
      const { db } = await import('@/db/schema');
      const { DEFAULT_SETTINGS } = await import('@/db/repo/settings');
      const { useSettings } = await import('@/stores/settings');
      const { todayKey } = await import('@/domain/period');
      const { HomeHero } = await import('@/features/home/HomeHero');

      await db.delete();
      await db.open();
      useSettings.setState({ ...DEFAULT_SETTINGS, baseCurrency: 'TWD', monthStartDay: 1, upColor: 'red', cashflowFollowUpDown: true } as never);
      document.documentElement.dataset.updown = 'red';
      document.documentElement.dataset.cfFollow = '1';

      const today = todayKey();
      await db.budgets.add({
        id: 'b-total',
        name: '每月總預算',
        periodType: 'month',
        startDate: today.slice(0, 8) + '01',
        amountMinor: 3000000,
        currency: 'TWD',
        categoryId: '',
        projectId: '',
        rollover: false,
        alertPercents: [80],
        active: 1,
        createdAt: 1,
        updatedAt: 1,
      });

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root: Root = createRoot(container);
      await act(async () => {
        root.render(React.createElement(HomeHero, { selected: today }));
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 40));
      });
      const amtEl = container.querySelector('.hero-sub .amount');
      expect(amtEl).not.toBeNull();
      expect(amtEl?.classList.contains('success')).toBe(true);
      expect(amtEl?.classList.contains('cf-net-pos')).toBe(false);

      await act(async () => {
        root.unmount();
      });
      delete document.documentElement.dataset.updown;
      delete document.documentElement.dataset.cfFollow;
    });
  });

  describe('UI-2 useAuth.init 僅在明確 401 時登出與清除憑證', () => {
    const cachedUser = { id: 7, username: 'alice', email: 'a@example.com', role: 'user' as const };

    it.each([
      { label: '429 Too Many Requests', err: () => new Error('placeholder'), status: 429 },
      { label: '500 Internal Server Error', err: () => new Error('placeholder'), status: 500 },
      { label: '503 Service Unavailable', err: () => new Error('placeholder'), status: 503 },
      { label: 'unknown runtime Error', err: () => new TypeError('unexpected'), status: null },
    ])('$label 且有快取登入時進入 offline 並保留 session / tokens / native hook', async ({ status, err }) => {
      const { ApiError } = await import('@/services/api');
      const { useAuth } = await import('@/stores/auth');
      localStorage.setItem('clure.session', JSON.stringify(cachedUser));
      useAuth.setState({ status: 'loading', user: null });
      apiMocks.api.mockRejectedValueOnce(status !== null ? new ApiError(status, `err-${status}`) : err());

      await useAuth.getState().init();
      await Promise.resolve();

      expect(useAuth.getState().status).toBe('offline');
      expect(useAuth.getState().user?.id).toBe(7);
      expect(localStorage.getItem('clure.session')).not.toBeNull();
      expect(apiMocks.clearAuthTokens).not.toHaveBeenCalled();
      expect(apiMocks.clearNativeHookCredentials).not.toHaveBeenCalled();
      expect(apiMocks.stopSync).not.toHaveBeenCalled();
    });

    it('無快取登入且發生 500 時進入 unreachable', async () => {
      const { ApiError } = await import('@/services/api');
      const { useAuth } = await import('@/stores/auth');
      useAuth.setState({ status: 'loading', user: null });
      apiMocks.api.mockRejectedValueOnce(new ApiError(500, 'server error'));

      await useAuth.getState().init();
      expect(useAuth.getState().status).toBe('unreachable');
      expect(useAuth.getState().user).toBeNull();
      expect(apiMocks.clearAuthTokens).not.toHaveBeenCalled();
    });

    it('明確 401 時清除 session、tokens、native hook 並停止 sync', async () => {
      const { ApiError } = await import('@/services/api');
      const { useAuth } = await import('@/stores/auth');
      localStorage.setItem('clure.session', JSON.stringify(cachedUser));
      useAuth.setState({ status: 'authed', user: { ...cachedUser, must_change_password: false, created_at: '', last_login_at: null } });
      apiMocks.api.mockRejectedValueOnce(new ApiError(401, 'unauthorized'));

      await useAuth.getState().init();
      await vi.dynamicImportSettled();

      expect(useAuth.getState().status).toBe('anon');
      expect(useAuth.getState().user).toBeNull();
      expect(localStorage.getItem('clure.session')).toBeNull();
      expect(apiMocks.clearAuthTokens).toHaveBeenCalledTimes(1);
      expect(apiMocks.clearNativeHookCredentials).toHaveBeenCalledTimes(1);
      expect(apiMocks.stopSync).toHaveBeenCalledTimes(1);
    });
  });

  describe('UI-4 AddSheet Object URL 回收與未儲存附件丟棄', () => {
    it('移除照片會 revoke URL 並呼叫 discardAttachments，檢視器關閉與卸載都會回收所有追蹤的 URL', async () => {
      let seq = 0;
      const origCreate = URL.createObjectURL;
      const origRevoke = URL.revokeObjectURL;
      const createSpy = vi.fn(() => `blob:mock-${++seq}`);
      const revokeSpy = vi.fn();
      URL.createObjectURL = createSpy;
      URL.revokeObjectURL = revokeSpy;

      const { db } = await import('@/db/schema');
      await db.delete();
      await db.open();
      await db.accounts.add({ id: 'acc-1', name: '現金', type: 'cash', currency: 'TWD', icon: 'wallet', color: '#000', balanceMinor: 0, initialBalanceMinor: 0, includeInNetWorth: true, isLiability: false, sort: 0, archived: 0, createdAt: 1, updatedAt: 1 });
      await db.categories.add({ id: 'exp-food', name: '飲食', kind: 'expense', parentId: '', icon: 'food', color: '#f00', sort: 0, archived: 0, createdAt: 1, updatedAt: 1 });

      const thumbBlob = new Blob(['t'], { type: 'image/jpeg' });
      const fullBlob = new Blob(['f'], { type: 'image/jpeg' });
      apiMocks.saveImageAttachment
        .mockResolvedValueOnce({ id: 'att-1', transactionId: '', blob: fullBlob, thumb: thumbBlob, mime: 'image/jpeg', width: 10, height: 10, createdAt: 1 })
        .mockResolvedValueOnce({ id: 'att-2', transactionId: '', blob: fullBlob, thumb: thumbBlob, mime: 'image/jpeg', width: 10, height: 10, createdAt: 2 });
      await db.attachments.add({ id: 'att-2', transactionId: '', blob: fullBlob, thumb: thumbBlob, mime: 'image/jpeg', width: 10, height: 10, createdAt: 2 });

      const { useUI } = await import('@/stores/ui');
      const { AddSheet } = await import('@/features/add/AddSheet');
      const { ConfirmHost } = await import('@/app/overlays');

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      await act(async () => {
        useUI.setState({ add: { open: true, seq: 1 } });
        root.render(React.createElement(React.Fragment, null, React.createElement(AddSheet), React.createElement(ConfirmHost)));
        await new Promise((r) => setTimeout(r, 20));
      });

      const moreBtn = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.includes('進階'));
      expect(moreBtn).toBeDefined();
      await act(async () => {
        moreBtn!.click();
      });

      const fileInput = document.body.querySelector('input[type="file"]') as HTMLInputElement;
      expect(fileInput).not.toBeNull();
      const f1 = new File(['1'], 'a.jpg', { type: 'image/jpeg' });
      const f2 = new File(['2'], 'b.jpg', { type: 'image/jpeg' });
      Object.defineProperty(fileInput, 'files', { configurable: true, value: [f1, f2] });

      await act(async () => {
        fileInput.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 20));
      });

      expect(createSpy).toHaveBeenCalledTimes(2); // blob:mock-1, blob:mock-2

      // 點擊第一張縮圖的移除按鈕 → revoke mock-1 並 discardAttachments(['att-1'])
      const removeBtns = Array.from(document.body.querySelectorAll('button[aria-label="移除照片"]')) as HTMLButtonElement[];
      expect(removeBtns.length).toBe(2);
      await act(async () => {
        removeBtns[0].click();
      });
      expect(revokeSpy).toHaveBeenCalledWith('blob:mock-1');
      expect(apiMocks.discardAttachments).toHaveBeenCalledWith(['att-1']);

      // 點擊第二張縮圖開檢視器 → 建立 blob:mock-3
      const img = document.body.querySelector('.thumb img') as HTMLImageElement;
      await act(async () => {
        img.click();
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(createSpy).toHaveBeenCalledTimes(3);

      // 關閉檢視器 → 立即 revoke blob:mock-3
      const viewerClose = document.body.querySelector('.sheet button[aria-label="關閉"]') as HTMLButtonElement | null;
      if (viewerClose) {
        await act(async () => {
          viewerClose.click();
        });
        expect(revokeSpy).toHaveBeenCalledWith('blob:mock-3');
      }

      // 卸載 AddSheet → 應回收尚未回收的 mock-2（與若檢視器未關則含 mock-3），並丟棄未儲存的 att-2
      await act(async () => {
        root.unmount();
      });
      expect(revokeSpy).toHaveBeenCalledWith('blob:mock-2');
      expect(revokeSpy).toHaveBeenCalledWith('blob:mock-3');
      expect(apiMocks.discardAttachments).toHaveBeenCalledWith(['att-2']);
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    });
  });

  describe('UI-12 vite:preloadError 重載冷卻保護', () => {
    it('30 秒內最多重載一次，超過 30 秒後才允許再次重載，且 sessionStorage 例外時不重載', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-21T12:00:00Z'));

      const reloadMock = vi.fn();
      const origLocation = window.location;
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: { ...origLocation, reload: reloadMock },
      });

      const rootEl = document.createElement('div');
      rootEl.id = 'root';
      document.body.appendChild(rootEl);

      vi.doMock('react-dom/client', () => ({
        default: { createRoot: () => ({ render: vi.fn(), unmount: vi.fn() }) },
        createRoot: () => ({ render: vi.fn(), unmount: vi.fn() }),
      }));

      const { handlePreloadError } = await import('@/main');

      const ev1 = new Event('vite:preloadError', { cancelable: true });
      expect(handlePreloadError(ev1)).toBe(true);
      expect(ev1.defaultPrevented).toBe(true);
      expect(reloadMock).toHaveBeenCalledTimes(1);

      // 5 秒後再次失敗：被 30 秒冷卻攔截，不重載且不 preventDefault
      vi.advanceTimersByTime(5_000);
      const ev2 = new Event('vite:preloadError', { cancelable: true });
      expect(handlePreloadError(ev2)).toBe(false);
      expect(ev2.defaultPrevented).toBe(false);
      expect(reloadMock).toHaveBeenCalledTimes(1);

      // 滿 30 秒後：允許再次重載
      vi.advanceTimersByTime(25_000);
      const ev3 = new Event('vite:preloadError', { cancelable: true });
      expect(handlePreloadError(ev3)).toBe(true);
      expect(ev3.defaultPrevented).toBe(true);
      expect(reloadMock).toHaveBeenCalledTimes(2);

      // sessionStorage 丟例外：不拋錯、不重載
      vi.spyOn(window.sessionStorage, 'getItem').mockImplementation(() => { throw new Error('SecurityError'); });
      const ev4 = new Event('vite:preloadError', { cancelable: true });
      expect(handlePreloadError(ev4)).toBe(false);
      expect(reloadMock).toHaveBeenCalledTimes(2);

      Object.defineProperty(window, 'location', { configurable: true, value: origLocation });
      vi.doUnmock('react-dom/client');
    });
  });
});
