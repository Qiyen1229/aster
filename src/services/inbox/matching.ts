/**
 * 收件匣去重、匯率檢查、模板漂移分析、決策紀錄掛載與整批前處理。
 */
import { shortDate } from "@/domain/nlp";
import { findDuplicate, normalizeShopWithAliases, type DupCandidate, type FindDupOptions } from "@/domain/dedupe";
import { cleanDisplayNote } from "@/domain/displayNote";
import { formatMoney, toMinor } from "@/domain/money";
import { addDays, toDateKey, todayKey } from "@/domain/period";
import { detectTemplateDrift, isFutureScheduledIncome, isNonCompletedRefund, parseSourceTemplate, TEMPLATE_VERSION } from "@/domain/sourceTemplates";
import { db } from "@/db/schema";
import type { AutoDecision, AutoDecisionCandidate } from "@/db/types";
import { useSettings } from "@/stores/settings";
import { getRate } from "../fx";
import { evaluateDraftContext } from "../autocat";
import { pruneDecisions, recordDecision, recordRuleExposure } from "../decisionLog";
import { travelDraftDefaults } from "../quickentry";
import { SOURCE_LABEL, type InboxEntry, type InboxRaw } from "./types";
import { isBlockedInboxNotice, judgeNotice, TXN_WORDS } from "./blocklist";
import { effectiveChannelSource, TEMPLATE_HISTORY_KEY, type StoredTemplateRecord } from "./channelHealth";
import { buildInboxEvalInput, draftsFromItem, explicitEventMs, inferHintSource, isNoticeAmbiguous, itemDate, itemEventMs, RETRY_WINDOW_MS, type InboxParseContext as Ctx } from "./parsers";
import { evaluateInboxAutoBook } from "./policy";
import { matchInboxDebts, matchInboxRefunds } from "./refunds";

const SHORT_DEDUP_WINDOW_MS = 15_000;
const BANK_MATCH_WINDOW_MS = 60_000;
const AMOUNTLESS_TX_SIGNAL_RE = /消費|刷卡|付款|扣款|扣帳|簽帳|交易|授權|請款|轉帳|轉出|轉入|入帳|存入|匯款|提款|支付|儲值|退款|apple\s*pay|google\s*pay|line\s*pay/i;
const BANK_OR_PAY_KEYWORDS = [
  '中國信託', '中信', '國泰世華', '國泰', '玉山', '台新', 'richart', '富邦', '台北富邦',
  '永豐', '聯邦', '兆豐', '第一銀行', '華南', '合庫', '彰化銀行', '彰銀', '凱基', '元大',
  '新光', '星展', '樂天', '渣打', '匯豐', '滙豐', '王道', '陽信', '遠東', '郵局',
  'line pay', 'line bank', '街口', 'apple pay', 'google pay', '全支付', '悠遊付',
];

function extractBankPayKeywords(text: string): string[] {
  const norm = text.normalize('NFKC').toLowerCase();
  const hits: string[] = [];
  for (const kw of BANK_OR_PAY_KEYWORDS) {
    if (norm.includes(kw)) hits.push(kw);
  }
  if (hits.includes('中國信託') && !hits.includes('中信')) hits.push('中信');
  if (hits.includes('中信') && !hits.includes('中國信託')) hits.push('中國信託');
  if (hits.includes('國泰世華') && !hits.includes('國泰')) hits.push('國泰');
  if (hits.includes('國泰') && !hits.includes('國泰世華')) hits.push('國泰世華');
  return hits;
}

/**
 * 標出可能重複的項目：先和收件匣裡較早的一則比（Apple Pay 與銀行簡訊常常通知同一筆付款），
 * 再和帳本裡前後一天的帳目比（電子發票載具、手動記帳）。只標記，不刪除。
 * 一則只標一個最像的；只處理「一則一筆」的項目（Siri 多筆的不比對），另對無金額通知進行跨管道短時間去重。
 */
export async function markDuplicates(entries: InboxEntry[], today = todayKey()): Promise<void> {
  for (const e of entries) delete e.dup;
  const single = entries.filter((e) => e.drafts.length === 1 && e.drafts[0].kind !== 'transfer');
  const amountless = entries.filter((e) => e.drafts.length === 0 && !e.item.merge_with_id
    && (e.item.source === 'applepay' || AMOUNTLESS_TX_SIGNAL_RE.test(`${e.item.merchant} ${e.item.text}`)));
  const singleTransfers = entries.filter((e) => e.drafts.length === 1 && e.drafts[0].kind === 'transfer');
  if (!single.length && !amountless.length && !singleTransfers.length) return;
  const accounts = new Map((await db.accounts.toArray()).map((a) => [a.id, a]));
  if (single.length) {
    const probeOf = (e: InboxEntry) => {
      const d = e.drafts[0];
      const cur = d.currency ?? accounts.get(d.accountId)?.currency ?? 'TWD';
      return {
        cur,
        p: {
          date: d.date,
          amountMinor: toMinor(d.amount, cur),
          currency: cur,
          accountId: d.accountId,
          text: `${e.item.merchant} ${d.note}`,
          source: effectiveChannelSource(e.item),
          eventAt: itemEventMs(e.item),
          sourceEventId: e.item.source_event_id ?? undefined,
        },
      };
    };
    const ordered = [...single].sort((a, b) => a.item.id - b.item.id);
    const dates = ordered.map((e) => e.drafts[0].date).sort();
    const [rows, aliasRows, habitRows, multiHabitRow] = await Promise.all([
      db.transactions.where('date').between(addDays(dates[0], -3), addDays(dates[dates.length - 1], 3), true, true)
        .filter((t) => !t.deletedAt && !t.categoryId.startsWith('sys-') && (t.type === 'expense' || t.type === 'income')).toArray(),
      db.merchant_aliases.toArray().catch(() => []),
      db.transactions.where('date').between(addDays(today, -60), today, true, true)
        .filter((t) => !t.deletedAt && !t.categoryId.startsWith('sys-') && (t.type === 'expense' || t.type === 'income')).toArray(),
      db.meta.get('inbox.habitMultiShops').catch(() => undefined),
    ]);
    const aliases: Record<string, string> = {};
    for (const a of aliasRows) {
      if (a.rawKey && a.alias) aliases[a.rawKey] = a.alias;
    }
    const dayShopCounts = new Map<string, number>();
    for (const t of habitRows) {
      const shop = normalizeShopWithAliases(t.merchant || t.note, aliases);
      if (shop.length < 2) continue;
      const key = `${t.date}|${shop}`;
      dayShopCounts.set(key, (dayShopCounts.get(key) ?? 0) + 1);
    }
    const habitShops = new Set<string>(Array.isArray(multiHabitRow?.value) ? (multiHabitRow.value as string[]) : []);
    for (const [k, cnt] of dayShopCounts) {
      if (cnt >= 2) habitShops.add(k.split('|')[1]);
    }
    const dupOpts: FindDupOptions = { aliases, habitShops, maxDayGap: 3, allowOverseasFee: true };
    const ledger = new Map(rows.map((t) => [t.id, t]));
    const ledgerCands = (kind: string): DupCandidate[] => rows.filter((t) => t.type === kind)
      .map((t) => ({ id: t.id, date: t.date, amountMinor: t.amountMinor, currency: t.currency, accountId: t.accountId, text: `${t.merchant ?? ''} ${t.note}`, eventAt: t.ts }));
    const exp = ledgerCands('expense');
    const inc = ledgerCands('income');

    for (let i = 0; i < ordered.length; i++) {
      const e = ordered[i];
      const { cur, p } = probeOf(e);
      // 收件匣內：排除同來源且超過短重試視窗的項目（除非 source_event_id 相同）
      const earlier = ordered.slice(0, i).filter((o) => {
        if (o.drafts[0].kind !== e.drafts[0].kind) return false;
        if (effectiveChannelSource(o.item) !== p.source) return true;
        if (e.item.source_event_id && o.item.source_event_id && e.item.source_event_id === o.item.source_event_id) return true;
        const noticeAt = explicitEventMs(e.item.event_at);
        const earlierAt = explicitEventMs(o.item.event_at);
        if (noticeAt !== undefined && earlierAt !== undefined && noticeAt !== earlierAt) return false;
        const oAt = itemEventMs(o.item);
        return p.eventAt !== undefined && oAt !== undefined && Math.abs(p.eventAt - oAt) <= RETRY_WINDOW_MS;
      }).map((o) => {
        const q = probeOf(o);
        return { id: String(o.item.id), ...q.p };
      });
      const inboxHit = findDuplicate(p, earlier, dupOpts);
      const ledgerHit = findDuplicate(p, e.drafts[0].kind === 'income' ? inc : exp, dupOpts);
      const useLedger = Boolean(ledgerHit && (!inboxHit || (ledgerHit.level === 'strong' && inboxHit.level !== 'strong')));
      if (useLedger && ledgerHit) {
        const t = ledger.get(ledgerHit.id)!;
        e.dup = { level: ledgerHit.level, from: 'ledger', txId: t.id, label: `${shortDate(t.date, today)} ${t.merchant || t.note || '已記的帳'} ${formatMoney(t.amountMinor, cur)}` };
      } else if (inboxHit) {
        const other = ordered.find((o) => String(o.item.id) === inboxHit.id)!;
        e.dup = {
          level: inboxHit.level, from: 'inbox', inboxId: other.item.id,
          label: `${SOURCE_LABEL[effectiveChannelSource(other.item)]?.label ?? '另一則'} 那筆`,
        };
      }
    }
  }
  // 單筆轉帳亦比對帳本轉帳紀錄，避免跨通道轉帳通知重複入帳
  if (singleTransfers.length) {
    const tDates = singleTransfers.map((e) => e.drafts[0].date).sort();
    const ledgerTransfers = await db.transfers
      .where('date')
      .between(addDays(tDates[0], -1), addDays(tDates[tDates.length - 1], 1), true, true)
      .filter((tr) => !tr.deletedAt)
      .toArray();
    for (const e of singleTransfers) {
      const d = e.drafts[0];
      const cur = d.currency ?? accounts.get(d.accountId)?.currency ?? 'TWD';
      const amtMinor = toMinor(d.amount, cur);
      const hit = ledgerTransfers.find(
        (tr) =>
          tr.date === d.date &&
          tr.fromAmountMinor === amtMinor &&
          tr.fromAccountId === d.accountId &&
          (!d.toAccountId || tr.toAccountId === d.toAccountId),
      );
      if (hit) {
        e.dup = {
          level: 'strong',
          from: 'ledger',
          txId: hit.id,
          label: `${shortDate(hit.date, today)} ${hit.note || '轉帳'} ${formatMoney(hit.fromAmountMinor, cur)}`,
        };
      }
    }
  }
  // 無金額通知（如 LINE 卡片／銀行推播摘要）若在短時間內有跨管道通知或帳本紀錄，標記為高度可能重複
  if (amountless.length) {
    const aDates = amountless.map((e) => {
      const ms = itemEventMs(e.item);
      return ms !== undefined ? toDateKey(new Date(ms)) : (e.item.occurred?.slice(0, 10) || today);
    }).sort();
    const amountlessLedgerRows = await db.transactions
      .where('date')
      .between(addDays(aDates[0], -1), addDays(aDates[aDates.length - 1], 1), true, true)
      .filter((t) => !t.deletedAt && !t.categoryId.startsWith('sys-') && (t.type === 'expense' || t.type === 'income'))
      .toArray();
    for (const e of amountless) {
      const eMs = itemEventMs(e.item);
      if (eMs === undefined) continue;
      const eKws = extractBankPayKeywords(`${e.item.card ?? ''} ${e.item.merchant} ${e.item.text}`);
      const eSrc = effectiveChannelSource(e.item);

      let bestTx: typeof amountlessLedgerRows[number] | null = null;
      let bestTxDiff = Infinity;
      for (const t of amountlessLedgerRows) {
        const tTime = t.ts || t.createdAt;
        if (!tTime) continue;
        const diff = Math.abs(eMs - tTime);
        const tKws = extractBankPayKeywords(`${accounts.get(t.accountId)?.name ?? ''} ${t.merchant ?? ''} ${t.note}`);
        const kwMatch = eKws.length > 0 && tKws.some((k) => eKws.includes(k));
        if ((diff <= SHORT_DEDUP_WINDOW_MS || (diff <= BANK_MATCH_WINDOW_MS && kwMatch)) && diff < bestTxDiff) {
          bestTx = t;
          bestTxDiff = diff;
        }
      }
      if (bestTx) {
        e.dup = {
          level: 'strong',
          from: 'ledger',
          txId: bestTx.id,
          label: `${shortDate(bestTx.date, today)} ${bestTx.merchant || bestTx.note || '已記的帳'} ${formatMoney(bestTx.amountMinor, bestTx.currency)}`,
        };
        continue;
      }

      let bestOther: InboxEntry | null = null;
      let bestOtherDiff = Infinity;
      for (const o of single) {
        if (o.item.id === e.item.id) continue;
        const oMs = itemEventMs(o.item);
        if (oMs === undefined) continue;
        const diff = Math.abs(eMs - oMs);
        const oSrc = effectiveChannelSource(o.item);
        const oKws = extractBankPayKeywords(`${o.item.card ?? ''} ${o.item.merchant} ${o.item.text} ${accounts.get(o.drafts[0].accountId)?.name ?? ''}`);
        const kwMatch = eKws.length > 0 && oKws.some((k) => eKws.includes(k));
        if (((diff <= SHORT_DEDUP_WINDOW_MS && oSrc !== eSrc) || (diff <= SHORT_DEDUP_WINDOW_MS) || (diff <= BANK_MATCH_WINDOW_MS && kwMatch)) && diff < bestOtherDiff) {
          bestOther = o;
          bestOtherDiff = diff;
        }
      }
      if (bestOther) {
        const otherDraft = bestOther.drafts[0];
        const otherTitle = cleanDisplayNote(
          bestOther.item.merchant || otherDraft?.note || '',
          SOURCE_LABEL[effectiveChannelSource(bestOther.item)]?.label ?? '另一則',
        ).title;
        const otherCur = otherDraft?.currency ?? useSettings.getState().baseCurrency;
        const otherAmt = otherDraft ? ` ${formatMoney(toMinor(otherDraft.amount, otherCur), otherCur, { decimals: 0 })}` : '';
        e.dup = {
          level: 'strong',
          from: 'inbox',
          inboxId: bestOther.item.id,
          label: `${otherTitle}${otherAmt} 那筆（相隔 ${Math.round(bestOtherDiff / 1000)} 秒）`,
        };
      }
    }
  }
}

export async function checkInboxFxRates(entries: InboxEntry[]): Promise<void> {
  const candidates = entries.filter((e) => e.drafts.length > 0 && !e.review);
  if (!candidates.length) return;
  const { baseCurrency, travelModeProjectId } = useSettings.getState();
  const [rows, travel] = await Promise.all([db.accounts.toArray(), travelModeProjectId ? db.projects.get(travelModeProjectId) : undefined]);
  const accounts = new Map(rows.map((a) => [a.id, a]));
  for (const e of candidates) {
    for (const d of e.drafts) {
      const acc = accounts.get(d.accountId);
      if (!acc || acc.archived || acc.deletedAt || acc.type === 'loan') {
        e.review = '找不到可用的付款帳戶，請確認或更改帳戶';
        break;
      }
      if (d.kind === 'transfer') {
        const to = d.toAccountId ? accounts.get(d.toAccountId) : undefined;
        if (!to || to.archived || to.deletedAt || to.type === 'loan' || to.id === acc.id) {
          e.review = '轉帳需要兩個不同且可用的帳戶，請確認';
          break;
        }
        if (to.currency !== acc.currency || (d.currency && d.currency !== acc.currency)) {
          e.review = '跨幣別轉帳需要在記帳面板輸入匯率';
          break;
        }
      }
      const cur = d.kind === 'transfer' ? acc.currency : travelDraftDefaults(d, travel, acc.currency, baseCurrency).currency;
      if (cur !== acc.currency) {
        const rate = await getRate(cur, acc.currency).catch(() => null);
        if (!rate) {
          e.review = `缺 ${cur}→${acc.currency} 匯率，需確認`;
          break;
        }
      }
      if (acc.currency !== baseCurrency) {
        const rate = await getRate(acc.currency, baseCurrency).catch(() => null);
        if (!rate) {
          e.review = `缺 ${acc.currency}→${baseCurrency} 匯率，需確認`;
          break;
        }
      }
    }
  }
}

function analyzeNoticeTemplateAndDrift(
  item: InboxRaw,
  today: string,
  history: StoredTemplateRecord[],
): { driftWarning?: string; refundReview?: string } {
  if (!item.text || (item.source === 'applepay' && item.amount)) return {};
  const date = itemDate(item, today);
  const refYear = Number(date.slice(0, 4)) || undefined;
  const tpl = parseSourceTemplate(item.text, {
    hintSource: inferHintSource(item),
    referenceYear: refYear,
  });

  let refundReview: string | undefined;
  if (
    tpl.refundStatus === 'cancelled' ||
    /退款取消|取消退款|退刷取消|退貨取消|退款失敗|退刷失敗|退款撤銷|撤銷退款|退款撤回/.test(item.text)
  ) {
    refundReview = '退款已取消，請確認是否需要記帳';
  } else if (tpl.refundStatus === 'pending' || isNonCompletedRefund(item.text)) {
    refundReview = '退款處理中，尚未入帳，請確認後再記帳';
  } else if (isFutureScheduledIncome(item.text)) {
    refundReview = '預計入帳通知，尚未實際入帳，請確認後再記帳';
  }

  let driftWarning: string | undefined;
  if (tpl.templateId !== 'unknown') {
    const isOtpOrNonTx = !tpl.matched && (/驗證碼|動態密碼|\bOTP\b/i.test(item.text) || !TXN_WORDS.test(item.text));
    if (!isOtpOrNonTx) {
      if (!history.some((h) => h.itemId === item.id && h.templateId === tpl.templateId)) {
        history.push({ templateId: tpl.templateId, matched: tpl.matched, ts: Date.now(), itemId: item.id });
      }
      const drift = detectTemplateDrift(history.slice(-60), { templateId: tpl.templateId });
      if (drift.drifted) {
        driftWarning = drift.reason;
      }
    }
  }

  return { driftWarning, refundReview };
}

export async function attachDecisionContext(
  entries: InboxEntry[],
  ctx: Ctx,
  opts: { persist: boolean },
): Promise<void> {
  const existingMap = new Map<string, AutoDecision>();
  if (opts.persist) {
    const itemIds = [...new Set(entries.filter((e) => e.item.id > 0).map((e) => String(e.item.id)))];
    if (itemIds.length) {
      const existingRows = await db.auto_decisions.where('inboxItemId').anyOf(itemIds).toArray().catch(() => []);
      for (const row of existingRows) {
        if (row.inboxItemId && !existingMap.has(row.inboxItemId)) existingMap.set(row.inboxItemId, row);
      }
    }
  }
  const exposureIds = new Set<string>();
  let wroteNew = 0;
  for (const e of entries) {
    const d = e.drafts[0];
    const tpl = e.item.text
      ? parseSourceTemplate(e.item.text, { hintSource: inferHintSource(e.item) })
      : undefined;
    const evalInput = buildInboxEvalInput(e.item, tpl, d);
    const rawText = evalInput.rawText;
    const evalSource = evalInput.source;
    const evalCard = evalInput.effectiveCard || undefined;
    const evalRes = await evaluateDraftContext({
      rawText,
      merchant: evalInput.cleanMerchant || undefined,
      kind: d?.kind,
      amount: d?.amount,
      source: evalSource,
      card: evalCard,
      currency: d?.currency ?? e.item.currency ?? undefined,
      projectId: evalInput.projectId,
    }).catch(() => null);

    if (evalRes) {
      delete e.secondCandidate;
      delete e.shadowMatch;
      e.confidence = evalRes.confidence;
      e.decisionReasons = evalRes.reasons;
      e.merchantAlias = evalRes.merchantAlias.alias || undefined;
      if (evalRes.secondCandidate) {
        const sc = evalRes.secondCandidate.rule;
        const catName = sc.categoryId ? ctx.categories.find((c) => c.id === sc.categoryId)?.name : undefined;
        const accName = sc.accountId ? ctx.accounts.find((a) => a.id === sc.accountId)?.name : undefined;
        e.secondCandidate = {
          label: sc.noteTemplate || catName || accName || sc.name || sc.rawKeyword || sc.merchantAlias || '備選建議',
          categoryId: sc.categoryId,
          accountId: sc.accountId,
          ruleId: sc.id,
        };
      }
      if (evalRes.shadowPredictions.length > 0) {
        const sp = evalRes.shadowPredictions[0].rule;
        const catName = sp.categoryId ? ctx.categories.find((c) => c.id === sp.categoryId)?.name : undefined;
        const accName = sp.accountId ? ctx.accounts.find((a) => a.id === sp.accountId)?.name : undefined;
        e.shadowMatch = {
          ruleId: sp.id,
          categoryId: sp.categoryId,
          accountId: sp.accountId,
          renameNote: sp.noteTemplate,
          label: sp.noteTemplate || catName || accName || sp.name || sp.rawKeyword || sp.merchantAlias || '觀察期規則',
        };
        if (!evalRes.primary) {
          e.review = e.review || '觀察期規則建議，請確認後入帳';
        }
      }
    }

    if (opts.persist) {
      const candidates: AutoDecisionCandidate[] = [];
      if (evalRes?.primary) {
        candidates.push({
          ruleId: evalRes.primary.rule.id,
          categoryId: evalRes.primary.rule.categoryId,
          accountId: evalRes.primary.rule.accountId,
          score: evalRes.primary.score,
          confidence: evalRes.confidence,
          source: 'primary',
          reason: evalRes.primary.reasons.join(', '),
        });
      }
      if (evalRes?.secondCandidate) {
        candidates.push({
          ruleId: evalRes.secondCandidate.rule.id,
          categoryId: evalRes.secondCandidate.rule.categoryId,
          accountId: evalRes.secondCandidate.rule.accountId,
          score: evalRes.secondCandidate.score,
          source: 'second_candidate',
          reason: evalRes.secondCandidate.reasons.join(', '),
        });
      }
      for (const sp of evalRes?.shadowPredictions ?? []) {
        candidates.push({
          ruleId: sp.rule.id,
          categoryId: sp.rule.categoryId,
          accountId: sp.rule.accountId,
          score: sp.score,
          source: 'shadow',
          reason: sp.reasons.join(', '),
        });
      }

      const existingDec = e.item.id > 0 ? existingMap.get(String(e.item.id)) : undefined;
      if (existingDec?.txId || existingDec?.completedAt) {
        e.decisionId = existingDec.id;
        continue;
      }

      const appliedRuleIds = e.drafts.map((draft) => draft.appliedRuleIds ?? {});
      const matchedAccountRuleId = appliedRuleIds[0]?.account;
      const matchedCategoryRuleId = appliedRuleIds[0]?.category;
      const nextDisposition = evaluateInboxAutoBook(e, useSettings.getState().inbox);
      const nextConfidenceLevel = evalRes?.confidence ?? 'low';
      const nextChosen = d ? {
        type: d.kind === 'transfer' ? undefined : d.kind,
        categoryId: d.categoryId,
        accountId: d.accountId,
        amountMinor: d.amount ? toMinor(d.amount, d.currency ?? 'TWD') : undefined,
        currency: d.currency ?? undefined,
        date: d.date,
        merchant: e.item.merchant || d.note,
      } : undefined;
      if (existingDec) {
        const unchanged =
          existingDec.outcome === 'review'
          && existingDec.matchedRuleId === matchedCategoryRuleId
          && existingDec.matchedAccountRuleId === matchedAccountRuleId
          && existingDec.confidenceLevel === nextConfidenceLevel
          && existingDec.duplicateOfTxId === e.dup?.txId
          && Boolean(existingDec.duplicateSuggested) === (e.dup?.level === 'strong')
          && JSON.stringify(existingDec.inboxDisposition ?? null) === JSON.stringify(nextDisposition)
          && JSON.stringify(existingDec.appliedRuleIds ?? []) === JSON.stringify(appliedRuleIds)
          && JSON.stringify(existingDec.chosen ?? null) === JSON.stringify(nextChosen ?? null);
        if (unchanged) {
          e.decisionId = existingDec.id;
          for (const draft of e.drafts) {
            draft.decisionId = existingDec.id;
          }
          continue;
        }
      }
      const dec = await recordDecision({
        id: existingDec?.id,
        source: evalSource,
        sourceEventId: e.item.source_event_id ?? undefined,
        inboxItemId: String(e.item.id),
        outcome: 'review',
        duplicateSuggested: e.dup?.level === 'strong',
        parserVersion: tpl && tpl.templateId !== 'unknown' ? `${tpl.templateId}@${tpl.templateVersion}` : TEMPLATE_VERSION,
        rawText,
        matchedRuleId: matchedCategoryRuleId,
        matchedAccountRuleId,
        appliedRuleIds,
        inboxDisposition: nextDisposition,
        confidence: evalRes?.primary ? Math.min(1, evalRes.primary.score / 100) : 0.3,
        confidenceLevel: nextConfidenceLevel,
        candidates: candidates.length ? candidates : undefined,
        chosen: nextChosen,
        duplicateOfTxId: e.dup?.txId,
        skipPrune: true,
      }).catch(() => null);

      if (dec) {
        e.decisionId = dec.id;
        for (const draft of e.drafts) {
          draft.decisionId = dec.id;
        }
        if (!existingDec) {
          wroteNew += 1;
          for (const ruleId of appliedRuleIds.flatMap((fields) => Object.values(fields))) {
            if (ruleId) exposureIds.add(ruleId);
          }
        }
      }
    }
  }
  if (opts.persist && exposureIds.size) {
    await Promise.all([...exposureIds].map((ruleId) => recordRuleExposure(ruleId, { shown: true }).catch(() => undefined)));
  }
  if (opts.persist && wroteNew > 0) {
    void pruneDecisions().catch(() => undefined);
  }
}

export async function prepareInboxEntries(
  items: InboxRaw[],
  ctx: Ctx,
  fallback: string,
  recordHistory: boolean,
  opts?: { deferAi?: boolean },
): Promise<InboxEntry[]> {
  const config = useSettings.getState().inbox;
  const { whitelist = [], blacklist = [] } = config;
  const stored = await db.meta.get(TEMPLATE_HISTORY_KEY).catch(() => undefined);
  const history: StoredTemplateRecord[] = Array.isArray(stored?.value) ? [...stored.value] : [];
  const historySize = history.length;
  const metaList = items.map((item) => {
    if (!item.merge_with_id && isBlockedInboxNotice(item, config)) {
      return { item, blocked: true as const, driftWarning: undefined, refundReview: undefined };
    }
    const { driftWarning, refundReview } = analyzeNoticeTemplateAndDrift(item, ctx.today, history);
    return { item, blocked: false as const, driftWarning, refundReview };
  });
  const entries = await Promise.all(
    metaList.map(async (m): Promise<InboxEntry> => {
      if (m.blocked) {
        return { item: m.item, drafts: [], noticeVerdict: { trust: 'drop', reason: '通知符合黑名單' } };
      }
      const drafts = await draftsFromItem(m.item, ctx, fallback, { deferAi: opts?.deferAi }).catch(() => []);
      const noticeVerdict = judgeNotice(m.item, drafts.length > 0 || Boolean(m.refundReview), whitelist, blacklist);
      const review = (noticeVerdict.trust === 'review' ? noticeVerdict.reason : undefined) || m.refundReview || m.driftWarning;
      return { item: m.item, drafts, noticeVerdict, review, driftWarning: m.driftWarning, ambiguous: isNoticeAmbiguous(m.item) };
    }),
  );
  if (recordHistory && history.length !== historySize) {
    await db.meta.put({ key: TEMPLATE_HISTORY_KEY, value: history.slice(-60) }).catch(() => undefined);
  }
  const eligible = entries.filter((e) => e.noticeVerdict?.trust !== 'drop' || e.item.merge_with_id);
  await checkInboxReviewContext(eligible, ctx.today);
  return entries;
}

async function checkInboxReviewContext(entries: InboxEntry[], today: string): Promise<void> {
  await checkInboxFxRates(entries).catch(() => undefined);
  await matchInboxDebts(entries).catch(() => undefined);
  await matchInboxRefunds(entries).catch(() => undefined);
  await markDuplicates(entries, today).catch(() => undefined);
}
