export interface SettingIndexItem {
  id: string;
  label: string;
  page: string;
  route: string;
  keywords: string[];
  authOnly?: boolean;
}

export const SETTINGS_INDEX: SettingIndexItem[] = [
  // ── 設定主頁（集合入口） ──
  {
    id: 'hub.travel',
    label: '旅遊模式',
    page: '設定',
    route: '/settings',
    keywords: ['旅遊專案', '旅行', '出國', '專屬模式', 'travel'],
  },
  {
    id: 'hub.cat',
    label: '分類規則',
    page: '設定',
    route: '/settings?sheet=cat',
    keywords: ['分類', '標籤', '自動分類', '規則', '釘選', '常用'],
  },
  {
    id: 'hub.prefs',
    label: '記帳格式與幣別',
    page: '設定',
    route: '/settings?sheet=prefs',
    keywords: ['幣別', '主幣別', '匯率', '起始日', '記帳月', '小數位數', '連續記帳', '再記一筆'],
  },
  {
    id: 'hub.auto',
    label: '自動記帳',
    page: '設定',
    route: '/settings?sheet=auto',
    keywords: ['自動記帳', '捷徑', '發票', '載具', '對帳', 'Apple Pay', 'Email'],
  },
  {
    id: 'hub.ai',
    label: 'Cilo 智慧助手',
    page: '設定',
    route: '/settings?sheet=ai',
    keywords: ['AI', 'Cilo', '智慧分析', '異常提醒', '額度'],
    authOnly: true,
  },
  {
    id: 'hub.look',
    label: '主題',
    page: '設定',
    route: '/settings?sheet=look',
    keywords: ['外觀', '深色', '淺色', '夜間', '黑金', '主題', '字體', '字級', '漲跌色', '快覽'],
  },
  {
    id: 'hub.notifications',
    label: '通知與提醒',
    page: '設定',
    route: '/settings/notifications',
    keywords: ['通知', '提醒', '推播', '鈴鐺', '系統通知', '背景推播'],
  },
  {
    id: 'hub.sec',
    label: '安全與隱私',
    page: '設定',
    route: '/settings?sheet=sec',
    keywords: ['安全', '隱私', '加密', '鎖定', 'PIN', '指紋', 'Face ID', '密碼', '2FA'],
    authOnly: true,
  },
  {
    id: 'hub.data',
    label: '資料備份',
    page: '設定',
    route: '/settings?sheet=data',
    keywords: ['備份', '還原', '匯出', '匯入', '資料健康', '範例資料'],
  },
  {
    id: 'hub.about',
    label: '關於 Aster',
    page: '設定',
    route: '/settings?sheet=about',
    keywords: ['版本', '更新重點', '教學', '首次引導', '手勢', '隱私權', '條款'],
  },
  {
    id: 'hub.logout',
    label: '登出',
    page: '設定',
    route: '/settings',
    keywords: ['登出', '帳號', '切換帳號', 'logout'],
    authOnly: true,
  },
  {
    id: 'hub.deleteAccount',
    label: '刪除帳號',
    page: '設定',
    route: '/settings',
    keywords: ['刪除帳號', '銷毀帳號', '永久刪除'],
    authOnly: true,
  },
  {
    id: 'hub.wipeLocal',
    label: '清除所有資料',
    page: '設定',
    route: '/settings',
    keywords: ['清除資料', '重置', '清空', '還原原廠'],
  },

  // ── 主題面板 (?sheet=look) ──
  {
    id: 'look.theme',
    label: '深淺色模式',
    page: '設定 › 主題',
    route: '/settings?sheet=look',
    keywords: ['深色', '淺色', '跟隨系統', '夜間模式', '黑金', '護眼', 'theme', 'dark', 'light'],
  },
  {
    id: 'look.fontSize',
    label: '文字大小',
    page: '設定 › 主題',
    route: '/settings?sheet=look',
    keywords: ['字體', '字級', '放大', '縮小', '文字大小', '跟隨系統字體', 'font'],
  },
  {
    id: 'look.upColor',
    label: '股票漲跌顏色',
    page: '設定 › 主題',
    route: '/settings?sheet=look',
    keywords: ['漲跌色', '紅漲綠跌', '綠漲紅跌', '台股色', '美股色', '股票顏色'],
  },
  {
    id: 'look.cashflowColor',
    label: '收支跟隨漲跌色',
    page: '設定 › 主題',
    route: '/settings?sheet=look',
    keywords: ['收支顏色', '收入顏色', '支出顏色', '漲跌色', '跟隨'],
  },
  {
    id: 'look.widgets',
    label: '首頁快覽配置',
    page: '設定 › 主題',
    route: '/settings/widgets',
    keywords: ['首頁快覽', '小工具', '卡片排序', '隱藏快覽', 'widgets'],
  },

  // ── 記帳格式與幣別面板 (?sheet=prefs) ──
  {
    id: 'prefs.baseCurrency',
    label: '主幣別',
    page: '設定 › 記帳格式與幣別',
    route: '/settings?sheet=prefs',
    keywords: ['主幣別', '預設幣別', 'TWD', 'USD', 'JPY', '新台幣', '貨幣'],
  },
  {
    id: 'prefs.monthStartDay',
    label: '記帳月起算',
    page: '設定 › 記帳格式與幣別',
    route: '/settings?sheet=prefs',
    keywords: ['結算日', '發薪日', '月起始', '記帳週期', '幾號開始'],
  },
  {
    id: 'prefs.weekStart',
    label: '一週起始',
    page: '設定 › 記帳格式與幣別',
    route: '/settings?sheet=prefs',
    keywords: ['週一', '週日', '禮拜一', '日曆第一天'],
  },
  {
    id: 'prefs.decimals',
    label: '小數位數',
    page: '設定 › 記帳格式與幣別',
    route: '/settings?sheet=prefs',
    keywords: ['小數點', '小數位', '四捨五入', '整數', '零頭'],
  },
  {
    id: 'prefs.continuousAdd',
    label: '連續記帳（再記一筆）',
    page: '設定 › 記帳格式與幣別',
    route: '/settings?sheet=prefs',
    keywords: ['再記一筆', '連續記帳', '快速連記', '不要關閉面板'],
  },
  {
    id: 'prefs.fx',
    label: '幣別與即時匯率',
    page: '設定 › 記帳格式與幣別',
    route: '/settings/fx',
    keywords: ['匯率', '外幣', '換算', '手動匯率', 'fx'],
  },

  // ── 分類規則面板 (?sheet=cat) ──
  {
    id: 'cat.categories',
    label: '支出／收入分類',
    page: '設定 › 分類規則',
    route: '/settings/categories',
    keywords: ['分類管理', '新增分類', '子分類', '飲食', '交通', '封存分類'],
  },
  {
    id: 'cat.tags',
    label: '標籤管理',
    page: '設定 › 分類規則',
    route: '/settings/tags',
    keywords: ['標籤', 'tag', '多標籤', '標記'],
  },
  {
    id: 'cat.rules',
    label: '自動分類規則',
    page: '設定 › 分類規則',
    route: '/settings/rules',
    keywords: ['分類規則', '關鍵字分類', '改寫商家名稱', '規則模擬器', '規則健康'],
  },
  {
    id: 'cat.pinned',
    label: '常用項目（釘選）',
    page: '設定 › 分類規則',
    route: '/settings/pinned',
    keywords: ['釘選', '常用記帳', '範本', '快捷記帳'],
  },

  // ── 自動記帳面板 (?sheet=auto) ──
  {
    id: 'auto.shortcuts',
    label: '自動記帳捷徑',
    page: '設定 › 自動記帳',
    route: '/settings/shortcuts',
    keywords: ['iPhone捷徑', 'Apple Pay', 'LINE Pay', '街口', '簡訊', 'Email轉寄', '連結碼', '權杖'],
  },
  {
    id: 'auto.whitelist',
    label: '收件匣偏好與黑白名單',
    page: '設定 › 自動記帳',
    route: '/settings/inbox-whitelist',
    keywords: ['白名單', '黑名單', '封鎖', '自動入帳', '信心度', '預設卡片', '收件匣偏好'],
  },
  {
    id: 'auto.invoice',
    label: '電子發票載具',
    page: '設定 › 自動記帳',
    route: '/settings/invoice',
    keywords: ['載具', '手機條碼', '財政部', '電子發票', '發票同步'],
  },
  {
    id: 'auto.invoicePrize',
    label: '統一發票對獎',
    page: '設定 › 自動記帳',
    route: '/settings/invoice/prize',
    keywords: ['對獎', '統一發票', '中獎', '獎號'],
  },
  {
    id: 'auto.reconcile',
    label: '帳單對帳匯入',
    page: '設定 › 自動記帳',
    route: '/settings/import?mode=reconcile',
    keywords: ['對帳', '信用卡帳單', '銀行對帳單', '截圖對帳'],
  },

  // ── Cilo 面板 (?sheet=ai) ──
  {
    id: 'ai.settings',
    label: 'Cilo 設定',
    page: '設定 › Cilo',
    route: '/settings/ai',
    keywords: ['AI', 'Cilo', '額度', 'AI設定', '停用AI'],
    authOnly: true,
  },
  {
    id: 'ai.insights',
    label: '異常提醒',
    page: '設定 › Cilo',
    route: '/ai',
    keywords: ['異常消費', '訂閱偵測', '市價比對', '智慧提醒', 'Cilo助手'],
  },
  {
    id: 'ai.sent',
    label: 'Cilo 送出紀錄',
    page: '設定 › Cilo',
    route: '/settings/ai/sent',
    keywords: ['AI紀錄', '隱私紀錄', '送出內容', 'payload'],
    authOnly: true,
  },

  // ── 安全與隱私面板 (?sheet=sec) ──
  {
    id: 'sec.e2ee',
    label: '端對端加密',
    page: '設定 › 安全與隱私',
    route: '/settings?sheet=enc',
    keywords: ['端對端', 'E2EE', '加密密碼', '零知識', '換密碼'],
    authOnly: true,
  },
  {
    id: 'sec.appLock',
    label: 'App 鎖與隱私',
    page: '設定 › 安全與隱私',
    route: '/settings/security',
    keywords: ['鎖定', 'PIN', '指紋', '臉部', 'Face ID', 'Touch ID', '生物辨識', '隱私', '隱藏金額'],
  },
  {
    id: 'sec.password',
    label: '變更登入密碼',
    page: '設定 › 安全與隱私',
    route: '/settings?sheet=pw',
    keywords: ['密碼', '登入密碼', '改密碼', '修改密碼'],
    authOnly: true,
  },
  {
    id: 'sec.admin',
    label: '資安後台',
    page: '設定 › 安全與隱私',
    route: '/admin',
    keywords: ['管理員', '資安', '系統監控', 'admin'],
    authOnly: true,
  },

  // ── 資料備份面板 (?sheet=data) ──
  {
    id: 'data.backup',
    label: '備份、匯入與匯出',
    page: '設定 › 資料備份',
    route: '/settings/backup',
    keywords: ['備份', '還原', '匯出', 'JSON', '加密備份', '恢復'],
  },
  {
    id: 'data.import',
    label: 'CSV 匯入',
    page: '設定 › 資料備份',
    route: '/settings/import',
    keywords: ['匯入', 'CSV', 'Moze', '記帳軟體搬家'],
  },
  {
    id: 'data.health',
    label: '資料健康檢查',
    page: '設定 › 資料備份',
    route: '/settings/health',
    keywords: ['健康檢查', '修復', '餘額重算', '儲存空間', '最近刪除', '還原刪除'],
  },
  {
    id: 'health-op-history',
    label: '操作歷史與復原',
    page: '設定 › 資料健康檢查',
    route: '/settings/health?focus=health-op-history',
    keywords: ['操作紀錄', '歷史紀錄', '垃圾桶', '復原', '還原', '軟刪除', '自動修復'],
  },
  {
    id: 'data.sample',
    label: '範例／示範資料',
    page: '設定 › 資料備份',
    route: '/settings?sheet=data',
    keywords: ['範例資料', '示範資料', '體驗資料', '清除範例'],
  },

  // ── 關於 Aster (?sheet=about) ──
  {
    id: 'about.whatsnew',
    label: '版本更新重點',
    page: '設定 › 關於 Aster',
    route: '/settings?sheet=about',
    keywords: ['更新日誌', '新功能', '版本說明'],
  },
  {
    id: 'about.onboarding',
    label: '重新執行首次引導',
    page: '設定 › 關於 Aster',
    route: '/onboarding?replay=1',
    keywords: ['新手教學', '引導', '首次設定'],
  },
  {
    id: 'about.gesture',
    label: '重看手勢教學',
    page: '設定 › 關於 Aster',
    route: '/settings?sheet=about',
    keywords: ['手勢', '左右滑', '操作教學'],
  },

  // ── 通知與提醒子頁 (/settings/notifications) ──
  {
    id: 'notify.system',
    label: '系統通知',
    page: '通知與提醒',
    route: '/settings/notifications',
    keywords: ['通知權限', '開啟通知', '系統通知'],
  },
  {
    id: 'notify.push',
    label: '背景推播',
    page: '通知與提醒',
    route: '/settings/notifications',
    keywords: ['推播', 'WebPush', '手機通知', '未開App通知', '測試推播'],
    authOnly: true,
  },
  {
    id: 'notify.privacy',
    label: '推播不顯示金額與名稱',
    page: '通知與提醒',
    route: '/settings/notifications',
    keywords: ['隱私推播', '鎖定畫面隱藏金額', '推播隱私'],
    authOnly: true,
  },
  {
    id: 'notify.channels',
    label: '外部通知通道',
    page: '通知與提醒',
    route: '/settings/channels',
    keywords: ['Discord', 'Telegram', 'LINE', 'Webhook', '外部通知', '機器人'],
    authOnly: true,
  },
  {
    id: 'notify.daily',
    label: '每日記帳提醒',
    page: '通知與提醒',
    route: '/settings/notifications',
    keywords: ['每日提醒', '提醒時間', '忘記記帳', '定時提醒'],
  },
  {
    id: 'notify.cardDueDays',
    label: '信用卡繳款提前天數',
    page: '通知與提醒',
    route: '/settings/notifications',
    keywords: ['信用卡', '卡費', '繳款日', '提前幾天提醒'],
  },
  {
    id: 'notify.weekly',
    label: '每週摘要通知',
    page: '通知與提醒',
    route: '/settings/notifications',
    keywords: ['週報', '每週摘要', '上週花費'],
  },
  {
    id: 'notify.monthly',
    label: '每月月報通知',
    page: '通知與提醒',
    route: '/settings/notifications',
    keywords: ['月報', '每月總結', '儲蓄率'],
  },
  {
    id: 'notify.debtRemindDays',
    label: '應收帳款催收天數',
    page: '通知與提醒',
    route: '/settings/notifications',
    keywords: ['應收', '借錢', '分帳', '催收', '超過天數'],
  },

  // ── 安全與隱私子頁 (/settings/security) ──
  {
    id: 'security.pin',
    label: '啟用 PIN 碼鎖定',
    page: 'App 鎖與隱私',
    route: '/settings/security',
    keywords: ['PIN', '鎖定', '密碼鎖', '開鎖', '上鎖', '螢幕鎖'],
  },
  {
    id: 'security.biometric',
    label: 'Face ID／Touch ID 生物辨識',
    page: 'App 鎖與隱私',
    route: '/settings/security',
    keywords: ['指紋', '臉部', 'Face ID', 'Touch ID', '生物辨識', '刷臉', '解鎖'],
  },
  {
    id: 'security.timeout',
    label: '自動上鎖時間',
    page: 'App 鎖與隱私',
    route: '/settings/security',
    keywords: ['自動上鎖', '鎖定秒數', '離開多久鎖定'],
  },
  {
    id: 'security.wipeFails',
    label: 'PIN 連錯清除本機資料',
    page: 'App 鎖與隱私',
    route: '/settings/security',
    keywords: ['連錯清除', '防暴力破解', '安全擦除'],
  },
  {
    id: 'security.hideAmounts',
    label: '隱藏所有金額',
    page: 'App 鎖與隱私',
    route: '/settings/security',
    keywords: ['隱藏金額', '遮罩', '隱私模式', '星號'],
  },
  {
    id: 'security.2fa',
    label: '雙因素驗證 (2FA)',
    page: 'App 鎖與隱私',
    route: '/settings/security',
    keywords: ['2FA', 'TOTP', 'Authenticator', '驗證器', '兩步驟驗證'],
    authOnly: true,
  },
  {
    id: 'security.sessions',
    label: '已登入裝置管理',
    page: 'App 鎖與隱私',
    route: '/settings/security',
    keywords: ['裝置', '登入紀錄', '撤銷連線', '踢掉裝置'],
    authOnly: true,
  },

  // ── Cilo 子頁 (/settings/ai) ──
  {
    id: 'ai.enabled',
    label: '啟用 Cilo',
    page: 'Cilo 設定',
    route: '/settings/ai',
    keywords: ['開啟AI', '啟用Cilo', '智慧功能'],
    authOnly: true,
  },
  {
    id: 'ai.allowData',
    label: '允許 Cilo 分析我的收支統計',
    page: 'Cilo 設定',
    route: '/settings/ai',
    keywords: ['AI授權', '收支統計', '允許分析', '資料授權'],
    authOnly: true,
  },
  {
    id: 'ai.autoWeekly',
    label: '首頁自動顯示「上週重點」',
    page: 'Cilo 設定',
    route: '/settings/ai',
    keywords: ['上週重點', '首頁AI摘要', '自動週報'],
    authOnly: true,
  },

  // ── 備份子頁 (/settings/backup) ──
  {
    id: 'backup.photos',
    label: '備份包含收據照片',
    page: '備份、匯入與匯出',
    route: '/settings/backup',
    keywords: ['收據', '照片備份', '圖片備份'],
  },
  {
    id: 'backup.encrypt',
    label: '用密碼加密備份檔',
    page: '備份、匯入與匯出',
    route: '/settings/backup',
    keywords: ['加密備份', '備份密碼', 'AES'],
  },
  {
    id: 'backup.restore',
    label: '還原備份（覆蓋／合併）',
    page: '備份、匯入與匯出',
    route: '/settings/backup',
    keywords: ['還原', '匯入備份', '復原資料'],
  },

  // ── 電子發票子頁 (/settings/invoice) ──
  {
    id: 'invoice.carrier',
    label: '手機條碼載具設定',
    page: '電子發票載具',
    route: '/settings/invoice',
    keywords: ['載具', '手機條碼', '驗證碼', '財政部'],
  },
  {
    id: 'invoice.autoBook',
    label: '開啟 App 時自動記帳（發票）',
    page: '電子發票載具',
    route: '/settings/invoice',
    keywords: ['發票自動入帳', '載具自動記帳'],
  },
  {
    id: 'invoice.defaultAccount',
    label: '發票預設入帳帳戶',
    page: '電子發票載具',
    route: '/settings/invoice',
    keywords: ['發票帳戶', '載具預設帳戶'],
  },

  // ── 收件匣偏好與黑白名單 (/settings/inbox-whitelist) ──
  {
    id: 'inbox.autoBook',
    label: '看得懂的直接記帳',
    page: '收件匣偏好與黑白名單',
    route: '/settings/inbox-whitelist',
    keywords: ['自動入帳', '直接記帳', '免確認'],
  },
  {
    id: 'inbox.aiAutoParse',
    label: 'Cilo 自動解析收件匣',
    page: '收件匣偏好與黑白名單',
    route: '/settings/inbox-whitelist',
    keywords: ['AI解析', 'Cilo自動解析', '無法辨識通知'],
    authOnly: true,
  },
  {
    id: 'inbox.defaultAccount',
    label: '判斷不出帳戶時預設帳戶',
    page: '收件匣偏好與黑白名單',
    route: '/settings/inbox-whitelist',
    keywords: ['收件匣預設帳戶', '找不到帳戶'],
  },
  {
    id: 'inbox.minConfidence',
    label: '自動入帳最低信心度',
    page: '收件匣偏好與黑白名單',
    route: '/settings/inbox-whitelist',
    keywords: ['信心度', '準確度門檻', '自動入帳門檻'],
  },
  {
    id: 'inbox.cardMap',
    label: '已學習的卡片對應帳戶',
    page: '收件匣偏好與黑白名單',
    route: '/settings/inbox-whitelist',
    keywords: ['預設卡片', '卡片對應', '末四碼對應'],
  },

  // ── 規則管理子頁 (/settings/rules) ──
  {
    id: 'rules.simulator',
    label: '規則模擬器',
    page: '自動分類規則',
    route: '/settings/rules',
    keywords: ['模擬', '測試規則', '試跑'],
  },
  {
    id: 'rules.health',
    label: '規則健康',
    page: '自動分類規則',
    route: '/settings/rules',
    keywords: ['規則健康', '命中率', '衝突檢查'],
  },

  // ── 投資與報價設定 (/settings/invest) ──
  {
    id: 'invest.syncToLedger',
    label: '投資交易預設同步記帳',
    page: '投資與報價設定',
    route: '/settings/invest',
    keywords: ['股票同步記帳', '買賣扣款', '交易同步'],
  },
  {
    id: 'invest.costMethod',
    label: '成本計算方式與手續費折扣',
    page: '投資與報價設定',
    route: '/settings/invest',
    keywords: ['均價', 'FIFO', '券商折扣', '證交稅', '手續費', '股票設定', '投資設定'],
  },
  {
    id: 'invest.sources',
    label: '報價代理、資料源與 API Key',
    page: '投資與報價設定',
    route: '/settings/invest',
    keywords: ['Finnhub', 'Twelve Data', 'Alpha Vantage', 'FinMind', 'CORS代理', '股價資料源'],
  },

  // ── 外部通知通道 (/settings/channels) ──
  {
    id: 'channels.outgoingDetail',
    label: '外部通知包含金額與名稱',
    page: '外部通知通道',
    route: '/settings/channels',
    keywords: ['通知隱私', '包含金額', 'Discord', 'Telegram', 'LINE'],
    authOnly: true,
  },
];

const norm = (s: string) => s.normalize('NFKC').trim().toLowerCase();

export function searchSettings(
  query: string,
  opts: { authEnabled?: boolean; limit?: number } = {},
): SettingIndexItem[] {
  const { authEnabled = true, limit = 30 } = opts;
  const q = norm(query);
  if (!q) return [];
  const tokens = q.split(/\s+/).filter(Boolean);
  if (!tokens.length) return [];

  const scored: Array<{ item: SettingIndexItem; score: number }> = [];
  for (const item of SETTINGS_INDEX) {
    if (item.authOnly && !authEnabled) continue;
    const labelN = norm(item.label);
    const pageN = norm(item.page);
    const kwsN = item.keywords.map(norm);

    let total = 0;
    let matchedAll = true;
    for (const tok of tokens) {
      let best = 0;
      if (labelN === tok) best = Math.max(best, 100);
      else if (labelN.startsWith(tok)) best = Math.max(best, 80);
      else if (labelN.includes(tok)) best = Math.max(best, 55);

      for (const kw of kwsN) {
        if (kw === tok) best = Math.max(best, 90);
        else if (kw.startsWith(tok)) best = Math.max(best, 70);
        else if (kw.includes(tok)) best = Math.max(best, 45);
      }

      if (pageN.includes(tok)) best = Math.max(best, 25);

      if (best === 0) {
        matchedAll = false;
        break;
      }
      total += best;
    }

    if (matchedAll) scored.push({ item, score: total });
  }

  scored.sort((a, b) => b.score - a.score || a.item.label.localeCompare(b.item.label, 'zh-Hant'));
  return scored.slice(0, limit).map((s) => s.item);
}

export function buildSettingUrl(item: SettingIndexItem): string {
  const sep = item.route.includes('?') ? '&' : '?';
  return `${item.route}${sep}focus=${encodeURIComponent(item.id)}`;
}
