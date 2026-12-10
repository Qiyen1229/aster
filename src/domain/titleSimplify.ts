import { cleanDisplayNote } from './displayNote';

const GARBAGE_BANK_FRAGMENT_RE =
  /^(?:您於|您尾號|親愛的|貴戶|台端|本行)?(?:\s*(?:有一筆|於|之|的|已|成功|完成|一筆|入帳|轉入|存款|扣款|交易|通知|明細|金額|新台幣|台幣|元|[·・\-—:/：]))*\s*(?:存款|轉入|入帳)\s*(?:通知|明細)?\s*$/;

const BRAND_RULES: Array<[RegExp, string]> = [
  [/台灣中油|中油(?:條碼支付|直營|加盟)?/i, '中油'],
  [/台塑石油|台亞石油/i, '台亞加油'],
  [/全國加油站/i, '全國加油'],
  [/統一超商|7-?eleven|7eleven/i, '7-ELEVEN'],
  [/全家便利商店|全家超商/i, '全家'],
  [/萊爾富/i, '萊爾富'],
  [/全聯福利中心|全聯實業/i, '全聯'],
  [/家樂福/i, '家樂福'],
  [/costco|好市多/i, 'Costco'],
  [/starbucks|星巴克/i, '星巴克'],
  [/louisa|路易莎/i, '路易莎'],
  [/cama\s*cafe/i, 'cama'],
  [/mcdonald|麥當勞/i, '麥當勞'],
  [/mos\s*burger|摩斯漢堡/i, '摩斯漢堡'],
  [/kfc|肯德基/i, '肯德基'],
  [/watsons|屈臣氏/i, '屈臣氏'],
  [/cosmed|康是美/i, '康是美'],
  [/poya|寶雅/i, '寶雅'],
  [/台灣高鐵|高鐵/i, '高鐵'],
  [/台灣鐵路|台鐵|臺鐵/i, '台鐵'],
  [/uber\s*eats/i, 'Uber Eats'],
  [/\buber\b/i, 'Uber'],
  [/foodpanda/i, 'foodpanda'],
  [/蝦皮購物|shopee/i, '蝦皮'],
  [/momo購物|富邦媒體/i, 'momo'],
  [/pchome|網路家庭/i, 'PChome'],
  [/coupang|酷澎/i, 'Coupang'],
  [/uniqlo/i, 'UNIQLO'],
  [/muji|無印良品/i, 'MUJI'],
  [/ikea|宜家家居/i, 'IKEA'],
  [/apple\.com\/bill/i, 'Apple'],
  [/netflix/i, 'Netflix'],
  [/spotify/i, 'Spotify'],
  [/youtube/i, 'YouTube'],
];

const TAIL_NOISE_RE =
  /(?:條碼支付.*|(?:台北|新北|桃園|台中|臺中|台南|臺南|高雄|基隆|新竹|嘉義|屏東|宜蘭|花蓮|台東|臺東)處.*|人工島|股份有限公司|有限公司|分公司|企業社|商行|(?:直營|加盟)?門市|營業處)$/g;

/**
 * 將自動入帳／通知解析出的冗長或破碎備註精簡為易讀短標題（保留原始 merchant 欄位不動）。
 */
export function simplifyAutoTitle(
  rawNote: string,
  opts?: { merchant?: string; categoryName?: string; kind?: 'expense' | 'income' | 'transfer' },
): { title: string; simplified: boolean } {
  const source = (rawNote || opts?.merchant || '').trim();
  if (!source) return { title: '', simplified: false };

  const cleaned = cleanDisplayNote(source).title.trim();
  const baseText = cleaned || source;

  // 1. 銀行罐頭殘句（例如：「您於 有一筆 的 存款 通知」）
  if (GARBAGE_BANK_FRAGMENT_RE.test(baseText)) {
    const cat = opts?.categoryName?.trim();
    let title = '銀行入帳';
    if (opts?.kind === 'income') {
      if (cat === '薪資') title = '薪資入帳';
      else if (cat === '利息') title = '存款利息';
      else if (cat === '股利') title = '股利入帳';
      else if (cat && cat !== '其他') title = `${cat}入帳`;
    } else if (cat && cat !== '其他') {
      title = cat;
    }
    return { title, simplified: title !== rawNote };
  }

  // 2. 常見連鎖品牌簡稱
  for (const [re, shortName] of BRAND_RULES) {
    if (re.test(baseText)) {
      return { title: shortName, simplified: shortName !== rawNote };
    }
  }

  // 3. 通用帳單尾碼清理
  const stripped = baseText
    .replace(TAIL_NOISE_RE, '')
    .replace(/\s+/g, ' ')
    .replace(/^[·・\-—/\s]+|[·・\-—/\s]+$/g, '')
    .trim();

  const next = stripped || baseText;
  return { title: next, simplified: next !== rawNote };
}

/** 本機規則精簡後仍偏長或含公司／支付／代碼字樣，適合交給 Cilo AI 進一步改寫 */
export function needsAiTitleSimplify(title: string): boolean {
  const t = title.trim();
  if (t.length < 4) return false;
  if (t.length > 8) return true;
  return /(?:公司|企業|支付|商店|中心|百貨|銀行|通知|您於|[A-Za-z0-9]{5,})/.test(t);
}
