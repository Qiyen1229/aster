/**
 * 設定（key/value，存在 IndexedDB settings 表）。預設值集中在此，型別安全取用。
 */
import { db } from '../schema';
import type { DecimalsMode } from '@/domain/money';
import type { ImportProfile } from '@/services/importer';

export type ThemeMode = 'system' | 'light' | 'dark';
export type ThemePalette = 'default' | 'graphite' | 'jade' | 'obsidian';

export function normalizeThemePalette(value: unknown): ThemePalette {
  switch (value) {
    case 'graphite': case 'jade': case 'obsidian': case 'default': return value;
    case 'oled': case 'slate': case 'ocean': return 'graphite';
    case 'forest': return 'jade';
    case 'amber': case 'oat': return 'obsidian';
    default: return 'obsidian';
  }
}
/** 文字大小：'system' 跟隨 iPhone「文字大小」設定，數字為根字級（px） */
export type FontSizePref = 'system' | number;
export type AccentKey = 'cyan' | 'blue' | 'indigo' | 'purple' | 'pink' | 'orange' | 'green' | 'gold';

export type WidgetKey = 'today' | 'budget' | 'networth' | 'invest' | 'bills' | 'debts' | 'goals' | 'wishlist';
export const ALL_WIDGETS: { key: WidgetKey; label: string }[] = [
  { key: 'today', label: '今日／本月花費' },
  { key: 'budget', label: '今日可用（預算）' },
  { key: 'networth', label: '淨資產' },
  { key: 'invest', label: '持股損益' },
  { key: 'bills', label: '近期帳單與訂閱' },
  { key: 'debts', label: '分帳債務' },
  { key: 'goals', label: '存錢目標' },
  { key: 'wishlist', label: '心願清單（冷靜期）' },
];

export interface QuoteSettings {
  /** 代理網址：NAS Docker 預設同源 /proxy；Cloudflare Worker 則填 https://xxx.workers.dev */
  proxyUrl: string;
  proxyToken: string;
  refreshSec: number;
  twOrder: string[];
  usOrder: string[];
  keys: { finnhub: string; twelvedata: string; alphavantage: string; finmind: string };
}

export interface InvestSettings {
  costMethod: 'avg' | 'fifo';
  syncToLedger: boolean;
  feeRateDec: string;
  discountDec: string;
  minFee: number;
  oddLotMinFee: number;
  taxStockDec: string;
  taxEtfDec: string;
  taxBondEtfDec: string;
  defaultBrokerageId: string;
}

export interface LockSettings {
  enabled: boolean;
  pinHash: string;
  salt: string;
  iterations: number;
  webauthn: { credId: string; publicKey: string; alg: number } | null;
  autoLockSec: number;
  /** PIN 連續輸錯 10 次：登出並清除這台裝置的本機資料（資料在伺服器有同步，重新登入就回來）。預設關閉 */
  wipeAfterFails?: boolean;
}

export interface NotifySettings {
  enabled: boolean;
  daily: boolean;
  dailyTime: string;
  cardDue: boolean;
  cardDueDays: number;
  budget: boolean;
  subscription: boolean;
  priceAlert: boolean;
  backup: boolean;
  backupDays: number;
  /** 每週摘要（週一早上：上週花了多少、和前一週比） */
  weekly: boolean;
  /** 每月摘要（每月 1 日早上：上個月的收支、分類變化） */
  monthly: boolean;
  /** 背景推播（Web Push，經自架伺服器；App 關閉時也會提醒） */
  push: boolean;
  /** 應收帳款超過指定天數未收回時發送催收提醒 */
  debtRemind?: boolean;
  /** 應收帳款催收天數門檻（預設 30 天） */
  debtRemindDays?: number;
}

export interface Settings {
  onboarded: boolean;
  /** 首頁互動式手勢教學是否已完成（既有升級用戶預設 true；新用戶完成 Onboarding 後設為 false 觸發一次） */
  gestureTourDone?: boolean;
  locale: 'zh-TW' | 'en';
  baseCurrency: string;
  theme: ThemeMode;
  themePalette?: ThemePalette;
  /** 只屬於這台裝置（不同步）：手機與電腦常需要不同大小 */
  fontSize: FontSizePref;
  accent: AccentKey;
  /** 'green'（預設）：收入／獲利綠、支出／虧損紅（一般記帳習慣）；'red'：收入／獲利紅、支出／虧損綠（台股習慣） */
  upColor: 'red' | 'green';
  /** 收支顏色是否跟隨股票漲跌色；預設 false（固定收入綠、支出紅） */
  cashflowFollowUpDown: boolean;
  monthStartDay: number;
  weekStart: 0 | 1;
  decimals: DecimalsMode;
  thousands: boolean;
  hideAmounts: boolean;
  blurOnHide: boolean;
  continuousAdd: boolean;
  lastAccountId: string;
  calendarCollapsed: boolean;
  /** 對外通知（Discord／Telegram／LINE／Webhook）是否包含金額與名稱；啟用端對端加密時預設關閉才會隱藏 */
  outgoingDetail: boolean;
  /** 資金流向圖裡算「必要支出」的主分類 id；null＝用預設 */
  sankeyEssential: string[] | null;
  ledgerUnit: 'day' | 'week' | 'month' | 'year';
  homeWidgets: WidgetKey[];
  /** 首頁的對話框（記帳、查帳、問 AI 共用一個輸入框） */
  homeAiChat: boolean;
  quote: QuoteSettings;
  invest: InvestSettings;
  lock: LockSettings;
  notify: NotifySettings;
  /** CSV／對帳單匯入的欄位對應格式 */
  importProfiles: ImportProfile[];
  /** 財務自由試算的假設 */
  fire: FireSettings;
  /** 稅務彙總：綜合所得淨額（不含股利，元）等 */
  tax: { netIncome: number };
  /** 電子發票：手機條碼載具與記帳方式 */
  einvoice: EinvoiceSettings;
  /** 自動記帳收件匣（iPhone 捷徑：Apple Pay、簡訊、Siri） */
  inbox: InboxSettings;
  /**
   * AI：enabled＝規則解析不了一句話時，才把那句話與分類／帳戶名稱送到伺服器設定的 AI 供應商；
   * allowData＝另外允許 AI 看「去識別化的收支統計」（問答、預算建議、洞察、專案／帳戶解說）；
   * auto＝首頁自動產生上週重點（每週最多用 1 點額度）。三個都預設關閉。
   */
  ai: { enabled: boolean; allowData: boolean; auto: boolean };
  /**
   * 智慧提醒（平常全部在本機用規則計算；只有規則判斷不了的新支出，才在 ai.enabled 開啟時請 AI 查市價，且不計額度）：
   * anomaly＝異常與訂閱偵測；budgetWarn＝預算預警；dismissed＝使用者按「略過」的項目 id（隨帳號同步、最多 200 筆）
   */
  insights: { anomaly: boolean; budgetWarn: boolean; dismissed: string[]; /** 規則判斷不了的新支出，請 AI 查市價（需先開啟 ai.enabled；不計額度） */ aiPrice: boolean };
  /** 已看過哪一版的「版本更新重點」（隨帳號同步，換裝置不會再跳一次） */
  seenWhatsNew: string;
  /** 旅遊模式作用中的專案 id（null＝一般模式） */
  travelModeProjectId: string | null;
  /** 一般模式下，報表是否排除旅遊專案（預設 true，保護日常生活開銷走勢） */
  excludeTravelFromReports: boolean;
}

export interface InboxBlockRule {
  field: 'sender' | 'merchant' | 'keyword';
  value: string;
}

export interface InboxSettings {
  /** 金額看得懂的項目開啟 App 時直接記帳（否則全部放在收件匣等確認） */
  autoBook: boolean;
  /** 允許收件匣在本機規則無法辨識時，自動送請 Cilo 解析或補分類。 */
  aiAutoParse?: boolean;
  /** 自動入帳最低信心門檻：'high' 僅高信心、'medium' 中信心以上、'any' 全部（預設 'any' 相容舊設定） */
  autoBookMinConfidence?: 'high' | 'medium' | 'any';
  /** 判斷不出帳戶時記到這個帳戶 */
  defaultAccountId: string;
  /** Apple Pay 卡片名稱 → 帳戶（確認記帳時自動學習） */
  cardMap: Record<string, string>;
  /** 把「看起來是固定扣款、今天該扣了」的項目放進收件匣待確認（預設開啟；只在本機推算，不連網） */
  forecast: boolean;
  /** 白名單發送者：這些名稱出現在通知裡就直接入帳，不用手動確認（即使沒開全域自動入帳） */
  whitelist: string[];
  /** 黑名單發送者或關鍵字：命中就直接忽略並從收件匣清除，不跳審核 */
  blacklist?: string[];
  blockRules?: InboxBlockRule[];
}

export interface EinvoiceSettings {
  /** 手機條碼（/ 開頭 8 碼） */
  cardNo: string;
  /** 手機條碼驗證碼（用來向財政部查詢；啟用端對端加密時同步內容會加密） */
  verifyCode: string;
  /** 無法依規則或過去記帳判斷帳戶時，記到這個帳戶 */
  defaultAccountId: string;
  /** 開啟 App 時自動抓取新發票並記帳（伺服器需設定財政部 AppID） */
  autoSync: boolean;
  /** 領獎期間內，零稅差的小獎自動記入中獎收入（預設開啟） */
  autoClaimPrize?: boolean;
  /** 中獎獎金入帳帳戶（留空則跟隨預設帳戶） */
  prizeAccountId?: string;
  /** 是否已在財政部設定獎金自動匯款（勾選後免繳 0.4% 印花稅，500～4,000 元也能自動入帳） */
  prizeAutoDeposit?: boolean;
}

export interface FireSettings {
  birthYear: number;
  retireAge: number;
  endAge: number;
  returnPct: number;
  volPct: number;
  inflationPct: number;
  swrPct: number;
  /** 0 = 依近 12 個月記帳自動估算 */
  annualExpense: number;
  annualSaving: number;
  /** 起始資產；0 = 使用目前淨資產（有房貸等不用於退休的資產負債時可改填可投資資產） */
  startAssets: number;
}

export const DEFAULT_SETTINGS: Settings = {
  onboarded: false,
  gestureTourDone: true,
  locale: 'zh-TW',
  baseCurrency: 'TWD',
  theme: 'system',
  themePalette: 'obsidian',
  fontSize: 'system',
  accent: 'cyan',
  upColor: 'green',
  cashflowFollowUpDown: false,
  monthStartDay: 1,
  weekStart: 0,
  decimals: 'auto',
  thousands: true,
  hideAmounts: false,
  blurOnHide: true,
  continuousAdd: false,
  lastAccountId: '',
  outgoingDetail: true,
  sankeyEssential: null,
  calendarCollapsed: true, // 首頁預設只顯示本週（可展開整月）；已經選過的人維持自己的選擇
  ledgerUnit: 'month',
  homeWidgets: ['today', 'budget', 'networth'], // 4.1.1 起首頁的快覽（今日可用、預算、淨資產）預設回來；設定 → 首頁快覽可增減、排序
  homeAiChat: true,
  quote: {
    proxyUrl: '',
    proxyToken: '',
    refreshSec: 60,
    twOrder: ['twse-mis', 'twse-openapi', 'finmind', 'yahoo'],
    usOrder: ['yahoo', 'finnhub', 'twelvedata', 'alphavantage'],
    keys: { finnhub: '', twelvedata: '', alphavantage: '', finmind: '' },
  },
  invest: {
    costMethod: 'avg', syncToLedger: true, feeRateDec: '0.001425', discountDec: '1', minFee: 20, oddLotMinFee: 1,
    taxStockDec: '0.003', taxEtfDec: '0.001', taxBondEtfDec: '0', defaultBrokerageId: '',
  },
  lock: { enabled: false, pinHash: '', salt: '', iterations: 210000, webauthn: null, autoLockSec: 60, wipeAfterFails: false },
  notify: {
    enabled: false, daily: true, dailyTime: '21:00', cardDue: true, cardDueDays: 3, budget: true, subscription: true,
    priceAlert: true, backup: true, backupDays: 7, weekly: true, monthly: true, push: false,
  },
  importProfiles: [],
  fire: { birthYear: 1995, retireAge: 55, endAge: 90, returnPct: 6, volPct: 15, inflationPct: 2, swrPct: 4, annualExpense: 0, annualSaving: 0, startAssets: 0 },
  tax: { netIncome: 0 },
  einvoice: { cardNo: '', verifyCode: '', defaultAccountId: '', autoSync: true, autoClaimPrize: true, prizeAccountId: '', prizeAutoDeposit: false },
  inbox: { autoBook: false, aiAutoParse: false, defaultAccountId: '', cardMap: {}, forecast: true, whitelist: [], blacklist: [] },
  ai: { enabled: false, allowData: false, auto: false },
  insights: { anomaly: true, budgetWarn: true, dismissed: [], aiPrice: true },
  seenWhatsNew: '',
  travelModeProjectId: null,
  excludeTravelFromReports: true,
};

export async function getSetting<K extends keyof Settings>(key: K): Promise<Settings[K]> {
  const row = await db.settings.get(key);
  return (row?.value as Settings[K]) ?? DEFAULT_SETTINGS[key];
}

export async function loadSettings(): Promise<Settings> {
  const rows = await db.settings.toArray();
  const s = { ...DEFAULT_SETTINGS } as Record<string, unknown>;
  for (const r of rows) {
    const def = (DEFAULT_SETTINGS as unknown as Record<string, unknown>)[r.key];
    // 物件型設定與預設值合併，新版本新增的欄位才有預設
    s[r.key] = def && typeof def === 'object' && !Array.isArray(def) && r.value && typeof r.value === 'object' ? { ...def, ...(r.value as object) } : r.value;
  }
  // 4.1.1：首頁快覽放回首頁。之前被存成空的（3.6.1 起預設就是空）補上預設組合並存回去；自己選過小工具的維持原樣。
  // 只做一次（標記放在不同步的 meta）：之後使用者自己把快覽全部關掉就會維持空的
  if (!(s.homeWidgets as unknown[] | undefined)?.length && rows.some((r) => r.key === 'homeWidgets') && !(await db.meta.get('homeWidgetsRestored'))) {
    s.homeWidgets = [...DEFAULT_SETTINGS.homeWidgets];
    await db.settings.put({ key: 'homeWidgets', value: s.homeWidgets });
  }
  if (!(await db.meta.get('homeWidgetsRestored'))) await db.meta.put({ key: 'homeWidgetsRestored', value: 1 });
  s.themePalette = normalizeThemePalette(s.themePalette);
  return s as unknown as Settings;
}

export async function saveSetting<K extends keyof Settings>(key: K, value: Settings[K]): Promise<void> {
  await db.settings.put({ key, value });
}
