/**
 * 主要分頁動態載入與預載：
 * - 在啟動閒置時預先下載 4 個核心分頁（帳戶、專案、報表、設定），避免首次切換時出現 Suspense 骨架閃爍
 * - 在手指按下導覽列瞬間觸發對應分頁預載，減少切換當下主執行緒解析卡頓
 */
export const loadAccountsPage = () => import('../features/accounts/AccountsPage');
export const loadPlanPage = () => import('../features/plan/PlanPage');
export const loadReportsPage = () => import('../features/reports/ReportsPage');
export const loadSettingsPage = () => import('../features/settings/SettingsPage');
export const loadInboxPage = () => import('../features/inbox/InboxPage');

const TAB_LOADERS: Record<string, () => Promise<unknown>> = {
  '/accounts': loadAccountsPage,
  '/plan': loadPlanPage,
  '/reports': loadReportsPage,
  '/settings': loadSettingsPage,
  '/inbox': loadInboxPage,
};

const prefetched = new Set<string>();

export function prefetchTab(path: string): void {
  if (prefetched.has(path)) return;
  const loader = TAB_LOADERS[path];
  if (!loader) return;
  prefetched.add(path);
  void loader().catch(() => { prefetched.delete(path); });
}

export function prefetchCoreTabsIdle(): () => void {
  const w = window as Window & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    cancelIdleCallback?: (id: number) => void;
  };
  let cancelled = false;
  const run = () => {
    if (cancelled) return;
    for (const path of Object.keys(TAB_LOADERS)) prefetchTab(path);
  };
  if (w.requestIdleCallback) {
    const id = w.requestIdleCallback(run, { timeout: 3500 });
    return () => { cancelled = true; w.cancelIdleCallback?.(id); };
  }
  const id = window.setTimeout(run, 1800);
  return () => { cancelled = true; window.clearTimeout(id); };
}
