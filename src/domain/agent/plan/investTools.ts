import { twFee, twSellTax, twTaxRate, tradeValue } from '@/domain/invest/fees-tw';
import { computePosition } from '@/domain/invest/position';
import { currencyInfo, toMinor } from '@/domain/money';
import Decimal from 'decimal.js';
import { balanceLine, baseOnly, blockedStep, dateOrNull, findAccount, fmt, minorOf, num, str, usableAcc } from './helpers';
import type { AgentData, ResolvedStep, ToolName, Work } from './types';

function resolveBrokerageAccount(d: AgentData, requestedAccount: string) {
  const broker = d.accounts.find((x) => x.id === d.defaultBrokerageId && usableAcc(x)) ?? d.accounts.find((x) => usableAcc(x) && x.type === 'brokerage');
  const settle = broker?.brokerage?.settlementAccountId ? d.accounts.find((x) => x.id === broker.brokerage!.settlementAccountId && usableAcc(x)) : undefined;
  const acc = (requestedAccount ? findAccount(d.accounts, requestedAccount) : undefined) ?? settle ?? broker ?? d.accounts.find((x) => usableAcc(x) && x.type === 'bank');
  return { broker, acc };
}

/** 買進（扣款）與賣出（入帳）共用：賣出會檢查持股夠不夠（含這份計畫前面步驟的買賣），並算出手續費與證交稅、實拿金額 */
export function tradeStockTool(side: 'buy' | 'sell', a: Record<string, unknown>, d: AgentData, W: Work): ResolvedStep {
  const buy = side === 'buy';
  const title = buy ? '買進股票' : '賣出股票';
  const tool: ToolName = buy ? 'buy_stock' : 'sell_stock';
  const symbol = str(a.symbol).toUpperCase();
  const stock = (d.stocks ?? []).find((s) => s.symbol.toUpperCase() === symbol);
  if (!stock) return blockedStep(tool, title, buy ? `投資頁裡還沒有「${symbol || '（未說明）'}」這檔標的，請先到「帳戶 → 投資」新增一次交易，之後就能用說的買進` : `投資頁裡沒有「${symbol || '（未說明）'}」這檔標的`);
  // 台股的 market 是 TWSE（上市）、TPEX（上櫃）、EMERGING（興櫃）；美股需要匯率，請到投資頁記錄
  if (!['TWSE', 'TPEX', 'EMERGING'].includes(stock.market) || stock.currency !== d.baseCurrency) return blockedStep(tool, title, `「${stock.symbol}」不是台股／主幣別標的，請到投資頁記錄${buy ? '買進' : '賣出'}（需要匯率與手續費設定）`);
  const shares = num(a.shares);
  if (!(shares > 0)) return blockedStep(tool, title, '股數必須大於 0');
  // 賣出：持股要夠（以目前持股，加上這份計畫前面步驟的買賣）
  const held = W.shares.get(stock.id) ?? new Decimal(d.holdings?.[stock.id] ?? 0);
  if (!buy && new Decimal(shares).gt(held)) return blockedStep(tool, title, `「${stock.symbol}」目前只有 ${held.toString()} 股，不夠賣 ${shares} 股`);
  const priceGiven = num(a.price);
  const price = priceGiven > 0 ? new Decimal(priceGiven) : stock.priceDec ? new Decimal(stock.priceDec) : null;
  if (!price || price.lte(0)) return blockedStep(tool, title, `沒有「${stock.symbol}」的報價，請說明成交價（例如「${buy ? '買' : '賣'} 1000 股 0050，價格 180」）`);
  // 證券戶：投資設定的預設證券戶，沒有就用第一個證券帳戶（和投資頁的交易表單一樣）；扣款帳戶：你說的 → 證券戶的交割帳戶 → 證券戶本身
  const { broker, acc } = resolveBrokerageAccount(d, str(a.account));
  if (!acc) return blockedStep(tool, title, str(a.account) ? `找不到帳戶「${str(a.account)}」` : `請說明${buy ? '從' : '轉入'}哪個帳戶`);
  if (!baseOnly(acc, d)) return blockedStep(tool, title, `${buy ? '扣款' : '入帳'}帳戶是外幣帳戶，請到投資頁記錄${buy ? '買進' : '賣出'}`);
  const sharesD = new Decimal(shares);
  const gross = toMinor(tradeValue(price, sharesD), stock.currency);
  const fee = d.feeConfig ? twFee(price, sharesD, d.feeConfig, stock.lotSize) : 0;
  // 證交稅只有賣出才有：依標的類型（股票、ETF、債券 ETF）與你在投資設定的稅率
  const tax = !buy && d.feeConfig ? twSellTax(price, sharesD, twTaxRate(stock.assetType, d.feeConfig, stock.taxRateDec)) : 0;
  const net = buy ? gross + fee : gross - fee - tax; // 買：付出；賣：實拿
  const date = dateOrNull(a.date) ?? d.today;
  const before = W.balances.get(acc.id) ?? acc.balanceMinor, after = buy ? before - net : before + net;
  W.balances.set(acc.id, after);
  W.shares.set(stock.id, buy ? held.plus(sharesD) : held.minus(sharesD));
  d.trades?.push({ id: `draft-trade-${W.draftSeq++}`, stockId: stock.id, accountId: broker?.id ?? acc.id, type: side,
    date, ts: new Date(`${date}T12:00:00`).getTime(), sharesDec: sharesD.toString(), priceDec: price.toString(),
    feeMinor: fee, taxMinor: tax, fxRateDec: '1', isDCA: false, syncToLedger: true, note: '', createdAt: 0, updatedAt: 0,
  });
  const warnings: string[] = [];
  if (priceGiven > 0 && stock.priceDec && Math.abs(priceGiven - Number(stock.priceDec)) / Number(stock.priceDec) > 0.05) warnings.push(`你說的成交價 ${priceGiven} 和最近報價 ${stock.priceDec} 差超過 5%，請確認`);
  if (!(priceGiven > 0)) warnings.push(`沒有指定成交價，先以最近報價 ${stock.priceDec} 試算（實際成交價以券商為準，執行前可改說「價格 xxx」）`);
  const lotText = shares >= 1000 && shares % 1000 === 0 ? `${shares / 1000} 張` : `${shares} 股`;
  return {
    op: { kind: 'trade', input: { side, stockId: stock.id, accountId: broker?.id ?? acc.id, date, sharesDec: sharesD.toString(), priceDec: price.toString(), feeMinor: fee, taxMinor: tax, cashAccountId: acc.id } },
    preview: {
      tool, title: `${buy ? '買進' : '賣出'} ${stock.symbol} ${stock.name} ${lotText} @ ${price.toString()}`,
      lines: [
        buy ? `成交金額 ${fmt(gross, stock.currency)}、手續費約 ${fmt(fee, stock.currency)}，共 ${fmt(net, stock.currency)}（${date}）`
          : `成交金額 ${fmt(gross, stock.currency)}、手續費約 ${fmt(fee, stock.currency)}、證交稅約 ${fmt(tax, stock.currency)}，實拿 ${fmt(net, stock.currency)}（${date}）`,
        balanceLine(acc, before, after, warnings),
        buy ? '會同步記一筆「股票買進」帳目（不計入收支），手續費另記支出' : '會同步記一筆「股票賣出」帳目（不計入收支），手續費與證交稅另記支出；已實現損益依你的成本法在投資頁計算',
      ],
      warnings, txCreated: fee + tax > 0 ? 2 : 1, accountsTouched: 1, accountIds: [acc.id],
    },
  };
}

export function addDividendTool(a: Record<string, unknown>, d: AgentData, W: Work): ResolvedStep {
  const tool: ToolName = 'add_dividend';
  const title = '記錄股利';
  const symbol = str(a.symbol).toUpperCase();
  const stock = (d.stocks ?? []).find((s) => s.symbol.toUpperCase() === symbol);
  if (!stock) return blockedStep(tool, title, `投資頁裡沒有「${symbol || '（未說明）'}」這檔標的`);
  if (stock.currency !== d.baseCurrency) return blockedStep(tool, title, '外幣標的的股利請到投資頁記錄（需要匯率）');
  const per = num(a.per_share);
  if (!(per > 0)) return blockedStep(tool, title, '請說明每股股利（或每股配股數）');
  const kind = a.kind === 'stock' ? 'stock' : 'cash';
  const payDate = dateOrNull(a.pay_date) ?? d.today;
  const exDate = dateOrNull(a.ex_date) ?? payDate;
  if (payDate < exDate) return blockedStep(tool, title, '發放日不能早於除息日');
  const held = d.trades
    ? computePosition(d.trades.filter((t) => !t.deletedAt && t.stockId === stock.id && t.date < exDate), 'avg', currencyInfo(stock.currency).exp).shares
    : new Decimal(W.shares.get(stock.id) ?? d.holdings?.[stock.id] ?? 0);
  if (held.lte(0)) return blockedStep(tool, title, `除息日前沒有「${stock.symbol}」的持股，請確認除息日與歷史交易`);
  const status = payDate > d.today ? 'announced' : 'paid';
  const { acc } = resolveBrokerageAccount(d, str(a.account));
  if (!acc) return blockedStep(tool, title, str(a.account) ? `找不到帳戶「${str(a.account)}」` : '請說明現金入帳帳戶');
  if (acc.currency !== stock.currency) return blockedStep(tool, title, `入帳帳戶幣別和標的不同（需要匯率），請到投資頁記錄`);
  const cur = stock.currency;
  const gross = kind === 'cash' ? toMinor(new Decimal(per).mul(held), cur) : 0;
  const withholding = cur === 'USD' ? Math.floor(gross * 0.3) : 0;
  // 與 repo/invest 的 nhiSupplement 相同：台股單次 ≥ 2 萬扣 2.11% 二代健保（上限 NT$10,000,000，四捨五入）
  const nhi = cur === 'TWD' && gross >= 2_000_000
    ? toMinor(Decimal.min(gross, 1_000_000_000).div(100).mul('0.0211').toDecimalPlaces(0, Decimal.ROUND_HALF_UP), 'TWD')
    : 0;
  const requestedFee = a.fee == null ? 0 : num(a.fee);
  if (!Number.isFinite(requestedFee) || requestedFee < 0) return blockedStep(tool, title, '匯費必須是非負金額');
  const fee = kind === 'cash' ? minorOf(requestedFee, cur) : 0;
  const net = Math.max(0, gross - withholding - nhi - fee);
  const warnings: string[] = [];
  const lines: string[] = [];
  const perD = new Decimal(per);
  if (kind === 'cash') {
    lines.push(`每股 ${per} × ${held.toString()} 股 = ${fmt(gross, cur)}`);
    lines.push(`預扣 ${fmt(withholding, cur)}、二代健保 ${fmt(nhi, cur)}、匯費 ${fmt(fee, cur)} → 實拿 ${fmt(net, cur)}`);
    if (status === 'paid' && net > 0) {
      const before = W.balances.get(acc.id) ?? acc.balanceMinor;
      W.balances.set(acc.id, before + net);
      lines.push(balanceLine(acc, before, before + net, warnings));
    }
  } else {
    const extra = perD.mul(held).floor();
    lines.push(`每股配 ${per} 股 × ${held.toString()} 股 = 配 ${extra.toString()} 股（不足 1 股不記）`);
    if (status === 'paid') {
      W.shares.set(stock.id, (W.shares.get(stock.id) ?? held).plus(extra));
      (d.trades ??= []).push({ id: `draft-dividend-${W.draftSeq++}`, stockId: stock.id, accountId: acc.id, type: 'stock_dividend', date: payDate, ts: new Date(`${payDate}T09:00:00`).getTime(), sharesDec: extra.toString(), priceDec: '0', feeMinor: 0, taxMinor: 0, fxRateDec: '1', isDCA: false, syncToLedger: false, note: '', createdAt: 0, updatedAt: 0 });
    }
    lines.push('帳戶餘額：不受影響（配股只增加持股）');
  }
  lines.push(`除息日 ${exDate}、發放日 ${payDate}${status === 'announced' ? '（還沒發放，先記為已宣告，不入帳）' : ''}`);
  if (status === 'paid') warnings.push('預扣與健保是依常見規則估算，實際以券商為準；執行後可到投資頁修改');
  return {
    op: { kind: 'dividend', input: { stockId: stock.id, accountId: acc.id, kind, exDate, payDate, perShareDec: perD.toString(), sharesHeldDec: held.toString(), grossMinor: gross, withholdingTaxMinor: withholding, nhiSupplementMinor: nhi, feeMinor: fee, netMinor: kind === 'cash' ? net : 0, currency: cur, status, syncToLedger: true } },
    preview: { tool, title: `${stock.symbol} ${kind === 'cash' ? '現金股利' : '股票股利'} ${kind === 'cash' ? fmt(net, cur) : `配 ${perD.mul(held).floor()} 股`}`, lines, warnings, txCreated: kind === 'cash' && status === 'paid' && net > 0 ? 1 : 0, accountsTouched: kind === 'cash' && status === 'paid' && net > 0 ? 1 : 0, accountIds: kind === 'cash' && status === 'paid' && net > 0 ? [acc.id] : [] },
  };
}
