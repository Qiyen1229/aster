/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import { fileURLToPath, URL } from 'node:url';
import pkg from './package.json';
import release from './src/release.json';
import type { Connect, Plugin } from 'vite';
import { handle, memoryCache } from './proxy/src/core';

/** 開發／預覽伺服器內建報價代理：/proxy/* → proxy/src/core.ts（與正式部署、Cloudflare Worker 版本同一份程式） */
function asterProxy(): Plugin {
  const cache = memoryCache();
  const mw: Connect.NextHandleFunction = async (req, res, next) => {
    if (!req.url?.startsWith('/proxy')) return next();
    try {
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
      const r = await handle(new Request(`http://localhost${req.url}`, { method: req.method, headers }), {
        ACCESS_TOKEN: process.env.PROXY_ACCESS_TOKEN || undefined,
      }, { ip: req.socket.remoteAddress ?? 'local', cache, basePath: '/proxy' });
      res.writeHead(r.status, Object.fromEntries(r.headers));
      res.end(Buffer.from(await r.arrayBuffer()));
    } catch (e) {
      res.writeHead(500);
      res.end(String(e));
    }
  };
  return {
    name: 'clure-quote-proxy',
    configureServer: (server) => { server.middlewares.use(mw); },
    configurePreviewServer: (server) => { server.middlewares.use(mw); },
  };
}

/** index.html 裡的 %APP_VERSION% 換成目前版本：圖標網址帶版本號，改版後瀏覽器與 iOS 一定重新下載，不會看到舊圖標 */
function htmlVersion(): Plugin {
  // order: 'pre'：要在 Vite 解析 HTML 內的資源網址之前代入，否則 %APP_VERSION% 會被當成壞掉的網址編碼而建置失敗
  return { name: 'aster-html-version', transformIndexHtml: { order: 'pre', handler: (html) => html.replaceAll('%APP_VERSION%', pkg.version) } };
}

/** 移除 VitePWA 自動注入的無版本號 manifest link，保留 index.html 內帶 ?v=%APP_VERSION% 的那一條 */
function dedupeManifestLink(): Plugin {
  return {
    name: 'aster-dedupe-manifest',
    enforce: 'post',
    generateBundle(_opts, bundle) {
      const asset = bundle['index.html'];
      if (asset && asset.type === 'asset' && typeof asset.source === 'string') {
        asset.source = asset.source.replace('<link rel="manifest" href="/manifest.webmanifest">', '');
      }
    },
  };
}

/** 建置時輸出 /release.json：舊版 App 偵測到新版本時讀它，判斷這次更新有沒有新功能（「有新功能可用」提示） */
function releaseJson(): Plugin {
  return { name: 'aster-release-json', generateBundle() { this.emitFile({ type: 'asset', fileName: 'release.json', source: JSON.stringify({ version: pkg.version, ...release }) }); } };
}

// 預覽與開發固定使用 9122 埠（見 docs/DESIGN.md A10）
export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __BUILD_TIME__: JSON.stringify(new Date().toISOString()),
  },
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  // /api 轉給本機 FastAPI（cd server && .venv/bin/uvicorn app.main:app --port 8000）
  server: { port: 9122, strictPort: true, proxy: { '/api': { target: process.env.CLURE_API_URL ?? 'http://127.0.0.1:8000', changeOrigin: false } } },
  preview: { port: 9122, strictPort: true, proxy: { '/api': { target: process.env.CLURE_API_URL ?? 'http://127.0.0.1:8000', changeOrigin: false } } },
  build: {
    target: 'es2020',
    sourcemap: false,
    rollupOptions: {
      output: {
        // 第三方套件拆成獨立 chunk：App 更新時這些檔名不變，瀏覽器與 Service Worker 不必重新下載
        manualChunks(id: string) {
          if (!id.includes('node_modules')) return undefined;
          if (/[\\/]node_modules[\\/](react|react-dom|scheduler|react-router|react-router-dom|@remix-run|use-sync-external-store|zustand)[\\/]/.test(id)) return 'vendor-react';
          if (/[\\/]node_modules[\\/](dexie|dexie-react-hooks|decimal\.js)[\\/]/.test(id)) return 'vendor-data';
          return undefined;
        },
      },
    },
  },
  plugins: [
    asterProxy(),
    htmlVersion(),
    dedupeManifestLink(),
    releaseJson(),
    react(),
    VitePWA({
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      registerType: 'prompt',
      injectRegister: false,
      includeManifestIcons: false,
      injectManifest: {
        globPatterns: ['**/*.{js,css,html,svg,png,webp,woff2}'],
        globIgnores: [
          'splash/**',
          'assets/EChart-*.js',
          'assets/jsQR-*.js',
          'assets/browser-image-compression-*.js',
          'assets/AdminPage-*.js',
          'assets/ShortcutsPage-*.js',
          'assets/AiChat-*.js',
        ],
      },
      devOptions: { enabled: false },
      manifest: {
        id: '/',
        name: 'Aster 記帳',
        short_name: 'Aster',
        description: '開源、免費的自動個人資產管理 App，支援離線記帳、投資追蹤與跨裝置同步',
        lang: 'zh-Hant-TW',
        start_url: '/?source=pwa',
        scope: '/',
        display: 'standalone',
        orientation: 'portrait',
        theme_color: '#0b0c0f',
        background_color: '#0b0c0f',
        categories: ['finance', 'productivity'],
        icons: [
          { src: `/icons/icon-192.png?v=${pkg.version}`, sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: `/icons/icon-512.png?v=${pkg.version}`, sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: `/icons/maskable-512.png?v=${pkg.version}`, sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
        shortcuts: [
          { name: '記一筆', short_name: '記帳', url: '/add?source=shortcut', icons: [{ src: '/icons/shortcut-add.png', sizes: '96x96' }] },
          { name: '搜尋帳目', short_name: '搜尋', url: '/search?source=shortcut', icons: [{ src: '/icons/icon-192.png', sizes: '192x192' }] },
          { name: '財務報表', short_name: '報表', url: '/reports?source=shortcut', icons: [{ src: '/icons/icon-192.png', sizes: '192x192' }] },
          { name: '查看投資', short_name: '投資', url: '/accounts?tab=invest&source=shortcut', icons: [{ src: '/icons/shortcut-invest.png', sizes: '96x96' }] },
        ],
      },
    }),
  ],
  test: {
    environment: 'node',
    include: ['tests/**/*.test.{ts,tsx}'],
  },
});
