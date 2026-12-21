/// <reference lib="webworker" />
/**
 * Service Worker（Workbox injectManifest）
 * - 預快取所有建置產物 → 完整離線可用
 * - SPA 導覽一律回傳快取的 index.html
 * - 不自動 skipWaiting：由前端顯示「有新版本，點擊更新」，使用者同意後才切換，避免資料寫到一半被換版
 * - 匯率等外部 API 採 NetworkFirst，離線時使用最後一次結果
 * - 背景推播（push）：顯示伺服器排定的提醒；點擊通知開啟對應頁面（notificationclick）
 */
import { clientsClaim } from 'workbox-core';
import { cleanupOutdatedCaches, createHandlerBoundToURL, precacheAndRoute } from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import { CacheFirst, NetworkFirst, StaleWhileRevalidate } from 'workbox-strategies';
import { ExpirationPlugin } from 'workbox-expiration';
import { processPushNotification } from './services/pushDedupe';

declare const self: ServiceWorkerGlobalScope & { __WB_MANIFEST: Array<{ url: string; revision: string | null }> };

precacheAndRoute(self.__WB_MANIFEST);
cleanupOutdatedCaches();
clientsClaim();

registerRoute(new NavigationRoute(createHandlerBoundToURL('/index.html'), { denylist: [/^\/proxy\//, /^\/api\//, /^\/shortcuts\//] }));

registerRoute(
  ({ url }) => url.hostname === 'open.er-api.com' || url.pathname.includes('/currency-api'),
  new NetworkFirst({ cacheName: 'fx', networkTimeoutSeconds: 6, plugins: [new ExpirationPlugin({ maxEntries: 20, maxAgeSeconds: 7 * 86400 })] }),
);

registerRoute(
  ({ url, request }) =>
    url.origin === self.location.origin &&
    url.pathname.startsWith('/assets/') &&
    (request.destination === 'script' || request.destination === 'style'),
  new CacheFirst({
    cacheName: 'lazy-chunks',
    plugins: [new ExpirationPlugin({ maxEntries: 60, maxAgeSeconds: 30 * 86400 })],
  }),
);

registerRoute(
  ({ request }) => request.destination === 'image' && request.url.startsWith(self.location.origin),
  new StaleWhileRevalidate({ cacheName: 'images', plugins: [new ExpirationPlugin({ maxEntries: 60 })] }),
);

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') {
    const p = self.skipWaiting();
    if (typeof event.waitUntil === 'function') event.waitUntil(p);
    else void p;
  }
});

self.addEventListener('push', (event) => {
  let msg: { title?: string; body?: string; url?: string; tag?: string; db?: string } = {};
  try { msg = event.data?.json() ?? {}; } catch { msg = { body: event.data?.text() }; }
  event.waitUntil(processPushNotification(msg, (t, opt) => self.registration.showNotification(t, opt), msg.db));
});

const NAV_CACHE = 'aster-nav';
const NAV_KEY = '/__pending_nav';

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const rawUrl = (event.notification.data as { url?: string } | undefined)?.url ?? '/';
  const parsed = new URL(rawUrl, self.location.origin);
  const sameOrigin = parsed.origin === self.location.origin;
  const targetUrl = sameOrigin ? parsed.href : self.location.origin + '/';
  const targetPath = sameOrigin ? (parsed.pathname + parsed.search + parsed.hash) : '/';
  event.waitUntil((async () => {
    // 先把目標路徑寫入 Cache API（iOS Safari PWA 在背景休眠時常拒絕 wc.navigate 並遺失早於 focus 的 postMessage）
    await caches.open(NAV_CACHE).then((c) =>
      c.put(
        NAV_KEY,
        new Response(JSON.stringify({ url: targetPath, ts: Date.now() }), {
          headers: { 'content-type': 'application/json' },
        }),
      ),
    ).catch(() => undefined);

    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of list) {
      if ('focus' in c) {
        const wc = c as WindowClient;
        const navId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        // 先 focus 喚醒 WebView，再送帶 navId 的 postMessage（並於 250ms 後補送同一 navId，前端會依 navId 去重）
        await wc.focus().catch(() => undefined);
        wc.postMessage({ type: 'aster:navigate', url: targetPath, navId });
        await new Promise<void>((resolve) => {
          setTimeout(() => {
            try { wc.postMessage({ type: 'aster:navigate', url: targetPath, navId }); } catch { /* 忽略 */ }
            resolve();
          }, 250);
        });
        return wc;
      }
    }
    return self.clients.openWindow(targetUrl);
  })());
});
