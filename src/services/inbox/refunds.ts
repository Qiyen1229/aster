/**
 * 收件匣應收帳款核銷配對與退款自動沖銷原消費。
 */
import { normalizeShopWithAliases } from "@/domain/dedupe";
import { formatMoney, toMinor } from "@/domain/money";
import { addDays } from "@/domain/period";
import { isNonCompletedRefund } from "@/domain/sourceTemplates";
import { db } from "@/db/schema";
import { completeInboxDecision, recordFeedback } from "../decisionLog";
import { addTransaction, resolveAmounts } from "@/db/repo/ledger";
import { settleDebt } from "@/db/repo/plan";
import { fallbackAccount, inboxDraftShape, reserveInboxSource } from "../quickentry";
import type { InboxEntry, MatchedDebtCandidate, MatchedRefundCandidate } from "./types";
import { isLineChat, isPaymentRelayCard } from "./blocklist";
import { ackInbox, invalidateInboxReadOnly } from "./storage";
import { itemDate, itemEventMs, learnCard } from "./parsers";

export async function matchInboxDebts(entries: InboxEntry[]): Promise<void> {
  for (const e of entries) delete e.matchedDebts;
  const targets = entries.filter((e) => e.drafts.length > 0 && e.drafts[0].kind === 'income' && e.drafts[0].amount > 0);
  if (!targets.length) return;
  const openDebts = (await db.debts.toArray()).filter((d) => !d.deletedAt && !d.settled && d.direction === 'they_owe_me');
  if (!openDebts.length) return;
  const [people, accounts] = await Promise.all([db.people.toArray(), db.accounts.toArray()]);
  const peopleMap = new Map(people.map((p) => [p.id, p]));
  const accountsMap = new Map(accounts.map((a) => [a.id, a]));

  for (const e of targets) {
    const d = e.drafts[0];
    const cur = (d.currency ?? accountsMap.get(d.accountId)?.currency ?? 'TWD').trim().toUpperCase();
    const amountMinor = toMinor(d.amount, cur);
    const minDate = addDays(d.date, -45);
    const maxDate = addDays(d.date, 45);
    const hintText = `${e.item.text ?? ''} ${e.item.merchant ?? ''} ${d.note ?? ''}`.toLowerCase();

    const matched: MatchedDebtCandidate[] = openDebts
      .filter((debt) => (
        debt.amountMinor === amountMinor
        && debt.currency.trim().toUpperCase() === cur
        && debt.date >= minDate
        && debt.date <= maxDate
      ))
      .map((debt) => ({
        debtId: debt.id,
        personId: debt.personId,
        personName: peopleMap.get(debt.personId)?.name ?? '朋友',
        amountMinor: debt.amountMinor,
        currency: debt.currency,
        date: debt.date,
        note: debt.note,
      }))
      .sort((a, b) => {
        const aHit = hintText.includes(a.personName.toLowerCase()) ? 1 : 0;
        const bHit = hintText.includes(b.personName.toLowerCase()) ? 1 : 0;
        if (aHit !== bHit) return bHit - aHit;
        return b.date.localeCompare(a.date);
      });

    if (matched.length > 0) {
      e.matchedDebts = matched;
      const names = [...new Set(matched.map((c) => c.personName))].join('、');
      e.review = e.review || `疑似朋友還款（${names}），請確認沖銷應收`;
    }
  }
}

export async function settleInboxEntryWithDebt(
  entry: InboxEntry,
  debtId: string,
  opts?: { accountId?: string },
): Promise<void> {
  const draft = entry.drafts[0];
  const accountId = opts?.accountId ?? draft?.accountId ?? await fallbackAccount();
  const date = draft?.date ?? itemDate(entry.item);
  const ts = itemEventMs(entry.item) ?? Date.now();
  const note = (draft?.note || entry.item.merchant || '').trim() || undefined;
  const sourceId = `inbox-${entry.item.id}`;
  await reserveInboxSource(sourceId, inboxDraftShape(entry.drafts));
  const settledId = await settleDebt(debtId, accountId, { date, ts, note, requireUnsettled: true });
  const settleTxId = (await db.debts.get(settledId))?.settleTransferId;
  await completeInboxDecision({
    itemId: entry.item.id, source: entry.item.source, decisionId: entry.decisionId, outcome: 'manual_booked',
    ledgerRefs: settleTxId ? [{ kind: 'tx', id: settleTxId }] : [],
  }).catch(() => undefined);
  if (entry.decisionId) {
    await recordFeedback({
      decisionId: entry.decisionId,
      ruleId: undefined,
      signalType: 'confirm_clean',
    }).catch(() => undefined);
  }
  const fromFallback = !opts?.accountId && (!draft || draft.accountSource === 'default');
  const fromDefaultDraft = Boolean(opts?.accountId && draft && opts.accountId === draft.accountId && draft.accountSource === 'default');
  if (accountId && !fromFallback && !fromDefaultDraft && !(entry.item.source === 'notify' && (isLineChat(entry.item.card) || isPaymentRelayCard(entry.item.card)))) {
    learnCard(entry.item.card, accountId);
  }
  await db.meta.put({ key: `booked:${sourceId}`, value: true }).catch(() => undefined);
  await ackInbox([entry.item.id]);
  await db.meta.put({ key: `acked:${sourceId}`, value: true }).catch(() => undefined);
  invalidateInboxReadOnly();
}

const REFUND_SIGNAL_RE = /退款|退刷|刷退|退費|退貨|折讓|refund|credit\s*back|chargeback/i;

/** 收到退款通知時，自動尋找過去 60 天（無候選時放寬至 180 天）內同幣別、具店家或帳戶佐證的原消費，供一鍵沖銷原分類與帳戶 */
export async function matchInboxRefunds(entries: InboxEntry[]): Promise<void> {
  for (const e of entries) delete e.matchedRefunds;
  const targets = entries.filter((e) => {
    const d = e.drafts[0];
    if (!d || d.kind !== 'income' || d.amount <= 0) return false;
    if (d.categoryId === 'inc-salary') return false;
    if (isNonCompletedRefund(e.item.text)) return false;
    return REFUND_SIGNAL_RE.test(`${e.item.text} ${e.item.merchant} ${d.note}`) || d.categoryId === 'inc-refund';
  });
  if (!targets.length) return;

  const dates = targets.map((e) => e.drafts[0].date).sort();
  const minDate = addDays(dates[0], -180);
  const maxDate = addDays(dates[dates.length - 1], 1);
  const [recentTxs, allRefunds] = await Promise.all([
    db.transactions.where('date').between(minDate, maxDate, true, true).toArray(),
    db.transactions.where('date').aboveOrEqual(minDate).filter((t) => !t.deletedAt && t.type === 'income' && Boolean(t.refundOfTxId)).toArray(),
  ]);
  const refundedByOrig = new Map<string, number>();
  for (const rt of allRefunds) {
    if (!rt.refundOfTxId) continue;
    refundedByOrig.set(rt.refundOfTxId, (refundedByOrig.get(rt.refundOfTxId) ?? 0) + rt.amountMinor);
  }
  const expenses = recentTxs.filter(
    (t) => !t.deletedAt && t.type === 'expense' && !t.transferId && !t.stockTradeId && !t.dividendId,
  );
  if (!expenses.length) return;

  const [accountsList, aliasesList] = await Promise.all([db.accounts.toArray(), db.merchant_aliases.toArray()]);
  const accountsMap = new Map(accountsList.map((a) => [a.id, a]));
  const aliasOverrides: Record<string, string> = Object.fromEntries(aliasesList.map((a) => [a.rawKey, a.alias]));
  for (const e of targets) {
    const d = e.drafts[0];
    const cur = (d.currency ?? accountsMap.get(d.accountId)?.currency ?? 'TWD').trim().toUpperCase();
    const amountMinor = toMinor(d.amount, cur);
    const refundShop = normalizeShopWithAliases([e.item.merchant, d.note].filter(Boolean).join(' '), aliasOverrides);

    const collectCandidates = (windowDays: number) => {
      const eMinDate = addDays(d.date, -windowDays);
      const normalScored: Array<{ cand: MatchedRefundCandidate; score: number }> = [];
      const overScored: Array<{ cand: MatchedRefundCandidate; score: number; overMinor: number }> = [];

      for (const t of expenses) {
        if (t.date < eMinDate || t.date > d.date) continue;
        if (t.currency.trim().toUpperCase() !== cur) continue;
        const alreadyRefunded = refundedByOrig.get(t.id) ?? 0;
        const remainingMinor = t.amountMinor - alreadyRefunded;
        if (remainingMinor <= 0) continue;

        const txShop = normalizeShopWithAliases([t.merchant, t.note].filter(Boolean).join(' '), aliasOverrides);
        const shopMatch = Boolean(refundShop && txShop && (txShop.includes(refundShop) || refundShop.includes(txShop)));
        const sameAccount = t.accountId === d.accountId;

        if (amountMinor <= remainingMinor) {
          const exactAmt = amountMinor === remainingMinor;
          if (exactAmt) {
            // 純金額相符但無店家或帳戶佐證時不主動推薦，避免跨店誤配
            if (!shopMatch && !sameAccount) continue;
            const score = 50 + (shopMatch ? 40 : 0) + (sameAccount ? 15 : 0);
            normalScored.push({
              score,
              cand: {
                txId: t.id,
                date: t.date,
                merchant: t.merchant ?? '',
                note: t.note,
                amountMinor: t.amountMinor,
                currency: t.currency,
                accountId: t.accountId,
                categoryId: t.categoryId,
                projectId: t.projectId,
                matchKind: 'exact',
              },
            });
          } else {
            // 部分退款必須有明確商家吻合才推薦
            if (!shopMatch) continue;
            const score = 50 + (sameAccount ? 15 : 0);
            normalScored.push({
              score,
              cand: {
                txId: t.id,
                date: t.date,
                merchant: t.merchant ?? '',
                note: t.note,
                amountMinor: t.amountMinor,
                currency: t.currency,
                accountId: t.accountId,
                categoryId: t.categoryId,
                projectId: t.projectId,
                matchKind: 'partial',
              },
            });
          }
        } else if (shopMatch && (amountMinor - remainingMinor) <= Math.max(remainingMinor * 0.25, 50000)) {
          const overAmountMinor = amountMinor - remainingMinor;
          const score = (shopMatch ? 40 : 0) + (sameAccount ? 15 : 0);
          overScored.push({
            score,
            overMinor: overAmountMinor,
            cand: {
              txId: t.id,
              date: t.date,
              merchant: t.merchant ?? '',
              note: t.note,
              amountMinor: t.amountMinor,
              currency: t.currency,
              accountId: t.accountId,
              categoryId: t.categoryId,
              projectId: t.projectId,
              matchKind: 'partial',
              overAmountMinor,
            },
          });
        }
      }
      return { normalScored, overScored };
    };

    let { normalScored, overScored } = collectCandidates(60);
    if (normalScored.length === 0) {
      const extended = collectCandidates(180);
      if (extended.normalScored.length > 0) {
        normalScored = extended.normalScored;
      } else if (overScored.length === 0) {
        overScored = extended.overScored;
      }
    }

    if (normalScored.length > 0) {
      normalScored.sort((a, b) => b.score - a.score || b.cand.date.localeCompare(a.cand.date));
      e.matchedRefunds = normalScored.slice(0, 3).map((x) => x.cand);
      const top = e.matchedRefunds[0];
      const md = top.date.slice(5).replace('-', '/');
      const label = top.merchant || top.note || '原消費';
      e.review = e.review || `這筆 ${formatMoney(amountMinor, cur)} 退款是否抵銷 ${md} 的 ${label} 消費？`;
    } else if (overScored.length > 0) {
      overScored.sort((a, b) => b.score - a.score || a.overMinor - b.overMinor || b.cand.date.localeCompare(a.cand.date));
      e.matchedRefunds = overScored.slice(0, 3).map((x) => x.cand);
      const top = e.matchedRefunds[0];
      const md = top.date.slice(5).replace('-', '/');
      const label = top.merchant || top.note || '原消費';
      e.review = e.review || `這筆 ${formatMoney(amountMinor, cur)} 退款與 ${md} 的 ${label} 消費最接近，但超額 ${formatMoney(top.overAmountMinor!, cur)}，請確認`;
    }
  }
}

/** 確認將收件匣退款項目沖銷至原消費（沿用原分類、原帳戶與原專案，並從統計與預算支出中扣回） */
export async function offsetInboxEntryAsRefund(
  entry: InboxEntry,
  origTxId: string,
): Promise<{ txId: string }> {
  const orig = await db.transactions.get(origTxId);
  if (!orig || orig.deletedAt) throw new Error('找不到原本的消費紀錄，請重新整理收件匣');
  if (orig.type !== 'expense') throw new Error('只能沖銷支出類型的原消費紀錄');
  const sourceId = `inbox-${entry.item.id}`;
  const txId = `${sourceId}-0`;
  const draft = entry.drafts[0];
  const origCur = orig.currency.trim().toUpperCase();
  const cur = (draft?.currency ?? orig.currency).trim().toUpperCase();
  if (cur !== origCur) {
    throw new Error(`退款幣別（${cur}）與原消費幣別（${origCur}）不一致`);
  }
  const amountMinor = draft ? toMinor(draft.amount, cur) : orig.amountMinor;
  const date = draft?.date ?? itemDate(entry.item);
  const ts = itemEventMs(entry.item) ?? Date.now();
  const input = {
      id: txId,
      type: 'income' as const,
      accountId: orig.accountId,
      categoryId: orig.categoryId,
      projectId: orig.projectId,
      refundOfTxId: orig.id,
      amountMinor,
      currency: cur,
      date,
      ts,
      merchant: entry.item.merchant || orig.merchant,
      note: `退款抵銷：${orig.merchant || orig.note || '原消費'}`,
      decisionId: entry.decisionId,
  };
  const amounts = await resolveAmounts(input);
  await reserveInboxSource(sourceId, inboxDraftShape(entry.drafts));
  const inserted = await db.transaction('rw', [db.transactions, db.accounts, db.attachments], async () => {
    const current = await db.transactions.get(origTxId);
    if (!current || current.deletedAt || current.updatedAt !== orig.updatedAt) throw new Error('原消費已變更，請重新整理後再沖銷');
    const existing = await db.transactions.get(txId);
    if (existing) {
      if (!existing.deletedAt && existing.refundOfTxId === origTxId && existing.amountMinor === amountMinor) return false;
      throw new Error('此通知已有帳目紀錄，請先核對原帳目');
    }
    const refunds = await db.transactions.filter((t) => !t.deletedAt && t.type === 'income' && t.refundOfTxId === origTxId).toArray();
    const remaining = current.amountMinor - refunds.reduce((sum, t) => sum + t.amountMinor, 0);
    if (amountMinor <= 0 || amountMinor > remaining) {
      throw new Error(`退款金額超過原消費剩餘可沖銷額度（剩餘 ${formatMoney(Math.max(0, remaining), cur)}）`);
    }
    await addTransaction(input, amounts);
    return true;
  });
  await completeInboxDecision({
    itemId: entry.item.id, source: entry.item.source, decisionId: entry.decisionId, outcome: 'manual_booked',
    ledgerRefs: [{ kind: 'tx', id: txId }],
  }).catch(() => undefined);
  if (inserted && entry.decisionId) {
    await recordFeedback({
      decisionId: entry.decisionId,
      ruleId: undefined,
      txId,
      signalType: 'confirm_clean',
    }).catch(() => undefined);
  }
  await db.meta.put({ key: `booked:${sourceId}`, value: true }).catch(() => undefined);
  await ackInbox([entry.item.id]);
  await db.meta.put({ key: `acked:${sourceId}`, value: true }).catch(() => undefined);
  invalidateInboxReadOnly();
  return { txId };
}
