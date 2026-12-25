/**
 * 更新說明資料（給「更新後跳出的新功能視窗」用）：每一版新增了哪些「使用者看得到、用得到」的功能。
 *
 * 視窗會依使用者「上次看過的版本」到「現在的版本」，把中間每一版的功能全部列出來（不是只列最新一版）。
 * 所以這裡要保留所有有新功能的版本；只有小修正的版本可以寫 features: []（但那一版一定要有一筆，測試會檢查）。
 *
 * 【每次發佈新版本都要做的事】（tests/unit/release-notes.test.ts 會擋：目前版本號在這裡沒有一筆就失敗）
 *  1. 在 RELEASE_NOTES 最前面新增這一版：每個功能寫「標題（★嚴格限制不超過 10 個字★）、一段介紹、怎麼使用」，白話、不誇大、只寫真的做得到的。
 *  2. 沒有新功能的小修正版：寫 features: []。
 *  3. 同時檢查功能介紹（首次引導）要不要加新功能，見 features/onboarding/showcase.ts。
 */
export interface ReleaseFeature {
  title: string;
  /** 一段介紹：這是什麼、能幫你做什麼 */
  intro: string;
  /** 如何使用 */
  howto: string;
}
export interface ReleaseNote {
  version: string;
  date: string;
  features: ReleaseFeature[];
}

/** 新的在前（自 v0.1.309 重新起算） */
export const RELEASE_NOTES: ReleaseNote[] = [
  {
    version: '0.1.358', date: '2026-12-25',
    features: [],
  },
  {
    version: '0.1.357', date: '2026-12-22',
    features: [],
  },
  {
    version: '0.1.356', date: '2026-12-22',
    features: [],
  },
  {
    version: '0.1.355', date: '2026-12-22',
    features: [],
  },
  {
    version: '0.1.354', date: '2026-12-22',
    features: [],
  },
  {
    version: '0.1.353', date: '2026-12-21',
    features: [],
  },
  {
    version: '0.1.352', date: '2026-12-21',
    features: [],
  },
  {
    version: '0.1.351', date: '2026-12-21',
    features: [],
  },
  {
    version: '0.1.350', date: '2026-12-21',
    features: [],
  },
  {
    version: '0.1.349', date: '2026-12-21',
    features: [],
  },
  {
    version: '0.1.348', date: '2026-12-21',
    features: [],
  },
  {
    version: '0.1.347', date: '2026-12-21',
    features: [],
  },
  {
    version: '0.1.346', date: '2026-12-21',
    features: [],
  },
  {
    version: '0.1.345', date: '2026-12-21',
    features: [],
  },
  {
    version: '0.1.344', date: '2026-12-21',
    features: [],
  },
  {
    version: '0.1.343', date: '2026-12-21',
    features: [],
  },
  {
    version: '0.1.342', date: '2026-12-21',
    features: [],
  },
  {
    version: '0.1.341', date: '2026-12-21',
    features: [],
  },
  {
    version: '0.1.340', date: '2026-12-20',
    features: [],
  },
  {
    version: '0.1.339', date: '2026-12-20',
    features: [],
  },
  {
    version: '0.1.338', date: '2026-12-20',
    features: [],
  },
  {
    version: '0.1.337', date: '2026-12-20',
    features: [],
  },
  {
    version: '0.1.336', date: '2026-12-19',
    features: [],
  },
  {
    version: '0.1.335', date: '2026-12-19',
    features: [],
  },
  {
    version: '0.1.334', date: '2026-12-17',
    features: [],
  },
  {
    version: '0.1.333', date: '2026-12-16',
    features: [],
  },
  {
    version: '0.1.332', date: '2026-12-16',
    features: [],
  },
  {
    version: '0.1.331', date: '2026-12-16',
    features: [],
  },
  {
    version: '0.1.330', date: '2026-12-15',
    features: [],
  },
  {
    version: '0.1.329', date: '2026-12-15',
    features: [
      {
        title: '新增設定搜尋功能',
        intro: '設定頁頂部與主頁全域搜尋現在都能直接搜尋設定項目，輸入「指紋」「通知」「備份」「漲跌色」等關鍵字就能快速找到。',
        howto: '在「設定」頂部搜尋框或主頁右上角放大鏡輸入想調整的功能名稱，點選結果會自動跳轉、展開進階區並高亮該列。',
      },
      {
        title: '背景自動守護升級',
        intro: '千分位、背景模糊、繳款／預算／訂閱／到價／備份提醒與資料健康檢查改為預設默默守護；報價、匯率、通知檢查與一句話記帳預覽皆改自動觸發。',
        howto: '無須手動開啟或反覆點擊重新整理，平時照常使用即可在需要時收到提醒，已設自動扣繳的信用卡也會自動略過繳款提醒。',
      },
      {
        title: '介面精簡與進階整理',
        intro: '收掉收件匣與規則頁的重複與多餘操作，將較少調整的細部設定收進各頁「進階」折疊區，主畫面更乾淨俐落。',
        howto: '日常操作只需在主畫面完成，若需微調細節可展開各頁的「進階」區，或直接用設定搜尋一鍵定位。',
      },
    ],
  },
  {
    version: '0.1.328', date: '2026-12-14',
    features: [],
  },
  {
    version: '0.1.327', date: '2026-12-14',
    features: [],
  },
  {
    version: '0.1.326', date: '2026-12-10',
    features: [],
  },
  {
    version: '0.1.325', date: '2026-12-10',
    features: [],
  },
  {
    version: '0.1.324', date: '2026-12-10',
    features: [],
  },
  {
    version: '0.1.323', date: '2026-12-10',
    features: [],
  },
  {
    version: '0.1.322', date: '2026-12-10',
    features: [],
  },
  {
    version: '0.1.321', date: '2026-12-10',
    features: [],
  },
  {
    version: '0.1.320', date: '2026-12-10',
    features: [],
  },
  {
    version: '0.1.319', date: '2026-12-10',
    features: [],
  },
  {
    version: '0.1.318', date: '2026-12-10',
    features: [],
  },
  {
    version: '0.1.317', date: '2026-12-10',
    features: [],
  },
  {
    version: '0.1.316', date: '2026-12-10',
    features: [],
  },
  {
    version: '0.1.315', date: '2026-12-10',
    features: [],
  },
  {
    version: '0.1.314', date: '2026-12-08',
    features: [],
  },
  {
    version: '0.1.313', date: '2026-12-08',
    features: [],
  },
  {
    version: '0.1.312', date: '2026-12-08',
    features: [],
  },
  {
    version: '0.1.311', date: '2026-12-08',
    features: [],
  },
  {
    version: '0.1.310', date: '2026-12-07',
    features: [
      {
        title: '封鎖規則同步至後端',
        intro: '在收件匣或黑名單頁新增、修改或解除封鎖條件（發送者、商家、關鍵字與黑名單）時，會自動同步一份至伺服器，開 App 時也會主動補同步既有規則。',
        howto: '在「收件匣」或「設定 → 自動入帳偏好 → 黑名單」設定封鎖條件後即自動生效，不需額外手動同步。',
      },
      {
        title: '已封鎖通知不再推播',
        intro: '後端收到捷徑通知、Email 轉寄或 IMAP 收信時，會先比對您的封鎖規則；命中者直接略過不寫入收件匣，也不再發送「收件匣有新項目」推播。',
        howto: '將常出現的廣告或非必要發送者加入封鎖後，手機端從此不再收到該來源的記帳通知推播。',
      },
      {
        title: '跨管道發送者精準攔截',
        intro: '後端攔截與前端採用一致的發送者正規化規則，能辨識 LINE 聊天對象、通用訊息與郵件 App 內的真實發送者（如 LINE Pay、LINE Bank、中國信託）。',
        howto: '在收件匣點選通知右側「⋯ → 封鎖 → 同一發送者」，即可精準屏蔽該來源日後的所有推播與入帳通知。',
      },
    ],
  },
  {
    version: '0.1.309', date: '2026-12-07',
    features: [
      {
        title: '黑金介面全面翻新',
        intro: '採用全新 Noir Gold 黑金視覺風格，調整深／淺／旅遊模式對比度並精簡卡片框線，首頁總覽卡新增柔和金邊流光與無停頓連結式週曆。',
        howto: '打開 App 即可體驗全新視覺，前往「設定 → 外觀」可隨時切換深色、淺色或旅遊模式。',
      },
      {
        title: '收件匣去重與封鎖升級',
        intro: '重構待處理與入帳紀錄卡片操作列、強化跨管道 5–15 秒短時間重複通知自動合併，並補齊關鍵字輸入框與真實發送者（如 LINE Pay、LINE Bank）封鎖辨識。',
        howto: '在「收件匣」點選通知右側「⋯」即可依發送者、商家或關鍵字封鎖，疑似重複通知會自動合併或提供一鍵處理。',
      },
      {
        title: '支援雲端發票匯入',
        intro: '電子發票匯入現在直接相容雲端發票 App 匯出的 CSV 格式（含消費時間、店家名稱、多品項小計與負數折扣），匯入載具明細更省事。',
        howto: '前往「設定 → 電子發票 → 匯入載具消費明細」，直接選取從雲端發票下載的 CSV 檔即可自動解析入帳。',
      },
      {
        title: '流暢手勢與導航動畫',
        intro: '優化底部導航列中央液態玻璃滑出動畫與分頁預載，並修正 iOS 長按誤選文字、滑動交易漏色、月曆切週曆裁切與報表「最大單筆」對齊問題。',
        howto: '按住底部導航列左右滑動或直接點選分頁，即可體驗更跟手的切換動畫；中鍵上滑叫出 Cilo、長按可語音記帳。',
      },
      {
        title: '通知中心獨立成頁',
        intro: '將待處理提醒與通知整合至獨立通知中心頁面，並在收件匣支援單筆左滑核實與完整判斷細節紀錄，帳務追蹤更清晰。',
        howto: '點擊首頁上方鈴鐺圖示進入通知中心，集中查看未讀提醒與待確認項目。',
      },
    ],
  },
];

const parts = (v: string) => v.split('.').map((n) => Number(n) || 0);
export function cmpVersion(a: string, b: string): number {
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

export interface WhatsNewItem extends ReleaseFeature { version: string; date: string }

export const MAX_WHATSNEW_ITEMS = 10;

/** 從 seen（上次看過的版本，不含）到 current（含）之間所有版本的功能，由舊到新排序；同一版的功能維持寫的順序 */
export function featuresBetween(seen: string, current: string, notes: readonly ReleaseNote[] = RELEASE_NOTES): WhatsNewItem[] {
  return [...notes]
    .filter((n) => cmpVersion(n.version, seen) > 0 && cmpVersion(n.version, current) <= 0)
    .sort((a, b) => cmpVersion(a.version, b.version))
    .flatMap((n) => n.features.map((f) => ({ ...f, version: n.version, date: n.date })));
}

/** 超過 10 項時自動濃縮為 10 個精華：保留最新 3 項，其餘依版本跨度均勻抽樣（維持由舊到新順序，最新在最後） */
export function condenseHighlights(items: readonly WhatsNewItem[], max = MAX_WHATSNEW_ITEMS): WhatsNewItem[] {
  if (items.length <= max) return [...items];
  const tailCount = Math.min(3, max);
  const headSlots = max - tailCount;
  const tail = items.slice(items.length - tailCount);
  const rest = items.slice(0, items.length - tailCount);
  if (headSlots <= 0 || rest.length === 0) return tail;
  const picked: WhatsNewItem[] = [];
  for (let i = 0; i < headSlots; i++) {
    const idx = Math.floor((i * rest.length) / headSlots);
    picked.push(rest[idx]);
  }
  return [...picked, ...tail];
}
