import type { InboxBlockRule, InboxSettings } from '@/db/repo/settings';
import type { InboxRaw, NoticeVerdict } from './types';

/** LINE 裡視為「官方帳號」的發送者：只有這些名稱出現在訊息裡、且像交易通知，才當作消費通知 */
export const LINE_OFFICIAL_SENDERS = [
  'LINE Pay', 'LINEPay', 'LINE錢包', 'LINE 錢包', 'LINE Bank', 'LINEBank', '街口', '街口支付', '悠遊付', '悠遊卡', '一卡通', 'iPASS', 'icash', '全支付', 'PXPay', '全聯', '歐付寶',
  '國泰世華', '國泰世華銀行', '國泰', '中國信託', '中國信託商業銀行', '中信', '玉山', '玉山銀行', '台新', '台新銀行', 'Richart', '富邦', '台北富邦', '台北富邦銀行', '富邦銀行',
  '永豐', '永豐銀行', '聯邦', '聯邦銀行', '兆豐', '兆豐銀行', '第一銀行', '華南', '合作金庫', '合庫', '彰化銀行', '彰銀', '凱基', '元大', '新光', '新光銀行',
  '星展', '星展銀行', '樂天', '渣打', '渣打銀行', '滙豐', '滙豐銀行', '匯豐', '匯豐銀行', '王道', '王道銀行', '陽信', '遠東商銀', '郵局', '台灣Pay', '台灣 Pay',
  '中華電信', '台灣大哥大', '遠傳電信',
];
export const TXN_WORDS = /消費|刷卡|扣款|付款成功|支付成功|交易成功|交易通知|授權|繳費成功|入帳|轉帳|退款|退刷|代扣|存款/;
/** 官方通知通常有【標題】、稱呼「您／貴客」，或銀行制式欄位（入帳時間／後四碼／新臺幣金額） */
const OFFICIAL_STYLE = /[【[][^】\]]{1,20}[】\]]|您|貴|(?:通知|明細|帳號|卡號|末四碼|後四碼|時間|金額)\s*[:：]|(?:新[台臺]幣|NT\$)\s*[\d,]+/;

/** 這則通知是不是來自 LINE 聊天（而不是 LINE Pay、LINE Bank 這類支付 App） */
export function isLineChat(card: string): boolean {
  const app = card.split('\n').map((s) => s.trim()).filter(Boolean).pop() ?? '';
  return /^line$/i.test(app) || (/\bLINE\b/i.test(app) && !/pay|bank|錢包|購物/i.test(app));
}

/** 是否為純支付轉發渠道（LINE錢包 / LINE Pay / Apple Pay / Google Pay / Samsung Pay 等），背後可能綁多張卡，不該綁死或誤認現金錢包 */
export function isPaymentRelayCard(card: string): boolean {
  const app = card.split('\n').map((s) => s.trim()).filter(Boolean).pop() ?? '';
  return /^(?:line\s*(?:錢包|pay)|apple\s*pay|google\s*pay|samsung\s*pay)$/i.test(app);
}

function parseLineSenderAndBody(text: string): { sender: string; body: string } | null {
  const norm = text.normalize('NFKC');
  const lines = norm.split('\n').map((s) => s.trim()).filter(Boolean);
  if (!lines.length) return null;
  if (lines.length >= 2) {
    const colon = lines[0].match(/^([^:：]{1,30})[:：]\s*(.+)$/);
    return {
      sender: (colon ? colon[1] : lines[0]).trim(),
      body: colon ? `${colon[2]}\n${lines.slice(1).join('\n')}` : lines.slice(1).join('\n'),
    };
  }
  const colon = lines[0].match(/^([^:：]{1,30})[:：]\s*(.+)$/);
  if (!colon) return null;
  return { sender: colon[1].trim(), body: colon[2] };
}

function isOfficialLineSender(sender: string): boolean {
  const norm = sender.normalize('NFKC').toLowerCase().trim();
  const stripped = norm.replace(/(?:商業)?銀行$|支付$|官方帳號$/, '').trim();
  return LINE_OFFICIAL_SENDERS.some((n) => {
    const target = n.normalize('NFKC').toLowerCase();
    return norm === target || (stripped.length >= 2 && stripped === target);
  });
}

/** LINE 訊息是否為重點官方帳號的交易通知（支援多行與單行「發送者：內容」，發送者名稱＋交易字眼＋官方格式三者缺一不可） */
export function isTrustedLineNotice(text: string): boolean {
  const parsed = parseLineSenderAndBody(text);
  if (!parsed) return false;
  if (!isOfficialLineSender(parsed.sender) || !TXN_WORDS.test(parsed.body)) return false;
  return OFFICIAL_STYLE.test(parsed.body)
    || (/(?:NT\$|NTD|TWD|USD|JPY|\$|元|圓)/.test(parsed.body) && /\d/.test(parsed.body));
}

/** 官方帳號的交易動作摘要通知（例如 LINE 卡片在 iOS 只顯示「中國信託：你有一筆入帳」，沒有金額） */
export function isOfficialLineActionNotice(text: string): boolean {
  const parsed = parseLineSenderAndBody(text);
  if (!parsed) return false;
  return isOfficialLineSender(parsed.sender) && TXN_WORDS.test(parsed.body);
}


function matchesList(it: Pick<InboxRaw, 'text' | 'merchant'> & { card?: string }, list: string[]): boolean {
  if (!list.length) return false;
  const hay = `${it.card ?? ''}\n${it.merchant ?? ''}\n${it.text ?? ''}`.normalize('NFKC').toLowerCase();
  return list.some((w) => {
    const n = w.trim().normalize('NFKC').toLowerCase();
    return n.length > 0 && hay.includes(n);
  });
}

export function matchesWhitelist(it: Pick<InboxRaw, 'text' | 'merchant'> & { card?: string }, whitelist: string[]): boolean {
  const names = (it.card ?? '').split('\n').map((s) => s.trim()).filter(Boolean);
  if (isLineChat(it.card ?? '')) {
    const lines = it.text.normalize('NFKC').split('\n').map((s) => s.trim()).filter(Boolean);
    names.length = 0;
    if (lines.length > 1) {
      const colon = lines[0].match(/^([^:：]{1,30})[:：]/);
      names.push(colon ? colon[1].trim() : lines[0]);
    } else if (lines.length === 1) {
      const colon = lines[0].match(/^([^:：]{1,30})[:：]/);
      if (colon) names.push(colon[1].trim());
    }
  }
  return names.some((name) => {
    const normName = name.normalize('NFKC').toLowerCase();
    return whitelist.some((w) => {
      const nw = w.trim().normalize('NFKC').toLowerCase();
      if (!nw) return false;
      return normName === nw || (nw.length >= 2 && normName.startsWith(nw));
    });
  });
}

/** 抓取收件匣通知前 4 個字作為白／黑名單自動相符標準（優先來源／LINE 發送者，其次商家／摘要／內文） */
export function inboxPrefix4(it: Pick<InboxRaw, 'text' | 'merchant'> & { card?: string }, draftNote?: string): string {
  let raw = '';
  if (isLineChat(it.card ?? '')) {
    const first = (it.text ?? '').normalize('NFKC').split('\n').map((s) => s.trim()).find(Boolean) ?? '';
    const colon = first.match(/^([^:：]{1,30})[:：]/);
    raw = colon ? colon[1].trim() : first;
  } else {
    raw = (it.card || it.merchant || draftNote || it.text || '').trim();
  }
  const cleaned = raw.normalize('NFKC').replace(/\s+/g, ' ').trim();
  return Array.from(cleaned).slice(0, 4).join('').trim();
}

/** 黑名單比對：發送者／商家／通知內容任一命中即自動略過並清除（過濾掉過短或過於寬泛的誤殺字首） */
export function matchesBlacklist(it: Pick<InboxRaw, 'text' | 'merchant'> & { card?: string }, blacklist: string[]): boolean {
  const safeList = blacklist.filter((w) => {
    const t = w.trim().normalize('NFKC');
    if (t.length < 2) return false;
    if (/^(?:您於\d+|[\d/:-]{2,}|【|\+886)$/.test(t)) return false;
    return true;
  });
  return matchesList(it, safeList);
}

const normalizeBlockValue = (s: string) => s.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();

const GENERIC_MESSAGING_APP_RE = /^(?:訊息|簡訊|messages?|sms|mail|gmail|outlook|whatsapp|telegram|messenger|wechat|微信)$/i;
const SORTED_OFFICIAL_SENDERS = [...LINE_OFFICIAL_SENDERS].sort((a, b) => b.length - a.length);

function extractTextSender(text: string): string {
  const norm = (text ?? '').normalize('NFKC').trim();
  if (!norm) return '';
  const firstLine = norm.split('\n').map((s) => s.trim()).find(Boolean) ?? '';
  const bracket = firstLine.match(/^[【[]([^】\]]{2,24})[】\]]/);
  if (bracket) return bracket[1].trim();
  const colon = firstLine.match(/^([^:：]{2,30})[:：]\s*\S/);
  if (colon) {
    const candidate = colon[1].trim();
    if (!/^(?:\d|NT\$|\$|通知|明細|帳號|卡號|末四碼|後四碼|時間|金額|消費|刷卡|付款|您)/i.test(candidate)) {
      return candidate;
    }
  }
  const lowerFirst = firstLine.toLowerCase();
  for (const official of SORTED_OFFICIAL_SENDERS) {
    if (lowerFirst.startsWith(official.normalize('NFKC').toLowerCase())) {
      return official;
    }
  }
  for (const official of SORTED_OFFICIAL_SENDERS) {
    if (lowerFirst.includes(official.normalize('NFKC').toLowerCase())) {
      return official;
    }
  }
  const parsed = parseLineSenderAndBody(norm);
  if (parsed?.sender && parsed.sender.length <= 30 && !/^(?:\d|NT\$|\$|您)/i.test(parsed.sender)) {
    return parsed.sender;
  }
  return '';
}

export function inboxSender(item: Pick<InboxRaw, 'text' | 'card'>): string {
  const card = item.card?.trim() ?? '';
  if (isLineChat(card)) return parseLineSenderAndBody(item.text)?.sender ?? '';
  const app = card.split('\n').map((line) => line.trim()).filter(Boolean).at(-1) ?? '';
  if (!app || GENERIC_MESSAGING_APP_RE.test(app)) {
    return extractTextSender(item.text) || app;
  }
  return app;
}

export function matchesInboxBlockRule(it: Pick<InboxRaw, 'text' | 'merchant'> & { card?: string }, rule: InboxBlockRule): boolean {
  const value = normalizeBlockValue(rule.value);
  if (!value) return false;
  if (rule.field === 'sender') return normalizeBlockValue(inboxSender({ text: it.text, card: it.card ?? '' })) === value;
  if (rule.field === 'merchant') return normalizeBlockValue(it.merchant) === value;
  return value.length >= 2 && normalizeBlockValue(it.text).includes(value);
}

export function isBlockedInboxNotice(it: Pick<InboxRaw, 'text' | 'merchant'> & { card?: string }, config: InboxSettings): boolean {
  return matchesBlacklist(it, config.blacklist ?? []) || Boolean(config.blockRules?.some((rule) => matchesInboxBlockRule(it, rule)));
}

export function isConditionalPromoNotice(text: string): boolean {
  const t = text.normalize('NFKC');
  const looksPromo = /(?:(?:單筆|累積|滿額)消費.{0,20}(?:享|送|贈|回饋)|現金回饋(?!已入帳)|刷.{0,10}卡.{0,8}享.{0,8}(?:優惠|回饋|折扣))/.test(t);
  if (!looksPromo) return false;
  const hasCompletedTx = /已扣款|刷卡通知|消費通知|付款完成|授權成功|您於\s*\d/.test(t);
  return !hasCompletedTx;
}

/**
 * 通知來源把關：黑名單最優先直接丟棄；促銷／回饋活動推播優先留審（即使在白名單內）；銀行／支付 App 的通知放行；LINE 聊天只放行重點官方帳號與使用者自訂的白名單。
 * 不是官方的 LINE 訊息：看不出金額的直接丟掉（聊天雜訊）；剛好有金額的留在收件匣等確認，不自動入帳。
 */
export function judgeNotice(it: Pick<InboxRaw, 'source' | 'card' | 'text' | 'merchant'>, hasDrafts: boolean, whitelist: string[] = [], blacklist: string[] = []): NoticeVerdict {
  if (matchesBlacklist(it, blacklist)) return { trust: 'drop', reason: '通知符合黑名單' };
  if (!hasDrafts && it.source === 'applepay') {
    return { trust: 'review', reason: 'Apple Pay 通知未含金額，請點「手動記」或「編輯」補填金額' };
  }
  if (it.source === 'notify' && isConditionalPromoNotice(it.text ?? '')) {
    return { trust: 'review', reason: '疑似促銷／回饋活動推播，請確認是否為實際消費' };
  }
  if (matchesWhitelist(it, whitelist)) return { trust: 'ok' };
  if (it.source !== 'notify' || !isLineChat(it.card ?? '')) return { trust: 'ok' };
  if (isTrustedLineNotice(it.text ?? '')) return { trust: 'ok' };
  if (!hasDrafts && isOfficialLineActionNotice(it.text ?? '')) {
    return { trust: 'review', reason: '官方帳號通知未含金額（例如 LINE 卡片只顯示「你有一筆入帳」），請點「手動記」補填金額' };
  }
  return hasDrafts ? { trust: 'review', reason: '這是 LINE 聊天訊息（不是官方帳號的消費通知），確認真的是消費再記' }
    : { trust: 'drop', reason: 'LINE 聊天訊息沒有可辨識的交易金額' };
}

