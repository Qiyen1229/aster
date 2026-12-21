/**
 * App 路由與全域外框。首頁（記帳月曆）直接打包進主程式；其他頁面路由懶載入，縮短首屏時間。
 * 深層連結：/add?type=expense&amount=120&category=food&account=<id>&note=午餐&date=2026-10-10&tags=固定支出&project=日本旅行
 */
import { isDockNav } from './app/navSource';
import { Component, lazy, Suspense, useEffect, useMemo, useRef, type ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { TabBar } from './app/TabBar';
import { SideNav } from './app/SideNav';
import { useMediaQuery } from './app/hooks';
import { ActionSheetHost, PrivacyShield, SnackbarHost, UpdatePrompt } from './app/overlays';
import { WhatsNewHost } from './features/whatsnew/WhatsNew';
import HomePage from './features/home/HomePage';
import { TravelScenery } from './features/home/TravelScenery';
import { useSettings } from './stores/settings';
import { useUI, type AddMode } from './stores/ui';
import { SkeletonRows } from './ui/controls';
import { LockScreen } from './app/LockScreen';
import { installAutoLock, useLock } from './services/lock';
import { useVoice } from './services/voice';
import { useChat } from './features/home/aiChatStore';
import { ScreenContextHost } from './app/ScreenContextHost';

// 記帳面板：第一次打開時才載入，App 閒置時預先下載（不佔首屏）
const loadAddSheet = () => import('./features/add/AddSheet');
const AddSheet = lazy(() => loadAddSheet().then((m) => ({ default: m.AddSheet })));
function AddSheetHost() {
  const used = useUI((s) => s.add.seq > 0);
  useEffect(() => {
    const w = window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number };
    // 只預載最常開啟的記帳面板；其他分頁改為切換時再載入，降低 iOS 啟動期記憶體尖峰與閃退風險
    const run = () => { void loadAddSheet().catch(() => undefined); };
    if (w.requestIdleCallback) w.requestIdleCallback(run, { timeout: 3000 });
    else setTimeout(run, 2000);
  }, []);
  return used ? <Suspense fallback={null}><AddSheet /></Suspense> : null;
}

const AiChatSheet = lazy(() => import('./features/home/AiChat').then((m) => ({ default: m.AiChatSheet })));
/** AI 對話視窗：掛在最外層，靈動島長按／上滑在任何頁面都能叫出來（第一次打開才載入，之後保持掛載讓關閉動畫完整） */
function ChatHost() {
  // 打開過一次就一直保持掛載：對話是空的時候關掉，視窗才會播放完整的沉下退場動畫（以前空對話一關就被直接拔掉，看起來像瞬間消失）
  const used = useRef(false);
  const open = useChat((s) => s.open);
  if (open) used.current = true;
  return used.current ? <Suspense fallback={null}><AiChatSheet /></Suspense> : null;
}

const VoiceSheet = lazy(() => import('./features/home/VoiceSheet').then((m) => ({ default: m.VoiceSheet })));
/** 語音彈窗：第一次開啟時才載入畫面程式（引擎在 services/voice，手勢裡就能同步開始辨識） */
function VoiceHost() {
  const used = useRef(false);
  const open = useVoice((s) => s.open);
  if (open) used.current = true;
  return used.current ? <Suspense fallback={null}><VoiceSheet /></Suspense> : null;
}

import { loadAccountsPage, loadInboxPage, loadPlanPage, loadReportsPage, loadSettingsPage, prefetchCoreTabsIdle } from './app/routePrefetch';
import { SettingFocusWatcher } from './features/settings/useSettingFocus';

const LedgerPage = lazy(() => import('./features/ledger/LedgerPage'));
const AccountsPage = lazy(loadAccountsPage);
const AccountDetailPage = lazy(() => loadAccountsPage().then((m) => ({ default: m.AccountDetailPage })));
const PlanPage = lazy(loadPlanPage);
const ReportsPage = lazy(loadReportsPage);
const SettingsPage = lazy(loadSettingsPage);
const CategoriesPage = lazy(() => import('./features/settings/CategoriesPage'));
const TagsPage = lazy(() => import('./features/settings/TagsPage'));
const PinnedPage = lazy(() => import('./features/settings/PinnedPage'));
const PrivacyPage = lazy(() => import('./features/legal/LegalPages').then((m) => ({ default: m.PrivacyPage })));
const TermsPage = lazy(() => import('./features/legal/LegalPages').then((m) => ({ default: m.TermsPage })));
const SearchPage = lazy(() => import('./features/search/SearchPage'));
const Onboarding = lazy(() => import('./features/onboarding/Onboarding'));
const ProjectDetailPage = lazy(() => import('./features/plan/projects').then((m) => ({ default: m.ProjectDetailPage })));
const YearReview = lazy(() => import('./features/reports/YearReview'));
const StockDetailPage = lazy(() => import('./features/invest/StockDetailPage'));
const DividendsPage = lazy(() => import('./features/invest/DividendsPage'));
const FxPage = lazy(() => import('./features/settings/FxPage'));
const InvestSettingsPage = lazy(() => import('./features/settings/InvestSettingsPage'));
const SecurityPage = lazy(() => import('./features/settings/SecurityPage'));
const NotificationsPage = lazy(() => import('./features/settings/NotificationsPage'));
const ChannelsPage = lazy(() => import('./features/settings/ChannelsPage'));
const BackupPage = lazy(() => import('./features/settings/BackupPage'));
const ImportPage = lazy(() => import('./features/settings/ImportPage'));
const HealthPage = lazy(() => import('./features/settings/HealthPage'));
const RulesPage = lazy(() => import('./features/settings/RulesPage'));
const InvoicePage = lazy(() => import('./features/settings/InvoicePage'));
const InvoicePrizePage = lazy(() => import('./features/settings/InvoicePrizePage'));
const AiSentPage = lazy(() => import('./features/settings/AiSentPage'));
const AiPage = lazy(() => import('./features/settings/AiPage'));
const AiAssistant = lazy(() => import('./features/ai/AiAssistant'));
const CashflowPage = lazy(() => import('./features/reports/CashflowPage'));
const WidgetsPage = lazy(() => import('./features/settings/WidgetsPage'));
const SummaryPage = lazy(() => import('./features/reports/SummaryPage'));
const AdminPage = lazy(() => import('./features/admin/AdminPage'));
const InboxPage = lazy(loadInboxPage);
const RemindersPage = lazy(() => import('./features/home/RemindersSheet'));
const ShortcutsPage = lazy(() => import('./features/settings/ShortcutsPage'));
const InboxWhitelistPage = lazy(() => import('./features/settings/InboxWhitelistPage'));

/** 不顯示底部 Tab Bar 的全螢幕頁面 */
const FULLSCREEN = [/^\/onboarding/, /^\/reports\/review/, /^\/reports\/print/];

const TYPES: AddMode[] = ['expense', 'income', 'transfer', 'receivable', 'payable', 'adjust'];

/**
 * 深層連結 /add：開啟記帳面板並預填，接著把網址換回首頁
 * 參數：type、amount、category、account、note、date、tags（逗號分隔的名稱或 id，不存在會自動建立）、project（名稱或 id）
 */
function AddDeepLink() {
  const [p] = useSearchParams();
  const navigate = useNavigate();
  useEffect(() => {
    (async () => {
      const type = p.get('type') as AddMode | null;
      const date = p.get('date');
      const { db, uid } = await import('./db/schema');
      // 標籤：依名稱或 id 對應，找不到的名稱自動建立
      const tagIds: string[] = [];
      const names = (p.get('tags') ?? p.get('tag') ?? '').split(/[,，、|]/).map((x) => x.trim()).filter(Boolean);
      if (names.length) {
        const all = await db.tags.toArray();
        for (const n of names) {
          const hit = all.find((t) => t.id === n || t.name === n);
          if (hit) { if (!tagIds.includes(hit.id)) tagIds.push(hit.id); continue; }
          const now = Date.now();
          const tag = { id: uid(), name: n, color: '#0A84FF', sort: all.length + tagIds.length, createdAt: now, updatedAt: now };
          await db.tags.add(tag);
          all.push(tag);
          tagIds.push(tag.id);
        }
      }
      const pq = p.get('project')?.trim();
      const project = pq ? (await db.projects.toArray()).find((x) => x.id === pq || x.name === pq) : undefined;
      if (pq && !project) useUI.getState().showSnack({ text: `找不到專案「${pq}」` });
      useUI.getState().openAdd({
        mode: type && TYPES.includes(type) ? type : undefined,
        amount: p.get('amount')?.replace(/[^0-9.+\-*/]/g, '') || undefined,
        categoryId: p.get('category') ?? undefined,
        accountId: p.get('account') ?? undefined,
        note: p.get('note') ?? undefined,
        date: date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : undefined,
        tagIds: tagIds.length ? tagIds : undefined,
        projectId: project?.id,
        quickText: p.get('text')?.slice(0, 300) || undefined,
      });
      navigate('/', { replace: true });
    })();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return <HomePage />;
}

function useShortcuts() {
  const navigate = useNavigate();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (useLock.getState().locked) return; // 鎖定時數字鍵是在輸入 PIN，不能同時操作底下的畫面
      const el = e.target as HTMLElement;
      const typing = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); navigate('/search'); return; }
      if (typing || e.metaKey || e.ctrlKey || e.altKey || useUI.getState().add.open) return;
      const map: Record<string, () => void> = {
        n: () => useUI.getState().openAdd(),
        '/': () => navigate('/search'),
        '1': () => navigate('/accounts'),
        '2': () => navigate('/plan'),
        '3': () => navigate('/'),
        '4': () => navigate('/reports'),
        '5': () => navigate('/settings'),
        l: () => navigate('/ledger'),
      };
      const fn = map[e.key.toLowerCase()];
      if (fn) { e.preventDefault(); fn(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [navigate]);
}

/** Tab 順序（帳戶｜專案｜記帳｜報表｜設定），決定切換分頁時的滑入方向 */
const TAB_ROOTS = ['/accounts', '/plan', '/', '/reports', '/settings'];
function tabIndex(path: string): number {
  if (path === '/' || path.startsWith('/ledger') || path.startsWith('/search')) return 2;
  return TAB_ROOTS.findIndex((r) => r !== '/' && (path === r || path.startsWith(`${r}/`) || path.startsWith(`${r}?`)));
}
const depth = (path: string) => path.split('/').filter(Boolean).length;

/**
 * 頁面轉場方向：
 * - 切換底部分頁：往右邊的分頁 → 從右滑入；往左 → 從左滑入
 * - 進入下一層（例如 設定 → 分類）→ 從右滑入；返回上一層 → 從左滑入
 * - 其他 → 淡入上移
 */
function useNavDirection(pathname: string): { dir: 'right' | 'left' | 'up'; dock: boolean } {
  // 同一個路徑重算（開發模式 StrictMode 會把 useMemo 跑兩次）要回傳同一個結果，否則第二次會變成 'up' 而吃掉轉場
  const last = useRef<{ path: string; dir: 'right' | 'left' | 'up'; dock: boolean }>({ path: pathname, dir: 'up', dock: false });
  return useMemo(() => {
    if (last.current.path === pathname) return last.current;
    const from = last.current.path;
    const df = depth(from), dt = depth(pathname);
    let dir: 'right' | 'left' | 'up' = 'up';
    if (df <= 1 && dt <= 1) {
      const a = tabIndex(from), b = tabIndex(pathname);
      if (a >= 0 && b >= 0 && a !== b) dir = b > a ? 'right' : 'left';
    } else if (dt > df) dir = 'right';
    else if (dt < df) dir = 'left';
    last.current = { path: pathname, dir, dock: isDockNav() };
    return last.current;
  }, [pathname]);
}

class RouteErrorBoundary extends Component<{ children: ReactNode }, { hasError: boolean }> {
  state = { hasError: false };
  static getDerivedStateFromError() { return { hasError: true }; }
  componentDidCatch(err: Error) { console.error('Route error:', err); }
  render() {
    if (this.state.hasError) {
      return (
        <main className="page" style={{ padding: 24, textAlign: 'center' }}>
          <div className="card warn">
            <h3 style={{ margin: '0 0 8px' }}>頁面載入異常</h3>
            <p className="muted" style={{ fontSize: '0.9rem', marginBottom: 16 }}>可能剛套用新版更新，請重新整理頁面以取得最新元件。</p>
            <button className="btn" onClick={() => window.location.reload()}>重新整理</button>
          </div>
        </main>
      );
    }
    return this.props.children;
  }
}

/**
 * 換頁後 .page 的進場動畫是「從透明淡入」。偶爾（例如剛從全螢幕的年度回顧返回）瀏覽器沒有如期開始這個動畫，
 * 新頁面就會停在透明＝整頁黑掉。這裡在換頁後 0.32 秒（動畫長 0.28 秒）檢查一次，還是透明就直接把動畫跳到結尾，讓畫面一定顯示出來。
 */
function usePageStallGuard(pathname: string) {
  useEffect(() => {
    const t = window.setTimeout(() => {
      const pg = document.querySelector<HTMLElement>('main.page, .app > .page');
      if (!pg || Number(getComputedStyle(pg).opacity) > 0.05) return;
      pg.getAnimations().forEach((a) => { try { a.finish(); } catch { /* 已結束 */ } });
      pg.style.opacity = '1';
      pg.style.transform = 'none';
      window.setTimeout(() => { pg.style.opacity = ''; pg.style.transform = ''; }, 400);
    }, 320);
    return () => window.clearTimeout(t);
  }, [pathname]);
}

export default function App() {
  const onboarded = useSettings((s) => s.onboarded);
  const travelModeProjectId = useSettings((s) => s.travelModeProjectId);
  const location = useLocation();
  const navigate = useNavigate();
  useShortcuts();
  const locked = useLock((s) => s.locked);
  const desktop = useMediaQuery('(min-width: 1024px)');
  const isOnboarding = location.pathname === '/onboarding';
  const fullscreen = FULLSCREEN.some((r) => r.test(location.pathname));
  const nav = useNavDirection(location.pathname);

  // 通知點擊跳轉：Web SW postMessage、Cache API（iOS PWA 休眠喚醒補救）與原生 Capacitor 通知點擊皆導向指定頁（如 /inbox）
  useEffect(() => {
    const NAV_CACHE = 'aster-nav';
    const NAV_KEY = '/__pending_nav';
    const seenNavIds = new Set<string>();
    const go = (raw?: string, navId?: string) => {
      if (!raw || typeof raw !== 'string') return;
      if (navId) {
        if (seenNavIds.has(navId)) return;
        seenNavIds.add(navId);
        if (seenNavIds.size > 32) seenNavIds.delete(seenNavIds.values().next().value!);
      }
      const path = raw.startsWith('/') ? raw : '/';
      if (path === '/inbox' || path.startsWith('/inbox?')) {
        void loadInboxPage?.();
      }
      navigate(path);
      if (path === '/inbox' || path.startsWith('/inbox?')) {
        window.dispatchEvent(new CustomEvent('aster:inbox-refresh'));
      }
    };
    const clearPendingNav = async () => {
      if (typeof caches === 'undefined') return;
      await caches.open(NAV_CACHE).then((c) => c.delete(NAV_KEY)).catch(() => undefined);
    };
    const consumePendingNav = async () => {
      if (typeof caches === 'undefined') return;
      try {
        const cache = await caches.open(NAV_CACHE);
        const res = await cache.match(NAV_KEY);
        if (!res) return;
        await cache.delete(NAV_KEY);
        const data = (await res.json()) as { url?: string; ts?: number };
        if (typeof data?.url === 'string' && typeof data?.ts === 'number' && Date.now() - data.ts < 120_000) {
          go(data.url);
        }
      } catch {
        // 忽略快取讀取失敗
      }
    };
    const onSwMsg = (e: MessageEvent) => {
      const d = e.data as { type?: string; url?: string; navId?: string } | undefined;
      if (d?.type === 'aster:navigate') {
        void clearPendingNav();
        go(d.url, d.navId);
      }
    };
    const onGoto = (e: Event) => {
      const path = (e as CustomEvent<string>).detail;
      if (typeof path === 'string') go(path);
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') void consumePendingNav();
    };
    const onFocusOrShow = () => { void consumePendingNav(); };

    void consumePendingNav();
    if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('message', onSwMsg);
    window.addEventListener('aster:goto', onGoto);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onFocusOrShow);
    window.addEventListener('pageshow', onFocusOrShow);

    const cleanups: (() => void)[] = [];
    void import('@capacitor/core').then(({ Capacitor }) => {
      if (!Capacitor.isNativePlatform()) return;
      void import('@capacitor/local-notifications').then(({ LocalNotifications }) =>
        LocalNotifications.addListener('localNotificationActionPerformed', (ev) => {
          const u = (ev.notification.extra as { url?: string } | undefined)?.url;
          if (u) go(u);
        }),
      ).then((h) => cleanups.push(() => void h.remove())).catch(() => undefined);
      void import('@capacitor/push-notifications').then(({ PushNotifications }) =>
        PushNotifications.addListener('pushNotificationActionPerformed', (ev) => {
          const u = (ev.notification.data as { url?: string } | undefined)?.url;
          if (u) go(u);
        }),
      ).then((h) => cleanups.push(() => void h.remove())).catch(() => undefined);
    }).catch(() => undefined);

    return () => {
      if ('serviceWorker' in navigator) navigator.serviceWorker.removeEventListener('message', onSwMsg);
      window.removeEventListener('aster:goto', onGoto);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onFocusOrShow);
      window.removeEventListener('pageshow', onFocusOrShow);
      cleanups.forEach((fn) => fn());
    };
  }, [navigate]);

  // html.is-desktop：Sheet 等 portal 到 body 的浮層也要知道現在是寬屏（置中對話框而非底部抽屜）
  useEffect(() => {
    document.documentElement.classList.toggle('is-desktop', desktop);
  }, [desktop]);

  // 開啟 App 時的補算任務與前景循環（動態載入，不影響首屏），並於閒置時預載核心分頁
  useEffect(() => {
    if (!onboarded) return;
    let stop: (() => void) | undefined;
    const stopPrefetch = prefetchCoreTabsIdle();
    const initialPath = typeof window !== 'undefined' ? window.location.pathname : '/';
    const onInboxEntry = initialPath === '/inbox' || initialPath.startsWith('/inbox?');
    const delayMs = onInboxEntry ? 0 : 800;
    const t = setTimeout(() => {
      void import('./services/startup').then((m) => { void m.runStartupTasks({ prioritizeInbox: onInboxEntry }); stop = m.startAutoRefresh(); });
    }, delayMs);
    return () => { clearTimeout(t); stop?.(); stopPrefetch(); };
  }, [onboarded]);
  useEffect(() => installAutoLock(), []);
  usePageStallGuard(location.pathname);

  if (!onboarded && !isOnboarding) return <Navigate to="/onboarding" replace />;

  return (
    <div className={`app${desktop ? ' desktop' : ''}`} data-nav={nav.dir} data-dock={nav.dock ? '1' : undefined}>
      {/* 鎖定時整個主畫面（頁面、導覽列、各種面板與提示）都不渲染：DOM 裡沒有任何餘額或帳目，Tab 鍵也移不進去 */}
      {!locked && (<>
      <SettingFocusWatcher />
      {travelModeProjectId && <TravelScenery />}
      <RouteErrorBoundary>
        <Suspense fallback={<main className="page"><SkeletonRows n={5} /></main>}>
          <Routes>
            <Route path="/" element={<HomePage />} />
            <Route path="/add" element={<AddDeepLink />} />
            <Route path="/ledger" element={<LedgerPage />} />
            <Route path="/accounts" element={<AccountsPage />} />
            <Route path="/accounts/:id" element={<AccountDetailPage />} />
            <Route path="/plan" element={<PlanPage />} />
            <Route path="/reports" element={<ReportsPage />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="/settings/categories" element={<CategoriesPage />} />
            <Route path="/settings/tags" element={<TagsPage />} />
            <Route path="/settings/pinned" element={<PinnedPage />} />
            <Route path="/privacy" element={<PrivacyPage />} />
            <Route path="/terms" element={<TermsPage />} />
            <Route path="/search" element={<SearchPage />} />
            <Route path="/onboarding" element={<Onboarding />} />
            <Route path="/plan/projects/:id" element={<ProjectDetailPage />} />
            <Route path="/reports/review/:year" element={<YearReview />} />
            <Route path="/reports/cashflow" element={<CashflowPage />} />
            <Route path="/reports/summary" element={<SummaryPage />} />
            <Route path="/invest/stock/:id" element={<StockDetailPage />} />
            <Route path="/invest/dividends" element={<DividendsPage />} />
            <Route path="/invest" element={<Navigate to="/accounts?tab=invest" replace />} />
            <Route path="/settings/fx" element={<FxPage />} />
            <Route path="/settings/invest" element={<InvestSettingsPage />} />
            <Route path="/settings/security" element={<SecurityPage />} />
            <Route path="/settings/notifications" element={<NotificationsPage />} />
            <Route path="/settings/channels" element={<ChannelsPage />} />
            <Route path="/settings/backup" element={<BackupPage />} />
            <Route path="/settings/import" element={<ImportPage />} />
            <Route path="/settings/health" element={<HealthPage />} />
            <Route path="/settings/widgets" element={<WidgetsPage />} />
            <Route path="/settings/rules" element={<RulesPage />} />
            <Route path="/settings/invoice" element={<InvoicePage />} />
            <Route path="/settings/invoice/prize" element={<InvoicePrizePage />} />
            <Route path="/settings/ai" element={<AiPage />} />
            <Route path="/settings/ai/sent" element={<AiSentPage />} />
            <Route path="/settings/shortcuts" element={<ShortcutsPage />} />
            <Route path="/settings/inbox-whitelist" element={<InboxWhitelistPage />} />
            <Route path="/ai" element={<AiAssistant />} />
            <Route path="/inbox" element={<InboxPage />} />
            <Route path="/reminders" element={<RemindersPage />} />
            <Route path="/insights" element={<Navigate to="/ai" replace />} />
            <Route path="/admin/*" element={<AdminPage />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </Suspense>
      </RouteErrorBoundary>
      {/* 全螢幕頁面（年度回顧、列印、導覽）只是隱藏導覽列、不卸載：返回時不必重新建立玻璃導覽列（backdrop-filter 圖層） */}
      {desktop ? <SideNav hidden={fullscreen} /> : <TabBar hidden={fullscreen} />}
      <AddSheetHost />
      <VoiceHost />
      <ChatHost />
      <ScreenContextHost />
      <ActionSheetHost />
      <SnackbarHost />
      <WhatsNewHost />
      </>)}
      <UpdatePrompt locked={locked} />
      <PrivacyShield />
      <LockScreen />
    </div>
  );
}
