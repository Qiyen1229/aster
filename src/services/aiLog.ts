/**
 * 「Cilo 送出紀錄」：每次真的把內容送去 Cilo 時，在這台裝置記下「送了什麼」，讓使用者能親眼檢查。
 * - 只記在本機 meta 表（不同步、不上傳），最多 25 筆，單筆內容最多 20,000 字元
 * - 快取命中、沒有真的送出的不會記
 * - 照片只記大小，不留存影像
 */
import { db } from '@/db/schema';

export interface AiSendRecord {
  at: number;
  path: string;
  /** 送出的 JSON（照片已換成說明文字） */
  payload: string;
  bytes: number;
  truncated: boolean;
}

const KEY = 'ai-sent-log';
const MAX_RECORDS = 25;
const MAX_CHARS = 20_000;

export const AI_FEATURE_LABEL: Record<string, string> = {
  '/ai/parse-entry': '一句話記帳（規則看不懂時）', '/ai/ask': '問 Cilo', '/ai/ask/stream': '問 Cilo', '/ai/chat': '閒聊（不扣額度）', '/ai/chat/stream': '閒聊（不扣額度）', '/ai/agent-plan/stream': '操作助手（整理帳本）', '/ai/budget-plan': '下月預算建議', '/ai/insights': '白話解讀', '/ai/categorize': '智慧分類（不計額度）',
  '/ai/simplify-titles': '標題精簡（不計額度）', '/ai/price-check': '市價檢查（不計額度）',
  '/ai/receipt': '拍照記帳', '/ai/statement': '帳單截圖對帳', '/ai/transcribe': '語音轉文字',
  '/ai/search-plan': '用 Cilo 找', '/ai/explain': '專案／帳戶解說',
  '/ai/map-columns': 'CSV 欄位猜測（不計額度）',
  '/ai/normalize-merchants': '商家別名整併（不計額度）',
  '/ai/invoice-classify': '發票品項分類與摘要（不計額度）',
  '/ai/suggest-rules': '修正紀錄提煉規則（不計額度）',
  '/ai/inbox-opinion': '收件匣統一第一意見（不計額度）',
  '/ai/reconcile-explain': '對帳差額歸因（不計額度）',
};

/** 把 data:image/... 換成「[照片約 NKB]」，其餘原樣 */
export function redactForLog(body: unknown): string {
  return JSON.stringify(body, (_k, v) => (typeof v === 'string' && v.startsWith('data:image') ? `[照片，約 ${Math.round((v.length * 3) / 4 / 1024)} KB，不留存]` : v), 2) ?? '';
}

export async function recordAiSend(path: string, body: unknown): Promise<void> {
  try {
    const full = redactForLog(body);
    const rec: AiSendRecord = { at: Date.now(), path, payload: full.slice(0, MAX_CHARS), bytes: new Blob([full]).size, truncated: full.length > MAX_CHARS };
    const old = ((await db.meta.get(KEY))?.value as AiSendRecord[] | undefined) ?? [];
    await db.meta.put({ key: KEY, value: [rec, ...old].slice(0, MAX_RECORDS) });
  } catch { /* 記錄失敗不影響功能 */ }
}

export async function loadAiLog(): Promise<AiSendRecord[]> {
  return ((await db.meta.get(KEY).catch(() => undefined))?.value as AiSendRecord[] | undefined) ?? [];
}

export const clearAiLog = () => db.meta.delete(KEY);
