/**
 * App 啟動時的資料初始化：建立預設分類、要求持久化儲存、背景任務（匯率…）。
 * 其餘「開啟 App 時補算」任務見 services/startup.ts（首屏後動態載入）。
 */
import { db } from './schema';
import { markBaseline } from './sync-tracking';
import { buildDefaultCategories } from './seed/categories';
import { loadSettings } from './repo/settings';
import { deleteOrArchiveCategory, ensureOtherSubcategories } from './repo/categories';

export async function bootstrap() {
  await db.open();
  // 快速路徑：已完成初始化且分類表非空時，跳過讀寫交易以免啟動期與同步搶鎖
  const [booted, familyCleaned, catCount] = await Promise.all([
    db.meta.get('seed:inc-salary-pocket'),
    db.meta.get('migrate:remove-exp-family'),
    db.categories.count(),
  ]);
  if (booted && familyCleaned && catCount > 0) {
    try {
      if (navigator.storage?.persist && !(await navigator.storage.persisted())) void navigator.storage.persist().catch(() => undefined);
    } catch { /* 不支援則略過 */ }
    return loadSettings();
  }
  // 預設分類：全新資料庫才建立全部；之後只補上程式需要的系統分類（避免使用者刪掉的預設分類又跑回來，
  // 也避免新裝置的預設值經同步覆蓋其他裝置的修改）
  let isFresh = false;
  await db.transaction('rw', db.categories, db.meta, async (tx) => {
    markBaseline(tx);
    const existing = new Set(await db.categories.toCollection().primaryKeys());
    isFresh = existing.size === 0;
    const defaults = buildDefaultCategories();
    const pocketSeeded = !!(await db.meta.get('seed:inc-salary-pocket'));
    const missing = isFresh
      ? defaults
      : defaults.filter((c) => c.id.startsWith('sys-') && !existing.has(c.id));
    if (!isFresh && !pocketSeeded && existing.has('inc-salary') && !existing.has('inc-salary-pocket')) {
      const pocket = defaults.find((c) => c.id === 'inc-salary-pocket');
      if (pocket) missing.push(pocket);
    }
    if (missing.length) await db.categories.bulkAdd(missing);
    if (!pocketSeeded) await db.meta.put({ key: 'seed:inc-salary-pocket', value: 1 });
  });
  // 全新資料庫才補齊預設「其他」子分類，避免使用者刪除或封存後每次啟動又復活
  if (isFresh) {
    await ensureOtherSubcategories();
  }
  // 既有資料庫一次性清理已移除的預設「家庭」分類（無歷史紀錄直接刪除，有紀錄則封存）
  if (!familyCleaned) {
    if (await db.categories.get('exp-family')) {
      await deleteOrArchiveCategory('exp-family');
    }
    await db.meta.put({ key: 'migrate:remove-exp-family', value: 1 });
  }
  // 要求瀏覽器將資料標記為「持久化」，降低 iOS／Safari 在空間不足時清除資料的機率
  try {
    if (navigator.storage?.persist && !(await navigator.storage.persisted())) await navigator.storage.persist();
  } catch { /* 不支援則略過 */ }
  const settings = await loadSettings();
  return settings;
}
