export interface DisplayNote {
  title: string;
  meta?: string;
}

const BOILERPLATE_TAIL_RE = /(?:請款後計入持卡人信用卡帳單|本行網路銀行之|若非本人交易|如非本人消費|提醒您留意帳務|謹慎理財信用無價)[\s\S]*$/;
const NOTICE_TAG_RE = /^【[^】]{1,18}(?:通知|提醒|訊息)】\s*/;
const NOTICE_SUFFIX_RE = /(?:信用卡)?(?:消費|刷卡|交易|扣款|轉帳)(?:通知|提醒|明細)$/;
const NOTICE_PREFIX_RE = /^(?:🔔\s*|(?:信用卡)?(?:消費|刷卡|交易|扣款|轉帳)(?:通知|明細)[：:\s]*)+/;
const REWARD_SPLIT_RE = /\s*[：:]\s*回饋[：:]\s*|\s+回饋[：:]\s*|\s*[｜|]\s*|\s*[·・]\s*(?=\d{4}[/-]\d{1,2}[/-]\d{1,2}\b)/;
const EDGE_PUNCT_RE = /^[：:·\-—/\s🔔]+|[：:·\-—/\s🔔]+$/g;

function unwrapOuterParens(text: string): string {
  let out = text.trim();
  while (out.length >= 2) {
    const first = out[0];
    const last = out[out.length - 1];
    if ((first === '（' && last === '）') || (first === '(' && last === ')')) {
      out = out.slice(1, -1).trim();
    } else {
      break;
    }
  }
  return out;
}

/**
 * 將銀行／通知罐頭文字清洗為乾淨的顯示標題與副標，不修改原始儲存資料。
 */
export function cleanDisplayNote(raw: string | undefined | null, fallback = ''): DisplayNote {
  const trimmed = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (!trimmed) return { title: fallback };

  let text = unwrapOuterParens(trimmed)
    .replace(/\uD83D\uDD14\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(NOTICE_TAG_RE, '')
    .replace(NOTICE_PREFIX_RE, '')
    .replace(BOILERPLATE_TAIL_RE, '')
    .replace(EDGE_PUNCT_RE, '')
    .trim();

  let meta: string | undefined;
  const parts = text.split(REWARD_SPLIT_RE).map((s) => s.replace(EDGE_PUNCT_RE, '').trim()).filter(Boolean);
  if (parts.length >= 2) {
    text = parts[0];
    meta = parts.slice(1).join(' · ');
  }

  const stripped = text.replace(EDGE_PUNCT_RE, '').replace(NOTICE_SUFFIX_RE, '').replace(EDGE_PUNCT_RE, '').trim();
  const title = stripped || text.replace(EDGE_PUNCT_RE, '').trim();
  if (!title) return { title: fallback || trimmed };
  return meta ? { title, meta } : { title };
}
