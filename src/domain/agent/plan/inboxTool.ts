import type { ExchangeRate, Project } from '@/db/types';
import { convertMinor, toMinor } from '@/domain/money';
import Decimal from 'decimal.js';
import { balanceLine, blockedStep, fmt, minorOf, str, usableAcc } from './helpers';
import type { AgentData, ResolvedStep, ToolName, Work } from './types';

function defaultResolveRate(rates: Map<string, ExchangeRate>, from: string, to: string): Decimal | null {
  if (from === to) return new Decimal(1);
  const direct = rates.get(`${from}>${to}`)?.rateDec;
  if (direct) return new Decimal(direct);
  const rev = rates.get(`${to}>${from}`)?.rateDec;
  if (!rev) return null;
  const n = new Decimal(rev);
  return n.gt(0) ? new Decimal(1).div(n) : null;
}

function defaultTravelDraftDefaults(draft: { currency?: string }, travel: Project | undefined, accCurrency: string, baseCurrency: string): { currency: string } {
  return { currency: draft.currency || (travel?.isTravel ? travel.currency : undefined) || accCurrency || baseCurrency };
}

export function manageInboxTool(a: Record<string, unknown>, d: AgentData, W: Work): ResolvedStep {
  const tool: ToolName = 'manage_inbox';
  const title = '處理收件匣';
  const all = d.inbox ?? [];
  if (!all.length) return blockedStep(tool, title, '收件匣目前沒有待確認項目');
  const action = a.action === 'skip' ? 'skip' : 'book';
  const kw = str(a.keyword).toLowerCase();
  const hits = kw ? all.filter((e) => `${e.item.merchant} ${e.item.text} ${e.drafts.map((x) => x.note).join(' ')}`.toLowerCase().includes(kw)) : all;
  if (!hits.length) return blockedStep(tool, title, `收件匣裡找不到符合「${str(a.keyword)}」的項目`);
  if (action === 'skip') {
    if (hits.some((e) => e.item.merge_with_id)) return blockedStep(tool, title, '有通知已登記合併，請在收件匣處理整組通知');
    const lines = hits.slice(0, 8).map((e) => {
      const label = e.item.merchant || e.drafts[0]?.note || e.item.text.slice(0, 20);
      const dr = e.drafts[0];
      return dr ? `${label}　${fmt(toMinor(dr.amount, dr.currency ?? d.baseCurrency), dr.currency ?? d.baseCurrency)}` : label;
    });
    if (hits.length > 8) lines.push(`…還有 ${hits.length - 8} 筆`);
    lines.push('帳戶餘額：不受影響');
    d.inbox = all.filter((e) => !hits.includes(e));
    return {
      op: { kind: 'inbox', action: 'skip', entries: hits },
      preview: { tool, title: `略過收件匣 ${hits.length} 筆`, lines, warnings: ['略過會直接從伺服器刪除這些項目，無法還原'] },
    };
  }
  const bookable = hits.filter((e) => e.drafts.length && e.dup?.level !== 'strong' && !e.review
    && !e.ambiguous && !e.item.merge_with_id && !e.needsAccountConfirmation);
  const travel = d.projects?.find((p) => p.id === d.travelProjectId);
  const rates = new Map((d.exchangeRates ?? []).map((r) => [`${r.base}>${r.quote}`, r]));
  const resolveRateFn = d.deps?.resolveRate ?? defaultResolveRate;
  const travelDefaultsFn = d.deps?.travelDraftDefaults ?? defaultTravelDraftDefaults;
  for (const e of bookable) for (const dr of e.drafts) {
    const acc = d.accounts.find((x) => x.id === dr.accountId && usableAcc(x));
    if (!acc) return blockedStep(tool, title, '有帳戶不存在或已封存，請到收件匣重新選擇');
    if (dr.kind === 'transfer') {
      const to = d.accounts.find((x) => x.id === dr.toAccountId && usableAcc(x));
      if (!to || to.id === acc.id || to.currency !== acc.currency) return blockedStep(tool, title, '跨幣別或無效的轉帳，請到收件匣手動處理');
    } else {
      const { currency } = travelDefaultsFn(dr, travel, acc.currency, d.baseCurrency);
      if (!resolveRateFn(rates, currency, acc.currency)) return blockedStep(tool, title, `缺少 ${currency}→${acc.currency} 匯率，請先更新匯率再預覽`);
    }
  }
  const dupN = hits.filter((e) => e.dup?.level === 'strong').length;
  const noDraft = hits.filter((e) => !e.drafts.length).length;
  const needsAccount = hits.filter((e) => e.needsAccountConfirmation).length;
  if (!bookable.length) return blockedStep(tool, title, needsAccount ? '請到收件匣確認付款帳戶後再入帳' : '請到收件匣核對金額、重複通知或其他待確認項目');
  const warnings: string[] = ['記帳後項目會從伺服器移除；「還原」會刪掉記下的帳目，但項目不會回到收件匣'];
  if (dupN) warnings.push(`${dupN} 筆疑似重複，會留在收件匣等你確認`);
  if (noDraft) warnings.push(`${noDraft} 筆看不懂金額，需要到收件匣手動記`);
  if (needsAccount) warnings.push(`${needsAccount} 則需確認付款帳戶，會保留在收件匣`);
  const lines: string[] = [];
  const touched = new Set<string>();
  for (const e of bookable) {
    for (const dr of e.drafts) {
      const acc = d.accounts.find((x) => x.id === dr.accountId);
      if (!acc) continue;
      const currency = dr.kind === 'transfer' ? acc.currency : travelDefaultsFn(dr, travel, acc.currency, d.baseCurrency).currency;
      const original = minorOf(dr.amount, currency);
      const amt = convertMinor(original, currency, acc.currency, resolveRateFn(rates, currency, acc.currency)!);
      const before = W.balances.get(acc.id) ?? acc.balanceMinor;
      if (dr.kind === 'transfer') {
        const to = d.accounts.find((x) => x.id === dr.toAccountId);
        if (!to) continue;
        W.balances.set(acc.id, before - amt);
        const bTo = W.balances.get(to.id) ?? to.balanceMinor;
        W.balances.set(to.id, bTo + amt);
        lines.push(`${dr.date}　${dr.note}　${fmt(amt, acc.currency)}　「${acc.name}」→「${to.name}」`);
        touched.add(acc.id); touched.add(to.id);
      } else {
        const after = before + (dr.kind === 'income' ? amt : -amt);
        W.balances.set(acc.id, after);
        lines.push(`${dr.date}　${dr.note}　${dr.kind === 'income' ? '＋' : '－'}${fmt(original, currency)}${currency !== acc.currency ? `（約 ${fmt(amt, acc.currency)}）` : ''}　→「${acc.name}」`);
        touched.add(acc.id);
      }
    }
  }
  for (const id of touched) {
    const acc = d.accounts.find((x) => x.id === id);
    if (acc) lines.push(balanceLine(acc, acc.balanceMinor, W.balances.get(id) ?? acc.balanceMinor, warnings));
  }
  d.inbox = all.filter((e) => !bookable.includes(e));
  return {
    op: { kind: 'inbox', action: 'book', entries: bookable, travelProjectId: d.travelProjectId ?? '' },
    preview: { tool, title: `把收件匣 ${bookable.length} 筆記帳`, lines, warnings, txCreated: bookable.reduce((s, e) => s + e.drafts.length, 0), accountsTouched: touched.size, accountIds: [...touched] },
  };
}
