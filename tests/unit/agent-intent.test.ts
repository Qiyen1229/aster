import { describe, expect, it } from 'vitest';
import { localDebtPlan, localEditPlan, localView, looksLikeOperation } from '@/domain/agent/intent';

describe('操作意圖判斷（保守）', () => {
  it('整理帳本的說法會轉給操作助手', () => {
    for (const t of [
      '幫我把上個月所有 Uber 跟台灣大車隊都改歸類到通勤',
      '把全部 Uber 歸到交通分類',
      '幫我設通勤每月預算 3000，超過 80% 提醒我',
      '建立每月 12 號 Netflix 390 的訂閱',
      '如果我一次還房貸 20 萬可以省多少',
      '提前還款試算',
      '把飲食預算調成 8000',
      '飲食預算改成 8000',
      '以後只要出現 Uber 就自動歸到交通',
      '新增自動分類規則：星巴克算飲食',
      '幫我設一個年底前存 5 萬去日本玩的目標',
      '新增存錢目標 10 萬',
      '我今天領年終 20 萬進台新，拿 5 萬提前還信貸、買 1000 股 0050、把欠小明的 3500 結清，剩下撥進日本旅遊目標',
      '買 1000 股 0050',
      '把欠小明的 3,500 結清',
      '拿台新的 5 萬還信貸',
      '把剩下的撥進日本旅遊目標',
      '領年終 20 萬進台新，順便給我看退休模擬',
      '記一筆午餐 150，再給我看這個月花費',
    ]) expect(looksLikeOperation(t), t).toBe(true);
  });
  it('一般記帳與問答不受影響', () => {
    for (const t of ['午餐 120', '昨天計程車兩百三', '上個月吃飯花多少', '這個月哪裡花太多？', '備註改成早餐', '預算還剩多少', '晚餐 350 刷玉山卡', '目標達成率多少', '買日本旅行機票 12000']) expect(looksLikeOperation(t), t).toBe(false);
  });
  it('一般記帳說法不會被新動作誤判', () => {
    for (const t of ['幫我看今年稅怎麼算', '給我看這個月花費最多的是哪一類？', '買咖啡 120', '買菜 350', '還朋友 500', '轉帳手續費 15', '股票手續費 20', '存錢筒 100']) expect(looksLikeOperation(t), t).toBe(false);
  });
});

describe('v4.1.39 全能助手：新動作句型', () => {
  it('15 個新工具的口語說法會轉給操作助手', () => {
    for (const t of [
      '幫我建立手機分期 12 期',
      '這筆分 6 期',
      '建立專案 日本行',
      '切換到旅遊模式',
      '切回一般模式',
      '結束旅遊模式',
      '幫我確認這期',
      'Netflix 這期幫我確認',
      '略過待確認的那期',
      '幫我暫停訂閱',
      '把 Netflix 訂閱改成自動入帳',
      '刪除週期帳目',
      '收件匣裡的都記一記',
      '幫我處理收件匣',
      '略過收件匣裡的全家',
      '新增分類 毛孩',
      '幫我記一筆股利',
      '加入願望清單',
      '願望清單的耳機不買了',
      '願望清單的耳機買了',
      '冷靜期延長 7 天',
      '開始追蹤相機的持有成本',
      '相機用了一次',
      '加入觀察清單',
      '0050 漲到 200 提醒我',
      '刪掉昨天那筆轉帳',
      '刪除欠小明的欠款',
      '幫我取消結清',
      '日本旅遊目標改成 20 萬',
      '新增帳戶 現金',
      '這筆跟小明分帳',
      '這筆幫我分帳',
      '這筆加標籤 工作',
    ]) expect(looksLikeOperation(t), t).toBe(true);
  });
  it('問句與一般記帳不被新動作誤判', () => {
    for (const t of [
      '分期是什麼',
      '專案要花多少',
      '旅遊模式是什麼',
      '收件匣怎麼用',
      '願望清單在哪',
      '股利要扣稅嗎',
      '什麼是耐久財',
      '觀察清單有什麼',
      '轉帳要手續費嗎',
      '我欠小明多少',
      '目標還差多少',
      '帳戶餘額多少',
      '標籤有哪些',
      '午餐 120',
      '買咖啡 150',
    ]) expect(looksLikeOperation(t), t).toBe(false);
  });
  it('否定句不會觸發操作', () => {
    for (const t of ['不要刪除轉帳', '先別暫停訂閱', '不用建立專案', '不要新增帳戶']) expect(looksLikeOperation(t), t).toBe(false);
  });
});

describe('對話即介面：短句直接出檢視卡（不用 AI）', () => {
  it('認得現金流與花費分析', () => {
    expect(localView('現金流')).toEqual({ kind: 'cashflow', params: {} });
    expect(localView('上個月花費')).toEqual({ kind: 'spending', params: { range: 'last_month' } });
    expect(localView('這個月的支出分析')).toEqual({ kind: 'spending', params: { range: 'this_month' } });
  });
  it('一般句子不會被攔截', () => {
    for (const t of ['午餐 120', '我今年股利會被扣二代健保嗎？', '財務自由要多少錢才夠，幫我評估', '退休後每月花 5 萬夠嗎', '上個月吃飯花多少']) expect(localView(t), t).toBeNull();
  });
});

describe('localEditPlan 本機修改／刪除剛剛那筆', () => {
  it('口語刪除上一筆／剛剛記的帳目', () => {
    for (const phrase of [
      '刪掉剛剛那筆',
      '刪除剛才記的帳',
      '刪掉上一筆',
      '幫我把剛剛那筆刪掉',
      '最後那筆刪了',
      '剛才記的那筆刪掉',
      '把上一筆刪了',
      '刪除剛記的消費',
    ]) {
      const p = localEditPlan(phrase);
      expect(p, phrase).not.toBeNull();
      expect(p!.summary).toBe('刪除剛剛記的那一筆');
      expect(p!.steps[0].tool).toBe('delete_transaction');
    }
  });

  it('口語修改剛剛那筆的金額或分類', () => {
    expect(localEditPlan('剛剛那筆改成 180')?.steps[0].args).toEqual({ match: { latest: true }, set: { amount: 180 } });
    expect(localEditPlan('剛剛那筆是200')?.steps[0].args).toEqual({ match: { latest: true }, set: { amount: 200 } });
    expect(localEditPlan('上一筆其實是 500 元')?.steps[0].args).toEqual({ match: { latest: true }, set: { amount: 500 } });
    expect(localEditPlan('剛剛那筆是午餐')?.steps[0].args).toEqual({ match: { latest: true }, set: { category: '午餐' } });
    expect(localEditPlan('最後那筆分類改成交通')?.steps[0].args).toEqual({ match: { latest: true }, set: { category: '交通' } });
    expect(localEditPlan('幫我把剛剛那筆的金額改成 250')?.steps[0].args).toEqual({ match: { latest: true }, set: { amount: 250 } });
  });
});

describe('localDebtPlan 本機借貸（應收／應付）辨識', () => {
  it('「欠爸爸500蝦皮」辨識為我欠爸爸 500（備註：蝦皮），不會當成一般支出', () => {
    const p = localDebtPlan('欠爸爸500蝦皮', '2026-11-13');
    expect(p).not.toBeNull();
    expect(p!.steps[0]).toEqual({
      tool: 'add_debt',
      args: { direction: 'i_owe_them', person: '爸爸', amount: 500, date: '2026-11-13', note: '蝦皮' },
    });
  });

  it('支援「爸爸欠我500」「借給小明1000買書」「跟媽媽借2000」', () => {
    expect(localDebtPlan('爸爸欠我500', '2026-11-13')?.steps[0].args).toEqual({
      direction: 'they_owe_me', person: '爸爸', amount: 500, date: '2026-11-13',
    });
    expect(localDebtPlan('借給小明1000買書', '2026-11-13')?.steps[0].args).toEqual({
      direction: 'they_owe_me', person: '小明', amount: 1000, date: '2026-11-13', note: '買書',
    });
    expect(localDebtPlan('跟媽媽借2000', '2026-11-13')?.steps[0].args).toEqual({
      direction: 'i_owe_them', person: '媽媽', amount: 2000, date: '2026-11-13',
    });
  });

  it('問句、銀行貸款或結清不誤判為新增借貸', () => {
    expect(localDebtPlan('我欠爸爸多少', '2026-11-13')).toBeNull();
    expect(localDebtPlan('結清欠爸爸的500', '2026-11-13')).toBeNull();
    expect(localDebtPlan('房貸 20000', '2026-11-13')).toBeNull();
  });
});
