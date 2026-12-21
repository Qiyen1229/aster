/**
 * 首頁對話框：一個輸入框處理三件事，先用規則（本機、免費、離線），規則做不到才請 AI。
 *   1. 記帳：「昨天午餐 150 刷玉山卡」→ 列出草稿，按「記帳」入帳（可復原）或帶入記帳面板確認
 *   2. 查帳：「上個月吃飯花多少」→ 規則直接回答，並可看符合的帳目
 *   3. 問 AI：「這個月哪裡花太多？」→ 依去識別化的收支統計回答（需在設定開啟，見 docs/AI.md）
 * 對話只存在記憶體（重新整理就清掉），不會寫入資料庫。AI 的輸出一律當純文字顯示。
 */
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAccounts, useCategories } from '@/app/hooks';
import { deleteTransactions, deleteTransfers } from '@/db/repo/ledger';
import { db } from '@/db/schema';
import { isQuestion, looksLikeAiQuestion } from '@/domain/nlquery';
import { isAggregationQuestion } from '@/domain/search';
import { formatMoney, toMinor } from '@/domain/money';
import { localDebtPlan, localEditPlan, looksLikeOperation } from '@/domain/agent/intent';
import type { NlQuery } from '@/domain/nlquery';
import { todayKey } from '@/domain/period';
import { currentScreen, useScreen } from '@/stores/screenContext';
import { aiDataEnabled, aiAsk, aiChatTalk, aiEnabledLocally, aiReceipt, quotaLabel, type ChatTurn } from '@/services/ai';
import { ask, followUp } from '@/services/nlquery';
import { resetVoiceAudio } from '@/services/voice';
import { bookDrafts, draftsFromText, draftsSmart, fallbackAccount, isScheduled, resolveDraft, scheduleDrafts, type ResolvedDraft } from '@/services/quickentry';
import { useSettings } from '@/stores/settings';
import { askConfirm, snackUndo, useUI } from '@/stores/ui';
import { AiMark, Icon } from '@/ui/Icon';
import { summarizePlan, type ResolvedStep } from '@/domain/agent/plan';
import type { AgentOpLog } from '@/services/agent';
import { PlanPreview } from '../ai/PlanPreview';
import { Sheet } from '@/ui/Sheet';
import { Switch } from '@/ui/controls';

import { nextSeq, useChat, type Msg, type Reply } from './aiChatStore';

const HAS_AMOUNT_HINT = /\d|[一二兩三四五六七八九十百千萬]/;
/** 在問「我的錢」（要看收支摘要才答得出來）：這類走「問 AI」（扣 1 點）；其餘一般對話走閒聊（不扣額度） */
const WANTS_DATA = /錢包|帳戶|餘額|資產|負債|淨值|存款|多少錢|有多少|花費|花了|開銷|支出|收入|預算|儲蓄|存錢|薪水|信用卡|銀行|現金|分析|檢討|財務|理財/;
/** 「怎麼…？」這類請教的問句，提到自己（我、預算、存、花、貸款…）才需要看他的收支；純知識問題走閒聊 */
const PERSONAL = /我|自己|預算|存|花|錢|貸款|房貸|薪|收入|支出|儲蓄|投資|退休|負擔|買得起|這個月|最近/;
const isDataTalk = (t: string, accountNames: string[]) => WANTS_DATA.test(t) || accountNames.some((n) => n && t.includes(n));
/** 「再來一杯」「同樣再記一筆」「同上」：照最近記下的那一筆（或幾筆）再記一次，日期改成今天 */
const REPEAT_RE = /^(再|又)(來|記|買|喝|吃)?(一|1)?(杯|筆|份|個|次|碗|瓶|包|盒|罐)(一樣的?)?$|^(同樣|一樣)的?(再)?(記|來)?(一筆|一次)?$|^同上$/;

/** 這次對話前面的幾句（只有文字）：交給 AI 讓它聽得懂「那」「剛剛那個」；不含記帳卡、檢視卡，開新對話就清空 */
export function chatHistory(msgs: Msg[]): ChatTurn[] {
  return msgs
    .flatMap((m): ChatTurn[] => (m.role === 'user' ? [{ role: 'user', text: m.text }] : m.kind === 'text' && !m.streaming && m.text ? [{ role: 'ai', text: m.text }] : []))
    .slice(-8).map((x) => ({ role: x.role, text: x.text.slice(0, 400) }));
}
export interface ChatCtx { history?: ChatTurn[]; lastQuery?: NlQuery; lastBooked?: ResolvedDraft[] }

/** 本機規則 → 本機查帳與追問 → 問 AI（看你的收支，扣 1 點）→ 閒聊（一般問題，不扣額度）→ 說明怎麼開啟 */
const BALANCE_ASK_RE = /有多少錢|剩多少|餘額|還有多少|存款有多少|帳戶多少/;

/** 極輕量的本機離線帳戶餘額查詢（免連網、不扣 Cilo 額度） */
async function tryLocalAccountBalance(raw: string): Promise<Reply | null> {
  if (!BALANCE_ASK_RE.test(raw) || /分析|檢討|建議|比較|花多少|消費|支出|收入/.test(raw)) return null;
  const accs = (await db.accounts.toArray().catch(() => [])).filter((a) => !a.deletedAt && !a.archived);
  if (!accs.length) return null;
  const norm = raw.toLowerCase().replace(/\s+/g, '');
  const matched = accs
    .filter((a) => a.name.trim() && norm.includes(a.name.trim().toLowerCase().replace(/\s+/g, '')))
    .sort((a, b) => b.name.length - a.name.length);
  const { formatMoney } = await import('@/domain/money');
  if (matched.length === 1) {
    const a = matched[0];
    const label = a.isLiability ? (a.balanceMinor < 0 ? `目前應繳 ${formatMoney(-a.balanceMinor, a.currency)}` : `溢繳 ${formatMoney(a.balanceMinor, a.currency)}`) : `餘額 ${formatMoney(a.balanceMinor, a.currency)}`;
    return {
      role: 'ai', kind: 'text',
      text: `${a.name}${label}`,
      sub: '本機即時查詢，離線可用且不扣額度',
      link: { label: '查看帳戶明細', to: `/accounts/${a.id}` },
    };
  }
  if (/所有帳戶|全部帳戶|總餘額|帳戶餘額/.test(raw)) {
    const lines = accs.slice(0, 8).map((a) => `${a.name}：${formatMoney(a.balanceMinor, a.currency)}`);
    return {
      role: 'ai', kind: 'text',
      text: lines.join('\n') + (accs.length > 8 ? `\n…等共 ${accs.length} 個帳戶` : ''),
      sub: '本機即時查詢，離線可用且不扣額度',
      link: { label: '前往帳戶頁', to: '/accounts' },
    };
  }
  return null;
}

export async function respond(text: string, screen?: string, onPartial?: (text: string) => void, ctx: ChatCtx = {}): Promise<Reply> {
  const t = text.trim();
  const asking = isQuestion(t) || looksLikeAiQuestion(t);
  const history = ctx.history ?? [];

  // 查詢特定帳戶或所有帳戶餘額：本機離線即時回答，不依賴 AI 與額度
  const bal = await tryLocalAccountBalance(t);
  if (bal) return bal;

  // 修改／刪除「剛剛那筆」或記錄應收／應付（例如「欠爸爸500蝦皮」）：本機就看得懂，不用 AI——直接進操作助手預覽
  const quick = localEditPlan(t) ?? localDebtPlan(t, todayKey());
  if (quick) {
    try {
      const { previewPlan } = await import('@/services/agent');
      return { role: 'ai', kind: 'agent', summary: quick.summary, steps: await previewPlan(quick.steps), raw: quick.steps, quota: '本機規劃，不扣額度' };
    } catch (e) {
      return { role: 'ai', kind: 'text', text: (e as Error).message };
    }
  }

  // 要整理帳本（批次改分類、設預算、建週期、提前還款、改／刪帳目）：交給操作助手——先預覽影響、你確認才執行、可一鍵還原
  if (looksLikeOperation(t)) {
    if (!aiEnabledLocally()) return { role: 'ai', kind: 'text', text: '整理帳本的操作需要開啟 Cilo（它只負責規劃，執行前一定先給你預覽）。', link: { label: '前往 Cilo設定', to: '/settings/ai' } };
    // 直接在對話裡規劃並預覽：確認執行、一鍵還原都在這個泡泡完成（AI 只規劃；預覽與執行在本機）
    try {
      const [{ aiAgentPlan }, { previewPlan }] = await Promise.all([import('@/services/ai'), import('@/services/agent')]);
      const r = await aiAgentPlan(t, screen, onPartial ? (summary) => onPartial(`正在規劃：${summary}`) : undefined);
      return { role: 'ai', kind: 'agent', summary: r.plan.summary, steps: await previewPlan(r.plan.steps), raw: r.plan.steps, quota: quotaLabel(r.quota) };
    } catch (e) {
      return { role: 'ai', kind: 'text', text: (e as Error).message };
    }
  }

  // 「再來一杯」：照最近記下的那一筆再記一次（今天），一樣先給草稿卡讓你確認
  if (ctx.lastBooked?.length && REPEAT_RE.test(t.replace(/\s/g, ''))) {
    const today = todayKey();
    return { role: 'ai', kind: 'entries', drafts: ctx.lastBooked.map((d) => ({ ...d, date: today, dateGiven: false, time: undefined })), via: 'rule', sub: '照上一筆再記一次，日期是今天' };
  }

  // 接續上一個查詢的追問：「那上個月呢」「只看信用卡」「跟上個月比」（本機運算）
  if (ctx.lastQuery) {
    const f = await followUp(t, ctx.lastQuery).catch(() => null);
    if (f) {
      useChat.setState({ lastQuery: f.fu.query });
      return { role: 'ai', kind: 'text', text: f.answer.answer, sub: f.answer.detail, link: f.answer.items.length ? { label: `查看符合的 ${f.answer.items.length} 筆帳目`, to: `/search?q=${encodeURIComponent(t)}` } : undefined };
    }
  }

  // 先當記帳：「昨天午餐 150」這類說法帶有日期詞，isQuestion 會誤判成查帳，所以只要有金額、又不是統計問法（多少、幾次、最大…）就先試著記帳
  if (!isAggregationQuestion(t) && !looksLikeAiQuestion(t)) {
    const drafts = await draftsFromText(t).catch(() => []);
    if (drafts.length) return { role: 'ai', kind: 'entries', drafts, via: 'rule' };
  }
  if (isQuestion(t)) {
    const a = await ask(t).catch(() => null);
    if (a) useChat.setState({ lastQuery: a.query });
    // 規則查到 0 筆、而且 AI 可以回答時，交給 AI（例如「這個月哪裡花太多？」會被規則誤認成關鍵字「太多」）
    if (a && (a.items.length > 0 || !aiDataEnabled())) return { role: 'ai', kind: 'text', text: a.answer, sub: a.detail, link: a.items.length ? { label: `查看符合的 ${a.items.length} 筆帳目`, to: `/search?q=${encodeURIComponent(t)}` } : undefined };
  }
  // 問到自己的錢（統計問句、分析、帳戶…）→ 問 AI（會送去識別化的統計、扣 1 點）；打招呼、閒聊、一般知識 → 閒聊（不送帳務資料、不扣額度）
  const accountNames = asking || !HAS_AMOUNT_HINT.test(t) ? (await db.accounts.toArray().catch(() => [])).map((a) => a.name) : [];
  const dataTalk = isQuestion(t) || isDataTalk(t, accountNames) || (looksLikeAiQuestion(t) && PERSONAL.test(t));
  if (dataTalk && aiDataEnabled()) {
    try {
      const r = await aiAsk(t, screen, onPartial, history);
      return { role: 'ai', kind: 'text', text: r.value.answer, followups: r.value.followups, sub: r.cached ? '使用先前的回答（未扣額度）' : r.quota ? quotaLabel(r.quota) : undefined };
    } catch (e) {
      return { role: 'ai', kind: 'text', text: (e as Error).message };
    }
  }
  if (!dataTalk && aiEnabledLocally() && HAS_AMOUNT_HINT.test(t) && !looksLikeAiQuestion(t)) {
    const r = await draftsSmart(t);
    if (r.list.length) return { role: 'ai', kind: 'entries', drafts: r.list, via: r.usedAi ? 'ai' : 'rule', sub: r.quotaText };
    if (r.aiNote) return { role: 'ai', kind: 'text', text: `我看不懂這句話。${r.aiNote}` };
  }
  if (aiEnabledLocally()) {
    // 其餘一律盡量回答（閒聊不扣額度）；問到自己的錢但沒開「允許分析收支統計」時，照樣回答一般性的部分，並明說看不到他的資料
    try {
      const r = await aiChatTalk(t, onPartial, history);
      return {
        role: 'ai', kind: 'text', text: r.answer, followups: r.followups,
        sub: dataTalk ? '未開啟「允許 Cilo 分析收支統計」，僅能提供一般性回答。' : undefined,
        link: dataTalk ? { label: '前往 Cilo設定', to: '/settings/ai' } : undefined,
      };
    } catch (e) {
      return { role: 'ai', kind: 'text', text: (e as Error).message };
    }
  }
  return {
    role: 'ai', kind: 'text',
    text: asking || dataTalk
      ? '這個問題我用規則回答不了。到「設定 → Cilo」開啟 Cilo 並允許分析收支統計，就可以問更複雜的問題。'
      : '我沒有聽出金額。可以試試「午餐 120」「昨天計程車兩百三」，或問「上個月吃飯花多少」。開啟 Cilo 後也能聊天、問更複雜的問題。',
    link: { label: '前往 Cilo設定', to: '/settings/ai' },
  };
}

async function send(text: string, opts: { open?: boolean } = {}) {
  const t = text.trim();
  const st = useChat.getState();
  if (!t || st.busy) return;
  const pending = nextSeq();
  useChat.setState((s) => ({ ...(opts.open === false ? {} : { open: true }), busy: true, msgs: [...s.msgs.slice(-30), { id: nextSeq(), role: 'user', text: t }, { id: pending, role: 'ai', kind: 'pending' }] }));
  try {
    // 「📍 目前畫面」：使用者沒有按掉、而且這句話會送去 AI 時才附上（記帳與規則查帳是本機處理，用不到）
    // 問 AI 的回答是串流的：文字一生出來就顯示在這個泡泡裡（尾端有游標），寫完再換成完整結果（含建議追問與額度）
    const onPartial = (partial: string) => useChat.getState().patch(pending, { role: 'ai', kind: 'text', text: partial, streaming: true } as Partial<Msg>);
    const r = await respond(t, st.attach && aiEnabledLocally() ? currentScreen() || undefined : undefined, onPartial, { history: chatHistory(st.msgs), lastQuery: st.lastQuery, lastBooked: st.lastBooked });
    useChat.getState().patch(pending, { ...r, streaming: false } as Partial<Msg>);
  } catch (e) {
    useChat.getState().patch(pending, { role: 'ai', kind: 'text', text: (e as Error).message, streaming: false } as Partial<Msg>);
  } finally { useChat.setState({ busy: false }); }
}

/** 一次最多辨識幾張收據（每張 2 點 AI 額度，上限避免一不小心把額度用光） */
const MAX_BATCH = 8;

/**
 * 收據批次：一次丟好幾張收據／發票照片，逐張辨識（進度顯示在泡泡裡，視窗關掉也會繼續），
 * 全部辨識完放在同一張草稿卡，每一筆可以取消勾選，再一次記帳。某一張失敗不影響其他張，失敗的會列在卡片底下。
 */
async function sendImages(files: File[]) {
  const st = useChat.getState();
  if (st.busy || !files.length) return;
  const list = files.slice(0, MAX_BATCH);
  const pending = nextSeq();
  const patchPending = (p: object) => useChat.getState().patch(pending, p as Partial<Msg>);
  if (!aiEnabledLocally()) {
    useChat.setState((s) => ({ msgs: [...s.msgs.slice(-30), { id: nextSeq(), role: 'user', text: `📷 ${list.length > 1 ? `${list.length} 張收據` : list[0].name || '收據照片'}` }, { id: pending, role: 'ai', kind: 'text', text: '拍照記帳需要開啟 Cilo（照片縮小後送出，不會保存在伺服器）。', link: { label: '前往 Cilo設定', to: '/settings/ai' } }] }));
    return;
  }
  // 超過 2 張要先確認額度：一張 2 點，不要讓人不知不覺用掉一堆
  if (list.length > 2 && !(await askConfirm({ title: `辨識 ${list.length} 張收據？`, message: `每張用 2 點 Cilo 額度，共 ${list.length * 2} 點。失敗的不扣額度。`, confirmText: '開始辨識', cancelText: '取消' }))) return;
  useChat.setState((s) => ({ busy: true, msgs: [...s.msgs.slice(-30), { id: nextSeq(), role: 'user', text: `📷 ${list.length > 1 ? `${list.length} 張收據` : list[0].name || '收據照片'}${files.length > list.length ? `（一次最多 ${MAX_BATCH} 張，其餘 ${files.length - list.length} 張略過）` : ''}` }, { id: pending, role: 'ai', kind: 'pending' }] }));
  const drafts: ResolvedDraft[] = [];
  const fails: string[] = [];
  let quota = '';
  try {
    const fb = await fallbackAccount();
    for (let i = 0; i < list.length; i++) {
      if (list.length > 1) patchPending({ role: 'ai', kind: 'text', text: `辨識收據 ${i + 1}／${list.length}…（已讀到 ${drafts.length} 筆）` });
      try {
        const r = await aiReceipt(list[i]);
        quota = quotaLabel(r.quota);
        const found = await Promise.all(r.drafts.map((d) => resolveDraft(d, fb)));
        if (!found.length) fails.push(`${list[i].name || `第 ${i + 1} 張`}：看不出消費金額`);
        drafts.push(...found);
      } catch (e) {
        const msg = (e as Error).message;
        fails.push(`${list[i].name || `第 ${i + 1} 張`}：${msg}`);
        if (/額度|quota/i.test(msg)) { fails.push(`額度用完了，剩下 ${list.length - i - 1} 張沒有辨識`); break; }
      }
    }
    const note = fails.length ? `\n沒有辨識到的：${fails.join('；')}` : '';
    patchPending(drafts.length
      ? { role: 'ai', kind: 'entries', drafts, via: 'ai', sub: `${quota}　Cilo 可能看錯，建議先看過金額再記帳${list.length > 1 ? '；不要的那筆把開關關掉' : '，或「帶入記帳面板」確認'}。${note}` }
      : { role: 'ai', kind: 'text', text: list.length > 1 ? `這 ${list.length} 張都看不出消費金額，請拍清楚一點或改用打字記帳。${note}` : fails[0]?.split('：').slice(1).join('：') || '看不出這張照片的消費金額，請拍清楚一點或改用打字記帳。' });
  } catch (e) {
    patchPending({ role: 'ai', kind: 'text', text: (e as Error).message });
  } finally { useChat.setState({ busy: false }); }
}

// ───────────── 對話彈窗 ─────

export function AgentBubble({ m }: { m: Extract<Msg, { kind: 'agent' }> }) {
  const [busy, setBusy] = useState(false);
  const [recomputing, setRecomputing] = useState(false);
  // 單步勾選／略過：略過的步驟用 AI 規劃的原始步驟在本機重新預覽（後面步驟的餘額與持股模擬會跟著變），不必再問 AI、不扣額度
  const [off, setOff] = useState<Set<number>>(new Set());
  const [live, setLive] = useState<ResolvedStep[]>(m.steps);
  const seqRef = useRef(0);
  const patch = (p: Partial<Extract<Msg, { kind: 'agent' }>>) => useChat.getState().patch(m.id, p as Partial<Msg>);
  const diff = summarizePlan(live);
  let j = 0;
  const display = m.raw.map((_, i) => (off.has(i) ? m.steps[i] : live[j++] ?? m.steps[i]));
  const toggle = async (i: number) => {
    if (busy) return;
    const prevOff = off;
    const next = new Set(off);
    if (next.has(i)) next.delete(i); else next.add(i);
    setOff(next);
    setRecomputing(true);
    const seq = ++seqRef.current;
    try {
      const { previewPlan } = await import('@/services/agent');
      const res = await previewPlan(m.raw.filter((_, k) => !next.has(k)));
      if (seq !== seqRef.current) return;
      setLive(res);
    } catch (e) {
      if (seq === seqRef.current) {
        setOff(prevOff);
        patch({ note: `預覽重算失敗：${(e as Error).message}` });
      }
    } finally {
      if (seq === seqRef.current) {
        setRecomputing(false);
      }
    }
  };
  const run = async () => {
    if (recomputing || busy) return;
    setBusy(true);
    try {
      const { applyPlan } = await import('@/services/agent');
      const log = await applyPlan(live, m.summary, String(m.id));
      patch({ phase: 'done', opId: log.id, note: [`已完成本機操作（${log.titles.length} 項）`, ...(log.warnings ?? [])].join('；') });
    } catch (e) {
      patch({ note: `未完成執行：${(e as Error).message}` });
      try {
        const { previewPlan } = await import('@/services/agent');
        setLive(await previewPlan(m.raw.filter((_, k) => !off.has(k))));
        patch({ note: `未完成執行：${(e as Error).message}。已更新預覽，請核對後再確認` });
      } catch { /* 保留原錯誤，讓使用者重新送出 */ }
    } finally { setBusy(false); }
  };
  const undo = async () => {
    if (!m.opId) return;
    setBusy(true);
    try {
      const { undoOp } = await import('@/services/agent');
      const r = await undoOp(m.opId);
      patch({ phase: 'undone', note: r.skipped ? `已還原 ${r.restored} 筆；${r.skipped} 筆在執行後又被你改過，沒有動它` : `已還原 ${r.restored} 筆` });
    } catch (e) { patch({ note: (e as Error).message }); } finally { setBusy(false); }
  };
  return (
    <div className="agent-preview">
      <div className="row-title" style={{ whiteSpace: 'normal' }}>執行預覽{m.summary ? `：${m.summary}` : ''}</div>
      <PlanPreview steps={display} summarySteps={live} off={off} onToggle={m.phase || busy ? undefined : (i) => void toggle(i)} />
      {!m.phase && (
        <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
          <button className="btn secondary small" style={{ flex: 1 }} disabled={busy || recomputing} onClick={() => patch({ phase: 'cancelled', note: '已取消，沒有改動任何資料' })}>取消</button>
          <button className="btn small" style={{ flex: 2 }} disabled={busy || recomputing || !diff.executable} onClick={() => void run()}>
            {recomputing ? '試算中…' : diff.executable ? `確認執行（${diff.executable} 項）` : diff.readonly ? '這是試算，不需要執行' : '沒有可以執行的步驟'}
          </button>
        </div>
      )}
      {m.phase === 'done' && <button className="btn small tinted" style={{ marginTop: 10 }} disabled={busy} onClick={() => void undo()}>✅ 已執行・一鍵還原</button>}
      {m.note && <p className="row-sub" style={{ whiteSpace: 'normal' }}>{m.note}</p>}
      {!m.phase && <p className="row-sub" style={{ whiteSpace: 'normal' }}>{m.quota}　本機帳務與還原紀錄一起儲存；伺服器通知清除另行回報結果。7 天內可還原未被後續修改的資料，略過的通知無法還原。</p>}
    </div>
  );
}

function EntriesBubble({ m }: { m: Extract<Msg, { kind: 'entries' }> }) {
  const accounts = useAccounts(true);
  const cats = useCategories();
  const base = useSettings((s) => s.baseCurrency);
  const [busy, setBusy] = useState(false);
  // 多筆草稿（一句話記好幾筆、收據批次）：每筆可以取消勾選，只記勾選的
  const [off, setOff] = useState<Set<number>>(new Set());
  // 排程到期後要不要先確認：預設要確認；選「直接記」就由 App 在那個時間自動入帳（記住上次的選擇）
  const [auto, setAuto] = useState(() => { try { return localStorage.getItem('aster.sched.auto') === '1'; } catch { return false; } });
  const pickAuto = (v: boolean) => { setAuto(v); try { localStorage.setItem('aster.sched.auto', v ? '1' : '0'); } catch { /* 忽略 */ } };
  const chosen = m.drafts.filter((_, i) => !off.has(i));
  const multi = m.drafts.length > 1;
  // 日期在未來（或今天還沒到的時間）的那幾筆：建成「單次排程」，到時候通知你、在收件匣按一下才入帳；其他照常馬上記
  const sched = chosen.filter((d) => isScheduled(d));
  const allSched = sched.length === chosen.length && chosen.length > 0;
  const book = async (forceNow = false) => {
    if (!chosen.length) return;
    setBusy(true);
    try {
      const later = forceNow ? [] : sched;
      const now = chosen.filter((d) => !later.includes(d));
      const r = now.length ? await bookDrafts(now) : { txIds: [], transferIds: [] };
      const ruleIds = later.length ? await scheduleDrafts(later, { auto }) : [];
      useChat.getState().patch(m.id, { booked: true, scheduled: ruleIds.length > 0 && !now.length } as Partial<Msg>);
      if (now.length) useChat.setState({ lastBooked: now });
      snackUndo(ruleIds.length ? (now.length ? `已記下 ${now.length} 筆、排程 ${ruleIds.length} 筆` : `已排程 ${ruleIds.length} 筆，到時候通知你`) : `已記下 ${chosen.length} 筆`, async () => {
        if (r.txIds.length) await deleteTransactions(r.txIds);
        if (r.transferIds.length) await deleteTransfers(r.transferIds);
        if (ruleIds.length) {
          const { deleteInstallment, deleteRecurringRule } = await import('@/db/repo/plan');
          const { db } = await import('@/db/schema');
          for (const id of ruleIds) {
            if (await db.installments.get(id)) await deleteInstallment(id);
            else await deleteRecurringRule(id);
          }
        }
        useChat.getState().patch(m.id, { booked: false, scheduled: false } as Partial<Msg>);
      });
    } catch (e) { useUI.getState().showSnack({ text: (e as Error).message }); } finally { setBusy(false); }
  };
  const toPanel = () => {
    const d = m.drafts[0];
    useChat.getState().setOpen(false);
    useUI.getState().openAdd({ mode: d.kind, amount: String(d.amount), categoryId: d.categoryId, accountId: d.accountId, toAccountId: d.toAccountId, note: d.note, date: d.date });
  };
  return (
    <div>
      <div>{m.via === 'ai' ? <><AiMark /> Cilo 幫你整理成這樣：</> : '看起來是這幾筆：'}</div>
      <div className="list" style={{ marginTop: 6 }}>
        {m.drafts.map((d, i) => (
          <div key={i} className="row" style={off.has(i) ? { opacity: 0.45 } : undefined}>
            {multi && !m.booked && <Switch checked={!off.has(i)} label={`記這一筆：${d.note || formatMoney(toMinor(d.amount, d.currency ?? base), d.currency ?? base, { decimals: 0 })}`}
              onChange={(v) => setOff((o) => { const n = new Set(o); if (v) n.delete(i); else n.add(i); return n; })} />}
            <span className="row-main">
              <span className="row-title num">{d.kind === 'income' ? '＋' : d.kind === 'transfer' ? '↔ ' : '－'}{formatMoney(toMinor(d.amount, d.currency ?? base), d.currency ?? base, { decimals: 0 })}　{d.note || (d.kind === 'transfer' ? '轉帳' : '')}</span>
              <span className="row-sub" style={{ display: 'block' }}>
                {d.kind === 'transfer' ? `${accounts.map.get(d.accountId)?.name ?? ''} → ${accounts.map.get(d.toAccountId ?? '')?.name ?? ''}` : `${cats.map.get(d.categoryId ?? '')?.name ?? '其他'}　${accounts.map.get(d.accountId)?.name ?? ''}`}　{d.date}{d.time ? ` ${d.time}` : ''}{isScheduled(d) ? '　⏰ 排程' : ''}
              </span>
            </span>
          </div>
        ))}
      </div>
      <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
        {m.booked ? <span className="muted">{m.scheduled ? '⏰ 已排程，到時候通知你' : '✅ 已記帳'}</span>
          : <button className="btn small" disabled={busy || !chosen.length} onClick={() => void book()}>{allSched ? `排程提醒（${chosen.length} 筆）` : `記帳（${chosen.length} 筆）`}</button>}
        {!m.booked && sched.length > 0 && <button className="btn small tinted" disabled={busy} onClick={() => void book(true)}>現在就記</button>}
        {!m.booked && m.drafts.length === 1 && <button className="btn small tinted" onClick={toPanel}>帶入記帳面板</button>}
      </div>
      {!m.booked && sched.length > 0 && (
        <div style={{ marginTop: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <Switch checked={auto} label="到時候直接幫我記，不用再確認" onChange={pickAuto} />
            <span>到時候直接幫我記，不用再確認</span>
          </div>
          <div className="row-sub" style={{ whiteSpace: 'normal' }}>
            {auto
              ? '到那天' + (sched[0].time ? '（那個時間）' : '') + '會先通知你；App 在那個時間之後開啟（或正開著）就自動入帳。資料存在你的裝置上，所以需要開啟 App 才會寫入。'
              : '到那天' + (sched[0].time ? '（那個時間）' : '') + '會通知你，在收件匣按一下才記下。餘額現在不受影響。'}
          </div>
        </div>
      )}
      {m.sub && <div className="row-sub">{m.sub}</div>}
    </div>
  );
}

/** 空白畫面最多顯示 6 個建議膠囊：畫面專屬（最多 3）＋範例句 */
const MAX_CHIPS = 6;
const CHAT_EXAMPLES = [
  '昨天午餐 150',
  '這個月哪裡花太多？',
  '把上個月 Uber 歸到交通，並設交通每月預算 3000',
  '我今天領年終 20 萬進台新，拿 5 萬還信貸',
  '以後只要出現 Uber 就自動歸到交通',
  '我今年股利會被扣二代健保嗎？',
];

interface ScreenChip { label: string; text: string; /** true＝只把文字填進輸入框（還要補上金額或對象），不直接送出 */ fill?: boolean }
/** 依「目前畫面」插在最上面的專屬晶片：讓人知道現在可以直接講「這檔」「這個帳戶」（本機規則產生，不用 AI） */
function screenChips(screen: string): ScreenChip[] {
  if (screen.startsWith('個股頁')) return [
    { label: '買 1 張這檔股票', text: '買 1 張這檔股票' }, { label: '賣 1 張這檔股票', text: '賣 1 張這檔股票' }, { label: '這檔佔投資組合多少？', text: '這檔佔我投資組合多少？' },
  ];
  if (screen.startsWith('帳戶明細頁')) return [
    { label: '從這個帳戶轉 1 萬到…', text: '從這個帳戶轉 1 萬到', fill: true }, { label: '這個帳戶最近花在哪？', text: '這個帳戶最近花在哪？' },
  ];
  if (screen.startsWith('專案與預算 → 應收應付') || screen.startsWith('專案與預算 → 週期與借貸')) return [{ label: '把欠款結清', text: '把欠 的款項結清', fill: true }];
  if (screen.startsWith('專案與預算 → 目標')) return [{ label: '存 5000 進目標', text: '存 5000 進目標', fill: true }];
  if (screen.startsWith('專案與預算 → 預算')) return [{ label: '哪些預算快超支了？', text: '哪些預算快超支了？' }];
  if (screen.startsWith('投資：')) return [{ label: '買 1000 股…', text: '買 1000 股 ', fill: true }];
  if (screen.startsWith('報表：')) return [{ label: '哪裡花太多？', text: '這個月哪裡花太多？' }];
  if (screen.startsWith('帳目列表')) return [{ label: '這些帳目合計多少？', text: '目前篩選的這些帳目合計多少？' }];
  return [];
}

// 語音輸入（瀏覽器的 SpeechRecognition；iOS Safari 14.5+ 有）：講完把文字填進輸入框，確認後再送出
type SpeechRec = { lang: string; interimResults: boolean; maxAlternatives: number; start: () => void; onresult: ((e: { results: { 0: { 0: { transcript: string } } } }) => void) | null; onend: (() => void) | null; onerror: (() => void) | null };
const SpeechCtor: (new () => SpeechRec) | undefined = typeof window === 'undefined' ? undefined
  : (window as unknown as { SpeechRecognition?: new () => SpeechRec; webkitSpeechRecognition?: new () => SpeechRec }).SpeechRecognition
    ?? (window as unknown as { webkitSpeechRecognition?: new () => SpeechRec }).webkitSpeechRecognition;

/**
 * 對話內容（首頁彈出的對話視窗與 Cilo 頁共用同一份對話）：
 * 記帳、查帳、問 AI、用說的整理帳本（先預覽、確認才執行、可一鍵還原）全部在同一個輸入框，由 respond() 分流。
 */
export function ChatPanel({ onLeave, autoFocus }: { onLeave?: () => void; autoFocus?: boolean }) {
  const navigate = useNavigate();
  const { open, msgs, busy } = useChat();
  const [q, setQ] = useState('');
  const [ops, setOps] = useState<AgentOpLog[]>([]);
  const [listening, setListening] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const aiOn = useSettings((s) => !!s.ai?.enabled);
  const fullScreen = useScreen((s) => s.detail ?? s.routeLabel);
  const screen = fullScreen.slice(0, 60);
  const attach = useChat((s) => s.attach);
  const pendingText = useChat((s) => s.pending);
  const chatBusy = useChat((s) => s.busy);
  const recRef = useRef<any>(null);
  const isCoarse = typeof window !== 'undefined' && !!window.matchMedia?.('(pointer: coarse)').matches;
  const scrollListBottom = () => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  };
  useEffect(() => { if (open) scrollListBottom(); }, [open, msgs]);
  useEffect(() => {
    if (!open) return;
    const vv = window.visualViewport;
    if (!vv) return;
    const onVv = () => scrollListBottom();
    vv.addEventListener('resize', onVv);
    return () => vv.removeEventListener('resize', onVv);
  }, [open]);
  const stopMic = () => {
    const r = recRef.current;
    recRef.current = null;
    if (r) {
      r.onend = r.onerror = r.onresult = null;
      // iOS 用 stop()：abort() 會鎖死 PWA 音訊引擎，連帶語音記帳也收不到聲音
      try { r.stop(); } catch { /* 已停止 */ }
      resetVoiceAudio();
      setListening(false);
    }
  };
  useEffect(() => {
    if (!open) stopMic();
  }, [open]);
  useEffect(() => stopMic, []);
  // 別處（搜尋頁、預算頁、舊連結）請對話框代送的一句話：對話視窗載入且閒置時自動送出
  useEffect(() => {
    if (pendingText && !chatBusy) { useChat.setState({ pending: null }); void send(pendingText); }
  }, [pendingText, chatBusy]);
  // 最近 7 天執行過的操作（存在本機，重開 App、清除對話後也還找得到）：隨時可一鍵還原
  const reloadOps = () => { void import('@/services/agent').then((m) => m.listAgentOps()).then(setOps).catch(() => undefined); };
  useEffect(() => { if (open) reloadOps(); }, [open, msgs]);
  const listen = () => {
    if (!SpeechCtor || listening) return;
    const rec = new SpeechCtor();
    recRef.current = rec;
    rec.lang = 'zh-TW'; rec.interimResults = false; rec.maxAlternatives = 1;
    rec.onresult = (e) => setQ((v) => `${v ? `${v} ` : ''}${e.results[0][0].transcript}`.slice(0, 300));
    rec.onend = () => { setListening(false); recRef.current = null; resetVoiceAudio(); inputRef.current?.focus(); };
    rec.onerror = () => { setListening(false); recRef.current = null; resetVoiceAudio(); useUI.getState().showSnack({ text: '語音辨識失敗，請確認已允許麥克風' }); };
    setListening(true);
    try {
      rec.start();
    } catch {
      setListening(false);
      recRef.current = null;
      resetVoiceAudio();
      useUI.getState().showSnack({ text: '語音引擎忙線中，請稍候再點一次麥克風' });
    }
  };
  const chips = screenChips(fullScreen);
  const pickChip = (c: ScreenChip) => { if (c.fill) { setQ(c.text); inputRef.current?.focus(); } else go(c.text); };
  const undoHistory = async (id: string) => {
    try {
      const { undoOp } = await import('@/services/agent');
      const r = await undoOp(id);
      useUI.getState().showSnack({ text: r.skipped ? `已還原 ${r.restored} 筆；${r.skipped} 筆在執行後又被你改過，沒有動它` : `已還原 ${r.restored} 筆` });
    } catch (e) { useUI.getState().showSnack({ text: (e as Error).message }); }
    reloadOps();
  };
  const go = (text: string) => void send(text);
  const submit = (e: React.FormEvent) => { e.preventDefault(); const t = q; setQ(''); go(t); };

  return (
    <div className="chat-wrap">
      <div ref={listRef} className="chat-list" role="log" aria-live="polite">
        {!msgs.length && (
          <div className="chat-welcome">
            <div className="chat-welcome-head">
              <div className="chat-welcome-title">Cilo 一站整合式財務助手</div>
              <div className="chat-welcome-sub">一句話記帳、查帳與消費週期分析、預算整理與收據辨識都在這裡</div>
            </div>
            {chips.length > 0 && (
              <div className="chat-welcome-group">
                <div className="chat-welcome-label">目前頁面建議</div>
                <div className="ask-examples">{chips.slice(0, 3).map((c) => <button key={c.label} className="pill ctx-chip" disabled={busy} onClick={() => pickChip(c)}>{c.label}</button>)}</div>
              </div>
            )}
            <div className="chat-welcome-group">
              <div className="chat-welcome-label">試試這樣問或記帳</div>
              <div className="ask-examples">{CHAT_EXAMPLES.slice(0, Math.max(2, MAX_CHIPS - Math.min(chips.length, 3))).map((x) => <button key={x} className="pill" disabled={busy} onClick={() => go(x)}>{x}</button>)}</div>
            </div>
          </div>
        )}
        {msgs.map((m) => m.role === 'user' ? (
          <div key={m.id} className="chat-msg me">{m.text}</div>
        ) : (
          <div key={m.id} className="chat-msg ai">
            {m.kind === 'pending' && <span className="muted">思考中…</span>}
            {m.kind === 'text' && (
              <>
                <div style={{ whiteSpace: 'pre-wrap' }}>{m.text}{m.streaming && <span className="stream-caret" aria-hidden="true" />}</div>
                {m.sub && <div className="row-sub" style={{ whiteSpace: 'normal' }}>{m.sub}</div>}
                {m.link && <button className="btn small tinted" style={{ marginTop: 6 }} onClick={() => { onLeave?.(); navigate(m.link!.to); }}>{m.link.label}</button>}
                {!!m.followups?.length && (
                  <div className="chat-followups">
                    <span className="chat-followups-label">接續建議</span>
                    <div className="ask-examples">
                      {m.followups.map((f) => <button key={f} className="pill chat-followup-chip" disabled={busy} onClick={() => go(f)}>{f}</button>)}
                    </div>
                  </div>
                )}
              </>
            )}
            {m.kind === 'entries' && <EntriesBubble m={m} />}
            {m.kind === 'agent' && <AgentBubble m={m} />}
          </div>
        ))}
        <div ref={end} />
      </div>
      {ops.length > 0 && (
        <details className="agent-history" style={{ margin: '4px 8px' }}>
          <summary>最近的操作（{ops.length}，7 天內可還原）</summary>
          {ops.map((h) => (
            <div key={h.id} className="row" style={{ gap: 8 }}>
              <span className="row-main">
                <span className="row-title" style={{ whiteSpace: 'normal' }}>{h.summary}</span>
                <span className="row-sub" style={{ display: 'block', whiteSpace: 'normal' }}>{new Date(h.at).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}　{h.titles.join('；')}</span>
              </span>
              {h.undoneAt ? <span className="muted">已還原</span> : <button className="btn small tinted" onClick={() => void undoHistory(h.id)}>還原</button>}
            </div>
          ))}
        </details>
      )}
      {aiOn && screen && (
        <button className={`screen-chip${attach ? ' on' : ''}`} type="button" aria-pressed={attach} onClick={() => useChat.getState().setAttach(!attach)}
          title={attach ? '問 Cilo 時會一併送出這段畫面摘要（只有名稱與統計數字）；點一下取消' : '點一下，問 Cilo 時附上目前畫面'}>
          📍 {attach ? `目前畫面：${screen}` : '不附上目前畫面'}{attach && <span aria-hidden="true"> ✕</span>}
        </button>
      )}
      <form className="chat-input" onSubmit={submit}>
        <input ref={fileRef} type="file" accept="image/*" multiple hidden onChange={(e) => { const fs = [...(e.target.files ?? [])]; if (fileRef.current) fileRef.current.value = ''; if (fs.length) void sendImages(fs); }} />
        <button className="icon-btn plain" type="button" aria-label="拍照或選擇收據照片（可一次選多張）" disabled={busy} onClick={() => fileRef.current?.click()}><Icon name="camera" size={20} /></button>
        {SpeechCtor && <button className="icon-btn plain" type="button" aria-label="語音輸入" aria-pressed={listening} disabled={busy} onClick={listen}
          style={listening ? { background: 'var(--danger)', color: 'var(--on-danger, #fff)' } : undefined}><Icon name="mic" size={20} /></button>}
        <input ref={inputRef} value={q} onChange={(e) => setQ(e.target.value)} maxLength={300} enterKeyHint="send" aria-label="輸入訊息" placeholder="記帳、查帳、問或整理帳本" autoFocus={autoFocus && !isCoarse} />
        <button className="btn small" type="submit" disabled={busy || !q.trim()}>送出</button>
      </form>
    </div>
  );
}

export function AiChatSheet() {
  const { open, msgs, setOpen, clear } = useChat();
  return (
    <Sheet open={open} onClose={() => setOpen(false)} title="Cilo 助手" full variant="rise"
      right={msgs.length ? <button className="accent" onClick={clear}>清除</button> : undefined}>
      <ChatPanel onLeave={() => setOpen(false)} autoFocus />
    </Sheet>
  );
}
