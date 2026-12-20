/**
 * AI 輔助解析（選用）：一句話記帳規則看不懂時的後備。
 * - 預設關閉，使用者在「設定 → Cilo」手動開啟；只有明確送出（按下記帳／說完）才會呼叫，輸入中的即時預覽不會用到額度。
 * - 只送使用者輸入的那一句話與分類／帳戶「名稱」，不送帳目紀錄與餘額；伺服器端有每日／每週／每月額度。
 * - 端對端加密不涵蓋這個功能：內容會經過你的伺服器與 AI 供應商。
 *
 * v2.0 擴充：問答、下月預算建議、週報月報洞察、整理分類、拍照記帳。
 * - 需要「收支統計」的功能（問答、預算、洞察）另外要使用者開啟 ai.allowData；送出的是 domain/aisummary 整理的去識別化統計。
 * - 結果快取在這台裝置（meta 表，不同步）：同樣的資料同樣的問題不會重複呼叫，省免費額度。
 */
import { aiEntriesToDrafts, namesForAi, sanitizeForAi, type AiEntry } from '@/domain/aiparse';
import { hashJson, periodToAi } from '@/domain/aisummary';
import type { DraftEntry } from '@/domain/nlp';
import { AUTH_ENABLED } from '@/stores/auth';
import { useSettings } from '@/stores/settings';
import { db } from '@/db/schema';
import { api, apiSse, StreamUnsupported } from './api';
import { recordAiSend } from './aiLog';
import { parseContext } from './quickentry';
import { loadInboxReadOnly } from './inbox';

export interface AiQuotaWindow { limit: number; used: number; remaining: number | null; resets_at: string }
export interface AiQuota { daily: AiQuotaWindow; weekly: AiQuotaWindow; monthly: AiQuotaWindow }
export interface AiStatus { role: 'user' | 'admin'; enabled: boolean; configured: boolean; available: boolean; message: string; quota: AiQuota }

export const aiEnabledLocally = () => AUTH_ENABLED && !!useSettings.getState().ai?.enabled && navigator.onLine;

export const getAiStatus = () => api<AiStatus>('/ai/status');

/** 所有「把內容送去 Cilo」的呼叫都走這裡：送出前先在本機記下送了什麼（設定 → Cilo設定 → 送出紀錄），再呼叫伺服器 */
async function aiPost<T>(path: string, body: unknown): Promise<T> {
  await recordAiSend(path, body);
  return api<T>(path, { method: 'POST', body });
}

export const AI_BG_TIMEOUT_MS = 6000;
const AI_CB_THRESHOLD = 2;
const AI_CB_COOLDOWN_MS = 5 * 60_000;
let aiBgFailCount = 0;
let aiCircuitOpenUntil = 0;

/** AI 服務短時間連續失敗時開啟斷路器，避免背景分類與精簡持續卡住收件匣 */
export function isAiCircuitOpen(now = Date.now()): boolean {
  if (aiCircuitOpenUntil <= 0) return false;
  if (now >= aiCircuitOpenUntil) {
    aiCircuitOpenUntil = 0;
    aiBgFailCount = 0;
    return false;
  }
  return true;
}

export function resetAiCircuitForTest(): void {
  aiBgFailCount = 0;
  aiCircuitOpenUntil = 0;
  catCache.clear();
  titleCache.clear();
}

async function aiBgPost<T>(path: string, body: unknown): Promise<T> {
  if (isAiCircuitOpen()) throw new Error('AI 服務暫時降級中');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const res = await Promise.race([
      aiPost<T>(path, body),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('AI 請求逾時')), AI_BG_TIMEOUT_MS);
      }),
    ]);
    aiBgFailCount = 0;
    aiCircuitOpenUntil = 0;
    return res;
  } catch (err) {
    aiBgFailCount += 1;
    if (aiBgFailCount >= AI_CB_THRESHOLD) {
      aiCircuitOpenUntil = Date.now() + AI_CB_COOLDOWN_MS;
    }
    throw err;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * 呼叫伺服器解析一句話；失敗（額度用完、供應商掛了、看不懂）會丟出帶中文訊息的錯誤。
 * 同一句話進行中、或 5 秒內剛解析過，直接共用結果，不會重複送出（連點、重複觸發都不會多扣額度）。
 */
const recent = new Map<string, Promise<{ drafts: DraftEntry[]; quota: AiQuota }>>();
export function aiParse(text: string) {
  const key = text.trim();
  const hit = recent.get(key);
  if (hit) return hit;
  const p = aiParseOnce(key);
  recent.set(key, p);
  const drop = () => setTimeout(() => recent.delete(key), 5000);
  p.then(drop, () => recent.delete(key)); // 失敗不保留，讓使用者可以立刻重試
  return p;
}

async function aiParseOnce(text: string): Promise<{ drafts: DraftEntry[]; quota: AiQuota }> {
  const ctx = await parseContext();
  const names = namesForAi({ today: ctx.today, accounts: ctx.accounts, categories: ctx.categories });
  const res = await aiPost<{ entries: AiEntry[]; quota: AiQuota }>('/ai/parse-entry', { text, ...names, today: ctx.today });
  return { drafts: aiEntriesToDrafts(res.entries, ctx, text), quota: res.quota };
}

/** "剩 N 次" 的簡短說明（取最緊的那一層） */
export function quotaLabel(q: AiQuota): string {
  const rem = [q.daily, q.weekly, q.monthly].filter((w) => w.remaining !== null).map((w) => w.remaining as number);
  return rem.length ? `Cilo 額度剩 ${Math.min(...rem)} 次` : 'Cilo 額度不限';
}


// ───────────── v2：需要收支統計的功能 ─────────────

/** AI 已啟用，而且使用者也允許 AI 看去識別化的收支統計 */
export const aiDataEnabled = () => aiEnabledLocally() && !!useSettings.getState().ai?.allowData;

export interface Cached<T> { value: T; cached: boolean; quota?: AiQuota }

/**
 * 結果快取在本機 meta 表（不同步）。同一個鍵在 ttl 內直接回傳，不呼叫伺服器、不扣額度；
 * 同一個鍵正在呼叫時，後來的請求共用同一次結果（連點、重複觸發都不會多扣）。
 */
const pending = new Map<string, Promise<Cached<unknown>>>();

const cacheId = (kind: string, key: unknown) => `ai-cache:${kind}:${hashJson(key)}`;

function cached<T extends { quota?: AiQuota }>(kind: string, key: unknown, ttlMs: number, run: () => Promise<T>, force = false): Promise<Cached<Omit<T, 'quota'>>> {
  const id = cacheId(kind, key);
  const running = pending.get(id);
  if (running) return running as Promise<Cached<Omit<T, 'quota'>>>;
  const p = (async (): Promise<Cached<Omit<T, 'quota'>>> => {
    if (!force) {
      const hit = (await db.meta.get(id).catch(() => undefined))?.value as { at: number; value: Omit<T, 'quota'> } | undefined;
      if (hit && Date.now() - hit.at < ttlMs) return { value: hit.value, cached: true };
    }
    const { quota, ...value } = await run();
    await db.meta.put({ key: id, value: { at: Date.now(), value } }).catch(() => undefined);
    void trimCache();
    return { value: value as Omit<T, 'quota'>, cached: false, quota };
  })();
  pending.set(id, p);
  const done = () => { pending.delete(id); };
  p.then(done, done);
  return p;
}

/** 只留最近 40 筆快取，避免 meta 表越長越大 */
async function trimCache() {
  const rows = (await db.meta.toArray()).filter((r) => r.key.startsWith('ai-cache:')) as { key: string; value: { at: number } }[];
  if (rows.length <= 40) return;
  rows.sort((a, b) => a.value.at - b.value.at);
  await db.meta.bulkDelete(rows.slice(0, rows.length - 40).map((r) => r.key));
}

const HOUR = 3600_000;

export interface AskValue { answer: string; followups: string[] }

/**
 * 問 AI。給 onPartial 就用串流版：回答一邊生成、一邊把「到目前為止的文字」交給 onPartial，使用者不用等整段寫完；
 * 瀏覽器不支援串流時自動改用一般版。相同問題 6 小時內直接用快取（不串流、不扣額度）。
 */
export interface ChatTurn { role: 'user' | 'ai'; text: string }
/** 送出前去掉網址、身分證、卡號、連續 10 碼數字，最多 8 句、每句 400 字 */
const cleanHistory = (h: ChatTurn[]): ChatTurn[] => h.slice(-8).map((x) => ({ role: x.role, text: sanitizeForAi(x.text).slice(0, 400) })).filter((x) => x.text.trim());

export async function aiAsk(question: string, screen?: string, onPartial?: (text: string) => void, history: ChatTurn[] = []): Promise<Cached<AskValue>> {
  const { loadFinanceSummary } = await import('./aisummary');
  const { summary: base } = await loadFinanceSummary();
  // 持股、除息與稅務的去識別化統計（整數元合計＋股票代號），讓「我今年股利會被扣二代健保嗎？」這類問題有資料可答；失敗就不附
  const investAndTax = await import('./taxplan').then((m) => m.investTaxSummary()).catch(() => null);
  const summary = investAndTax ? { ...base, investAndTax } : base;
  const q = `${screen ? `【目前畫面】${screen.slice(0, 160)}\n` : ''}${question.trim().slice(0, 300)}`;
  const hist = cleanHistory(history);
  const body = { question: sanitizeForAi(q), summary, history: hist };
  return cached('ask', { q, summary, history: hist }, 6 * HOUR, async () => {
    if (!onPartial) return aiPost<AskValue & { quota: AiQuota }>('/ai/ask', body);
    await recordAiSend('/ai/ask/stream', body);
    try {
      let text = '';
      return await apiSse<AskValue & { quota: AiQuota }>('/ai/ask/stream', body, (name, d) => { if (name === 'delta' && typeof d?.t === 'string') { text += d.t; onPartial(text); } });
    } catch (e) {
      if (e instanceof StreamUnsupported) return aiPost<AskValue & { quota: AiQuota }>('/ai/ask', body);
      throw e;
    }
  });
}

/** 閒聊／一般問題：只送這一句話（不附任何帳務資料），不扣額度（伺服器端每人每小時有次數上限） */
export async function aiChatTalk(question: string, onPartial?: (text: string) => void, history: ChatTurn[] = []): Promise<AskValue & { quota?: AiQuota }> {
  const body = { question: sanitizeForAi(question.trim().slice(0, 300)), history: cleanHistory(history) };
  if (!onPartial) return aiPost<AskValue & { quota: AiQuota }>('/ai/chat', body);
  await recordAiSend('/ai/chat/stream', body);
  try {
    let text = '';
    return await apiSse<AskValue & { quota: AiQuota }>('/ai/chat/stream', body, (name, d) => { if (name === 'delta' && typeof d?.t === 'string') { text += d.t; onPartial(text); } });
  } catch (e) {
    if (e instanceof StreamUnsupported) return aiPost<AskValue & { quota: AiQuota }>('/ai/chat', body);
    throw e;
  }
}

export interface InsightsValue { headline: string; points: string[]; suggestion: string }

/** 週報／月報的白話洞察：data 是 domain/aisummary.periodToAi 的輸出 */
export async function readCachedAiInsights(label: string, data: ReturnType<typeof periodToAi>): Promise<Cached<InsightsValue> | null> {
  const id = cacheId('insights', { label, data });
  const hit = (await db.meta.get(id).catch(() => undefined))?.value as { at: number; value: InsightsValue } | undefined;
  if (hit && Date.now() - hit.at < 24 * HOUR) return { value: hit.value, cached: true };
  return null;
}

export async function aiInsights(label: string, data: ReturnType<typeof periodToAi>, force = false): Promise<Cached<InsightsValue>> {
  return cached('insights', { label, data }, 24 * HOUR, () => aiPost<InsightsValue & { quota: AiQuota }>('/ai/insights', { summary: data, label }), force);
}

/** 拍照記帳：照片縮小後送出，回傳草稿（和一句話記帳同樣的 DraftEntry，之後可補分類、帳戶） */
export async function aiReceipt(file: File): Promise<{ drafts: DraftEntry[]; quota: AiQuota }> {
  const { compressForAi } = await import('./attachments');
  const image = await compressForAi(file);
  const ctx = await parseContext();
  const names = namesForAi({ today: ctx.today, accounts: ctx.accounts, categories: ctx.categories });
  const res = await aiPost<{ entries: AiEntry[]; quota: AiQuota }>('/ai/receipt', { image, ...names, today: ctx.today });
  return { drafts: aiEntriesToDrafts(res.entries, ctx, '拍照記帳'), quota: res.quota };
}


// ───────────── 通用解說、自動週報 ─────────────

/** 專案、帳戶…的白話解說：data 是 domain/aisummary 整理的去識別化統計 */
export async function aiExplain(subject: string, data: object, force = false): Promise<Cached<InsightsValue>> {
  return cached('explain', { subject, data }, 12 * HOUR, () => aiPost<InsightsValue & { quota: AiQuota }>('/ai/explain', { subject, summary: data }), force);
}

/** 收件匣：規則看不懂的簡訊／通知，請 AI 解析（和一句話記帳同一個後端任務，扣 1 點） */
export async function aiParseText(text: string) {
  return aiParse(sanitizeForAi(text));
}

const TRY_MS = 6 * HOUR;

/**
 * 首頁「上週重點」：使用者開啟「自動產生」時，每週最多自動呼叫一次。
 * 已有結果直接回傳；沒有結果時 6 小時內最多嘗試一次（失敗、額度用完也不會一直重試）。
 */
export async function autoWeeklyInsight(): Promise<{ label: string; value: InsightsValue } | null> {
  if (!aiDataEnabled() || !useSettings.getState().ai?.auto) return null;
  const { loadSummary, lastCompleted, summaryRange, summaryTitle } = await import('./summary');
  const { currencyInfo } = await import('@/domain/money');
  const anchor = lastCompleted('week');
  const sum = await loadSummary('week', anchor);
  if (!sum.count) return null;
  const base = useSettings.getState().baseCurrency;
  const cats = new Map((await db.categories.toArray()).map((c) => [c.id, c]));
  const label = `上週 ${summaryTitle('week', summaryRange('week', anchor).range)}`;
  const data = periodToAi(sum, cats, label, base, currencyInfo(base).exp);
  const key = { label, data };
  const id = cacheId('autoweek', key);
  const hit = (await db.meta.get(id).catch(() => undefined))?.value as { at: number; value: InsightsValue } | undefined;
  if (hit && Date.now() - hit.at < 7 * 24 * HOUR) return { label, value: hit.value };
  const triedId = `ai-auto-try:${anchor}`;
  const tried = (await db.meta.get(triedId).catch(() => undefined))?.value as number | undefined;
  if (tried && Date.now() - tried < TRY_MS) return null;
  await db.meta.put({ key: triedId, value: Date.now() }).catch(() => undefined);
  try {
    const r = await cached('autoweek', key, 7 * 24 * HOUR, () => aiPost<InsightsValue & { quota: AiQuota }>('/ai/insights', { summary: data, label }));
    return { label, value: r.value };
  } catch { return null; }
}


// ───────────── 新支出的市價檢查（不計額度，由系統在新增支出時自動觸發；使用者不能手動重跑） ─────────────

export interface PriceVerdict { verdict: 'reasonable' | 'high' | 'unknown'; typical_min: number | null; typical_max: number | null; reason: string }
export interface PriceCheckInput { category: string; note: string; amount: number; currency: string; date: string; usual?: number }

const PRICE_TTL = 30 * 24 * 3600_000;

/**
 * 請 AI 依台灣市價判斷這筆金額合不合理。只送這一筆的分類、備註（先去掉網址與長數字）、金額、幣別與日期，
 * 以及「你平常這個分類一筆約多少」；送出的原文都會記在「Cilo 送出紀錄」。
 * 同類型、同價位的結果快取 30 天，重複的消費不會再問。呼叫失敗或沒開 AI 時回傳 null（不影響記帳）。
 */
export async function aiPriceCheck(input: PriceCheckInput): Promise<PriceVerdict | null> {
  if (!aiEnabledLocally() || !useSettings.getState().insights?.aiPrice) return null;
  const note = sanitizeForAi(input.note).slice(0, 80);
  // 價位分桶（約每 1.4 倍一桶）：差不多價位的同類消費共用結果
  const key = `pc:${hashJson({ c: input.category, n: note.toLowerCase().replace(/[\d\s]+/g, ''), b: Math.round(Math.log2(input.amount) * 2), cur: input.currency })}`;
  const hit = (await db.meta.get(key).catch(() => undefined))?.value as { at: number; v: PriceVerdict } | undefined;
  if (hit && Date.now() - hit.at < PRICE_TTL) return hit.v;
  try {
    const v = await aiPost<PriceVerdict>('/ai/price-check', { category: input.category, note, amount: input.amount, currency: input.currency, date: input.date, usual: input.usual });
    await db.meta.put({ key, value: { at: Date.now(), v } }).catch(() => undefined);
    return v;
  } catch {
    return null;
  }
}

// ───────────── v4.0：操作助手（只規劃、不執行） ─────────────

export interface AgentPlanValue { summary: string; steps: { tool: string; args: Record<string, unknown> }[] }

/**
 * 把一句話交給 AI 規劃成「工具＋參數」步驟（1 點額度；不快取，因為每次要依當下帳本重新模擬）。
 * 只送這一句話與分類／帳戶名稱，不送任何帳目；AI 不能執行任何事，結果在本機預覽並由使用者確認才會寫入。
 */
export async function aiAgentPlan(text: string, screen?: string, onPartial?: (summary: string) => void): Promise<{ plan: AgentPlanValue; quota: AiQuota }> {
  const [cats, accs, ctx, debts, people, goals, stocks, projects, recurring, tags, wishes, durables] = await Promise.all([
    db.categories.toArray(), db.accounts.toArray(), parseContext(), db.debts.toArray(), db.people.toArray(), db.goals.toArray(), db.stocks.toArray(),
    db.projects.toArray(), db.recurring_rules.toArray(), db.tags.toArray(), db.wishes.toArray(), db.durables.toArray(),
  ]);
  const uniq = (xs: string[]) => [...new Set(xs.map((x) => x.trim()).filter(Boolean))];
  const owing = new Set(debts.filter((d) => !d.deletedAt && !d.settled).map((d) => d.personId));
  // 使用者主動附上「目前畫面」時，把摘要放在需求前面（只有名稱與統計數字，內容會出現在「查看送出過什麼」）
  const body = {
    text: `${screen ? `【目前畫面】${screen.slice(0, 160)}\n` : ''}${text.trim().slice(0, 300)}`, today: ctx.today,
    categories: uniq(cats.filter((c) => !c.archived && !c.deletedAt && !c.system).map((c) => c.name)).slice(0, 120),
    accounts: uniq(accs.filter((a) => !a.archived && !a.deletedAt).map((a) => a.name)).slice(0, 40),
    people: uniq(people.filter((p) => !p.deletedAt && owing.has(p.id)).map((p) => p.name)).slice(0, 60),
    goals: uniq(goals.filter((g) => !g.deletedAt && g.status === 'active').map((g) => g.name)).slice(0, 40),
    stocks: uniq(stocks.filter((x) => !x.deletedAt).map((x) => x.symbol)).slice(0, 80),
    projects: uniq(projects.filter((p) => !p.deletedAt && p.status === 'active').map((p) => p.name)).slice(0, 40),
    recurring: uniq(recurring.filter((r) => !r.deletedAt).map((r) => r.name)).slice(0, 60),
    tags: uniq(tags.map((t) => t.name)).slice(0, 60),
    wishes: uniq(wishes.filter((w) => !w.deletedAt && w.status === 'waiting').map((w) => w.name)).slice(0, 40),
    durables: uniq(durables.filter((x) => !x.deletedAt && x.status === 'active').map((x) => x.name)).slice(0, 60),
    // 提到收件匣才送待確認項目的標籤（只送商家／備註，不送金額）
    inbox: /收件[匣夾]/.test(text) ? (await loadInboxReadOnly().catch(() => [])).slice(0, 30).map((e) => (e.item.merchant || e.drafts[0]?.note || e.item.text.slice(0, 20)).slice(0, 30)) : [],
  };
  if (onPartial) {
    // 串流版：規劃摘要（「我打算做什麼」）一邊生成一邊回報；步驟要等完整驗證後才在最後一次送出
    await recordAiSend('/ai/agent-plan/stream', body);
    try {
      let summary = '';
      const { quota, ...plan } = await apiSse<AgentPlanValue & { quota: AiQuota }>('/ai/agent-plan/stream', body, (name, d) => { if (name === 'delta' && typeof d?.t === 'string') { summary += d.t; onPartial(summary); } });
      return { plan, quota };
    } catch (e) {
      if (!(e instanceof StreamUnsupported)) throw e;
    }
  }
  const { quota, ...plan } = await aiPost<AgentPlanValue & { quota: AiQuota }>('/ai/agent-plan', body);
  return { plan, quota };
}

// ───────────── v4.0：帳單截圖對帳 ─────────────

export interface StatementEntry { date: string; amount: number; currency?: string; type: 'expense' | 'income'; merchant: string; foreign_amount: number | null; foreign_currency: string | null }

function readFileAsBase64DataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = typeof reader.result === 'string' ? reader.result : '';
      if (!res) { reject(new Error('讀取檔案失敗')); return; }
      const b64 = res.includes(',') ? res.slice(res.indexOf(',') + 1) : res;
      resolve(`data:application/pdf;base64,${b64}`);
    };
    reader.onerror = () => reject(new Error('讀取檔案失敗'));
    reader.readAsDataURL(file);
  });
}

/**
 * 帳單截圖／PDF → 逐筆明細（2 點額度）。只送圖片（縮小後）或 PDF（不保存在伺服器），不送任何帳目或分類；
 * 回傳的只是「擷取結果」，對帳比對在本機做，加總與帳單合計不符時介面會提醒。截圖比收據大，所以縮圖上限放寬。
 */
export async function aiStatement(file: File): Promise<{ entries: StatementEntry[]; total: number | null; quota: AiQuota }> {
  const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
  let image: string;
  if (isPdf) {
    if (file.size > 4 * 1024 * 1024) throw new Error('PDF 檔案請勿超過 4 MB，或改用截圖／CSV 對帳');
    image = await readFileAsBase64DataUrl(file);
  } else {
    const { compressForAi } = await import('./attachments');
    image = await compressForAi(file, { maxEdge: 2000, maxMB: 0.9 });
  }
  const ctx = await parseContext();
  return aiPost<{ entries: StatementEntry[]; total: number | null; quota: AiQuota }>('/ai/statement', { image, today: ctx.today });
}

/** 語音記帳：把錄音音訊送給 AI（後端優先使用 Gemini）轉成繁體中文文字（1 點額度） */
export async function aiTranscribe(audioBase64: string, format: 'mp4' | 'webm' | 'ogg' | 'wav' | 'mp3' | 'aac'): Promise<{ text: string; quota: AiQuota }> {
  return aiPost<{ text: string; quota: AiQuota }>('/ai/transcribe', { audio_b64: audioBase64, format });
}

const catCache = new Map<string, string>();
const catInflight = new Map<string, Promise<{ map: Map<number, string>; degraded: boolean }>>();

/**
 * 依備註／商家名稱請 AI 建議分類（後端不計入額度）：
 * - 離線、未登入、未啟用 Cilo 或失敗時靜默回傳 degraded 狀態，不阻斷記帳流程
 * - 同一「類型 + 餐別時段 + 名稱」在本機記憶體快取，避免重複請求
 */
export async function aiCategorizeNotesWithStatus(
  notes: string[],
  categories: string[],
  kind: 'expense' | 'income',
  hour?: number,
): Promise<{ map: Map<number, string>; degraded: boolean }> {
  const out = new Map<number, string>();
  if (!aiEnabledLocally() || !notes.length || !categories.length) return { map: out, degraded: false };
  const h = hour ?? new Date().getHours();
  const mealBand = h >= 5 && h < 11 ? 'b' : h >= 11 && h < 16 ? 'l' : 'd';
  const missingIdx: number[] = [];
  const missingNotes: string[] = [];
  for (let i = 0; i < notes.length; i++) {
    const raw = sanitizeForAi(notes[i] ?? '').slice(0, 60);
    if (!raw) continue;
    const key = `${kind}:${mealBand}:${raw}`;
    const hit = catCache.get(key);
    if (hit) out.set(i, hit);
    else {
      missingIdx.push(i);
      missingNotes.push(raw);
    }
  }
  if (!missingNotes.length) return { map: out, degraded: false };
  if (isAiCircuitOpen()) return { map: out, degraded: true };
  const batchKey = `${kind}:${mealBand}:${missingNotes.join('\u0001')}`;
  let p = catInflight.get(batchKey);
  if (!p) {
    p = (async () => {
      const m = new Map<number, string>();
      let degraded = false;
      try {
        const res = await aiBgPost<{ items: { index: number; category: string }[] }>('/ai/categorize', {
          notes: missingNotes,
          categories: categories.slice(0, 120),
          kind,
          hour: h,
        });
        for (const item of res.items ?? []) {
          const origIdx = missingIdx[item.index];
          const note = missingNotes[item.index];
          if (origIdx !== undefined && note && item.category) {
            catCache.set(`${kind}:${mealBand}:${note}`, item.category);
            m.set(origIdx, item.category);
          }
        }
      } catch {
        degraded = true;
      } finally {
        catInflight.delete(batchKey);
      }
      return { map: m, degraded };
    })();
    catInflight.set(batchKey, p);
  }
  const fetched = await p;
  for (const [k, v] of fetched.map) out.set(k, v);
  return { map: out, degraded: fetched.degraded };
}

export async function aiCategorizeNotes(
  notes: string[],
  categories: string[],
  kind: 'expense' | 'income',
  hour?: number,
): Promise<Map<number, string>> {
  return (await aiCategorizeNotesWithStatus(notes, categories, kind, hour)).map;
}

const titleCache = new Map<string, string>();
const titleInflight = new Map<string, Promise<{ map: Map<number, string>; degraded: boolean }>>();

/**
 * 依冗長通知標題與分類請 Cilo AI 精簡成直覺短標題（後端不計額度）：
 * 離線、未登入或失敗時靜默回傳 degraded 狀態，不阻斷收件匣流程。
 */
export async function aiSimplifyTitlesWithStatus(
  items: Array<{ note: string; category?: string; kind: 'expense' | 'income' }>,
): Promise<{ map: Map<number, string>; degraded: boolean }> {
  const out = new Map<number, string>();
  if (!aiEnabledLocally() || !items.length) return { map: out, degraded: false };
  const missingIdx: number[] = [];
  const missingItems: Array<{ note: string; category?: string; kind: 'expense' | 'income' }> = [];
  for (let i = 0; i < items.length; i++) {
    const note = sanitizeForAi(items[i]?.note ?? '').slice(0, 80);
    if (!note) continue;
    const key = `${items[i].kind}:${items[i].category ?? ''}:${note}`;
    const hit = titleCache.get(key);
    if (hit) out.set(i, hit);
    else {
      missingIdx.push(i);
      missingItems.push({
        note,
        ...(items[i].category ? { category: items[i].category!.slice(0, 30) } : {}),
        kind: items[i].kind,
      });
    }
  }
  if (!missingItems.length) return { map: out, degraded: false };
  if (isAiCircuitOpen()) return { map: out, degraded: true };
  const batchKey = missingItems.map((x) => `${x.kind}:${x.category ?? ''}:${x.note}`).join('\u0001');
  let p = titleInflight.get(batchKey);
  if (!p) {
    p = (async () => {
      const m = new Map<number, string>();
      let degraded = false;
      try {
        const res = await aiBgPost<{ items: { index: number; title: string | null }[] }>('/ai/simplify-titles', {
          items: missingItems,
        });
        for (const resItem of res.items ?? []) {
          const origIdx = missingIdx[resItem.index];
          const src = missingItems[resItem.index];
          const clean = resItem.title?.trim();
          if (origIdx !== undefined && src && clean) {
            titleCache.set(`${src.kind}:${src.category ?? ''}:${src.note}`, clean);
            m.set(origIdx, clean);
          }
        }
      } catch {
        degraded = true;
      } finally {
        titleInflight.delete(batchKey);
      }
      return { map: m, degraded };
    })();
    titleInflight.set(batchKey, p);
  }
  const fetched = await p;
  for (const [k, v] of fetched.map) out.set(k, v);
  return { map: out, degraded: fetched.degraded };
}

export async function aiSimplifyTitles(
  items: Array<{ note: string; category?: string; kind: 'expense' | 'income' }>,
): Promise<Map<number, string>> {
  return (await aiSimplifyTitlesWithStatus(items)).map;
}

/** CSV 匯入：表頭無法被內建別名完整辨識時，請 Cilo 協助推測欄位對應（不計額度） */
export async function aiMapColumns(
  headers: string[],
  samples: string[][],
): Promise<Record<string, number>> {
  if (!aiEnabledLocally() || !headers.length || isAiCircuitOpen()) return {};
  try {
    const cleanHeaders = headers.slice(0, 40).map((h) => sanitizeForAi(h).slice(0, 60));
    const cleanSamples = samples.slice(0, 3).map((row) => row.slice(0, 40).map((c) => sanitizeForAi(c).slice(0, 60)));
    const res = await aiBgPost<{ mapping: Record<string, number> }>('/ai/map-columns', {
      headers: cleanHeaders,
      samples: cleanSamples,
    });
    return res.mapping ?? {};
  } catch {
    return {};
  }
}

export interface NormalizedMerchantSuggestion { raw: string; alias: string }

/** 商家別名正規化：把重複或冗長原始店名收斂成標準顯示名（不計額度，由使用者確認套用） */
export async function aiNormalizeMerchants(names: string[]): Promise<NormalizedMerchantSuggestion[]> {
  if (!aiEnabledLocally() || !names.length) return [];
  const clean = [...new Set(names.map((n) => sanitizeForAi(n).trim().slice(0, 60)).filter((n) => n.length >= 2))].slice(0, 60);
  if (!clean.length) return [];
  const res = await aiPost<{ items: NormalizedMerchantSuggestion[] }>('/ai/normalize-merchants', { names: clean });
  return res.items ?? [];
}

export interface InvoiceSplitSuggestion { note: string; amount: number; category: string }
export interface InvoiceClassifyValue { summary: string; category: string | null; splits: InvoiceSplitSuggestion[] }

/** 電子發票品項分類、白話摘要與可選拆帳建議（不計額度，不含發票號碼與個資） */
export async function aiClassifyInvoice(input: {
  store: string;
  total: number;
  currency: string;
  items: Array<{ name: string; amount: number }>;
  categories: string[];
}): Promise<InvoiceClassifyValue | null> {
  if (!aiEnabledLocally() || !input.items.length || !input.categories.length || !(input.total > 0) || isAiCircuitOpen()) return null;
  try {
    return await aiBgPost<InvoiceClassifyValue>('/ai/invoice-classify', {
      store: sanitizeForAi(input.store).slice(0, 80),
      total: input.total,
      currency: input.currency.slice(0, 3).toUpperCase(),
      items: input.items.slice(0, 40).map((it) => ({ name: sanitizeForAi(it.name).slice(0, 80), amount: Math.max(0, it.amount) })),
      categories: input.categories.slice(0, 120),
    });
  } catch {
    return null;
  }
}

export interface SuggestedRuleValue {
  keyword: string;
  exclude_keyword?: string | null;
  category: string;
  kind: 'expense' | 'income';
  reason: string;
}

/** 從近期手動修正紀錄提煉觀察期（shadow）規則建議（不計額度） */
export async function aiSuggestRules(
  corrections: Array<{ text: string; before_category?: string; after_category: string; kind: 'expense' | 'income' }>,
  categories: string[],
): Promise<SuggestedRuleValue[]> {
  if (!aiEnabledLocally() || !corrections.length || !categories.length) return [];
  const res = await aiPost<{ items: SuggestedRuleValue[] }>('/ai/suggest-rules', {
    corrections: corrections.slice(0, 30).map((c) => ({
      text: sanitizeForAi(c.text).slice(0, 100),
      before_category: c.before_category ? sanitizeForAi(c.before_category).slice(0, 40) : '',
      after_category: c.after_category.slice(0, 40),
      kind: c.kind,
    })),
    categories: categories.slice(0, 120),
  });
  return res.items ?? [];
}

export interface InboxOpinionResultItem {
  index: number;
  verdict: 'book' | 'review' | 'skip_promo' | 'duplicate_hint';
  reason: string;
  confidence: 'high' | 'medium' | 'low';
}

/** 收件匣「規則＋AI 聯手單一第一意見」：僅提供精簡語意判斷，不覆寫硬性金額/重複安全閘門（不計額度） */
export async function aiInboxOpinions(
  items: Array<{ index: number; text: string; merchant: string; rule_reason: string; rule_amount?: number; rule_kind?: string }>,
): Promise<Map<number, InboxOpinionResultItem>> {
  const out = new Map<number, InboxOpinionResultItem>();
  if (!aiEnabledLocally() || !items.length || isAiCircuitOpen()) return out;
  try {
    const res = await aiBgPost<{ items: InboxOpinionResultItem[] }>('/ai/inbox-opinion', {
      items: items.slice(0, 20).map((it) => ({
        index: it.index,
        text: sanitizeForAi(it.text).slice(0, 240),
        merchant: sanitizeForAi(it.merchant).slice(0, 80),
        rule_reason: sanitizeForAi(it.rule_reason).slice(0, 120),
        ...(it.rule_amount && it.rule_amount > 0 ? { rule_amount: it.rule_amount } : {}),
        ...(it.rule_kind ? { rule_kind: it.rule_kind.slice(0, 20) } : {}),
      })),
    });
    for (const r of res.items ?? []) out.set(r.index, r);
  } catch {
    // 靜默降級回規則原因
  }
  return out;
}

export interface ReconcileCause { title: string; detail: string; action: string }
export interface ReconcileExplainValue { summary: string; causes: ReconcileCause[] }

/** 對帳差額白話歸因（不計額度，需開啟允許分析摘要資料，本機快取 24 小時） */
export async function aiExplainReconcile(
  input: {
    currency: string;
    difference: number;
    unmatched_stmt: string[];
    unmatched_ledger: string[];
    pending_inbox: string[];
    hints: string[];
  },
  force = false,
): Promise<Cached<ReconcileExplainValue>> {
  const payload = {
    currency: input.currency.slice(0, 3).toUpperCase(),
    difference: input.difference,
    unmatched_stmt: input.unmatched_stmt.slice(0, 20).map((s) => sanitizeForAi(s).slice(0, 80)),
    unmatched_ledger: input.unmatched_ledger.slice(0, 20).map((s) => sanitizeForAi(s).slice(0, 80)),
    pending_inbox: input.pending_inbox.slice(0, 15).map((s) => sanitizeForAi(s).slice(0, 80)),
    hints: input.hints.slice(0, 10).map((s) => sanitizeForAi(s).slice(0, 80)),
  };
  return cached(
    'reconcile-explain',
    payload,
    24 * HOUR,
    () => aiPost<ReconcileExplainValue & { quota?: AiQuota }>('/ai/reconcile-explain', payload),
    force,
  );
}
