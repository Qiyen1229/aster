/**
 * 收件匣 AI 批次補分類／標題精簡／雙腦意見與模糊通知救援。
 */
import { INBOX_ENTRIES_CACHE } from "../inboxCount";
import type { DraftEntry } from "@/domain/nlp";
import { needsAiTitleSimplify } from "@/domain/titleSimplify";
import { db } from "@/db/schema";
import { useSettings } from "@/stores/settings";
import { fallbackAccount, parseContext, resolveDraft, type ResolvedDraft } from "../quickentry";
import type { InboxEntry } from "./types";
import { getEntriesCacheEpoch } from "./storage";
import { cardAccount, extractNumbersFromText, extractPreferredNoticeAmountInternal, isNoticeAmbiguous, itemEventMs, withDraftAccount, type InboxParseContext as Ctx } from "./parsers";

export interface InboxAiPatch {
  itemId: number;
  draftIdx: number;
  categoryId?: string;
  categorySource?: ResolvedDraft['categorySource'];
  note?: string;
  aiPending?: ResolvedDraft['aiPending'];
  clearAiCategoryPending?: boolean;
  clearAiTitlePending?: boolean;
  review?: string;
  unifiedOpinion?: InboxEntry['unifiedOpinion'];
}

/** 批次執行收件匣 AI 分類與標題精簡（不阻塞首次渲染；也可供自動入帳前重用同批 in-flight 請求） */
export async function enrichInboxEntriesWithAi(
  entries: InboxEntry[],
  ctx: Ctx,
  opts?: { emit?: boolean; database?: typeof db; cacheEpoch?: number },
): Promise<boolean> {
  if (!entries.length || !useSettings.getState().inbox.aiAutoParse) return false;
  const aiMod = await import('../ai').catch(() => null);
  if (!aiMod?.aiEnabledLocally?.()) return false;
  const catTargets: Array<{ entry: InboxEntry; draftIdx: number; note: string; kind: 'expense' | 'income'; hour: number; mealBand: string }> = [];
  const titleTargets: Array<{ entry: InboxEntry; draftIdx: number; note: string; category?: string; kind: 'expense' | 'income'; hour: number }> = [];
  const opinionTargets: Array<{ entry: InboxEntry; index: number }> = [];
  const catNameById = new Map(ctx.categories.map((c) => [c.id, c.name]));

  for (const entry of entries) {
    if ((entry.review || entry.ambiguous || !entry.drafts.length) && opinionTargets.length < 20) {
      opinionTargets.push({ entry, index: opinionTargets.length });
    }
    const evMs = itemEventMs(entry.item);
    const hour = evMs !== undefined ? new Date(evMs).getHours() : new Date().getHours();
    const mealBand = hour >= 5 && hour < 11 ? 'b' : hour >= 11 && hour < 16 ? 'l' : 'd';
    for (let i = 0; i < entry.drafts.length; i++) {
      const d = entry.drafts[i];
      if (d.kind === 'transfer') continue;
      const kind = d.kind === 'income' ? 'income' : 'expense';
      if (
        d.categorySource === 'default'
        && (d.categoryId === 'exp-other_exp' || d.categoryId === 'inc-other_inc')
        && d.note.trim().length >= 2
      ) {
        catTargets.push({ entry, draftIdx: i, note: d.note, kind, hour, mealBand });
      }
      if (!d.appliedRuleIds?.note && needsAiTitleSimplify(d.note)) {
        titleTargets.push({ entry, draftIdx: i, note: d.note, category: d.categoryId ? catNameById.get(d.categoryId) : undefined, kind, hour });
      }
    }
  }
  if (!catTargets.length && !titleTargets.length && !opinionTargets.length) return false;

  const patchMap = new Map<string, InboxAiPatch>();
  const getPatch = (entry: InboxEntry, draftIdx: number): InboxAiPatch => {
    const k = `${entry.item.id}:${draftIdx}`;
    let p = patchMap.get(k);
    if (!p) {
      p = { itemId: entry.item.id, draftIdx };
      patchMap.set(k, p);
    }
    return p;
  };
  let changed = false;
  const tasks: Promise<void>[] = [];

  if (catTargets.length && (aiMod.aiCategorizeNotesWithStatus || aiMod.aiCategorizeNotes)) {
    const groups = new Map<string, typeof catTargets>();
    for (const t of catTargets) {
      const gk = `${t.kind}:${t.mealBand}`;
      const list = groups.get(gk);
      if (list) list.push(t);
      else groups.set(gk, [t]);
    }
    for (const group of groups.values()) {
      const kind = group[0].kind;
      const candidates = ctx.categories.filter((c) => c.kind === kind && c.name !== '其他');
      if (!candidates.length) continue;
      tasks.push((async () => {
        const res = aiMod.aiCategorizeNotesWithStatus
          ? await aiMod.aiCategorizeNotesWithStatus(group.map((t) => t.note), candidates.map((c) => c.name), kind, group[0].hour)
          : { map: await aiMod.aiCategorizeNotes(group.map((t) => t.note), candidates.map((c) => c.name), kind, group[0].hour), degraded: false };
        for (const [k, catName] of res.map) {
          const target = group[k];
          const hit = candidates.find((c) => c.name === catName);
          if (!target || !hit) continue;
          const d = target.entry.drafts[target.draftIdx];
          const nextPending = d.aiPending ? { ...d.aiPending, needCategory: false } : undefined;
          const cleanedPending = nextPending && (nextPending.needCategory || nextPending.needTitle) ? nextPending : undefined;
          target.entry.drafts[target.draftIdx] = { ...d, categoryId: hit.id, categorySource: 'memory', aiPending: cleanedPending };
          const patch = getPatch(target.entry, target.draftIdx);
          patch.categoryId = hit.id;
          patch.categorySource = 'memory';
          patch.clearAiCategoryPending = true;
          changed = true;
        }
        if (res.degraded) {
          for (let k = 0; k < group.length; k++) {
            if (res.map.has(k)) continue;
            const target = group[k];
            const d = target.entry.drafts[target.draftIdx];
            const nextPending = { ...d.aiPending, needCategory: true, eventHour: target.hour };
            target.entry.drafts[target.draftIdx] = { ...d, aiPending: nextPending };
            getPatch(target.entry, target.draftIdx).aiPending = nextPending;
          }
        }
      })().catch(() => undefined));
    }
  }

  if (titleTargets.length && (aiMod.aiSimplifyTitlesWithStatus || aiMod.aiSimplifyTitles)) {
    tasks.push((async () => {
      const res = aiMod.aiSimplifyTitlesWithStatus
        ? await aiMod.aiSimplifyTitlesWithStatus(titleTargets.map(({ note, category, kind }) => ({ note, category, kind })))
        : { map: await aiMod.aiSimplifyTitles(titleTargets.map(({ note, category, kind }) => ({ note, category, kind }))), degraded: false };
      for (const [k, nextTitle] of res.map) {
        const target = titleTargets[k];
        if (!target || !nextTitle) continue;
        const d = target.entry.drafts[target.draftIdx];
        if (d.note === nextTitle) continue;
        const nextPending = d.aiPending ? { ...d.aiPending, needTitle: false } : undefined;
        const cleanedPending = nextPending && (nextPending.needCategory || nextPending.needTitle) ? nextPending : undefined;
        target.entry.drafts[target.draftIdx] = { ...d, note: nextTitle, aiPending: cleanedPending };
        const patch = getPatch(target.entry, target.draftIdx);
        patch.note = nextTitle;
        patch.clearAiTitlePending = true;
        changed = true;
      }
      if (res.degraded) {
        for (let k = 0; k < titleTargets.length; k++) {
          if (res.map.has(k)) continue;
          const target = titleTargets[k];
          const d = target.entry.drafts[target.draftIdx];
          const nextPending = { ...d.aiPending, needTitle: true, eventHour: target.hour };
          target.entry.drafts[target.draftIdx] = { ...d, aiPending: nextPending };
          getPatch(target.entry, target.draftIdx).aiPending = nextPending;
        }
      }
    })().catch(() => undefined));
  }

  if (opinionTargets.length && opts?.emit && 'aiInboxOpinions' in aiMod && typeof aiMod.aiInboxOpinions === 'function') {
    tasks.push((async () => {
      const opinionMap = await aiMod.aiInboxOpinions(
        opinionTargets.map(({ entry, index }) => ({
          index,
          text: entry.item.text || '',
          merchant: entry.item.merchant || '',
          rule_reason: entry.review || (entry.ambiguous ? '金額或折抵不明確' : '無法辨識金額'),
          rule_amount: entry.drafts[0]?.amount,
          rule_kind: entry.drafts[0]?.kind,
        })),
      );
      for (const { entry, index } of opinionTargets) {
        const op = opinionMap.get(index);
        if (!op || !op.reason) continue;
        // 安全底線：AI 只融合單一第一意見的文字說明，絕不解除硬性 review/ambiguous/dup 鎖
        const unified = { verdict: op.verdict, reason: op.reason, confidence: op.confidence };
        entry.unifiedOpinion = unified;
        const patch = getPatch(entry, 0);
        patch.unifiedOpinion = unified;
        if (op.verdict !== 'book') {
          entry.review = op.reason;
          patch.review = op.reason;
        }
      }
    })().catch(() => undefined));
  }

  await Promise.all(tasks);
  const patches = [...patchMap.values()];
  if (opts?.emit && patches.length) {
    const targetDb = opts.database ?? db;
    if (targetDb === db && (opts.cacheEpoch === undefined || opts.cacheEpoch === getEntriesCacheEpoch())) {
      const byItem = new Map<number, InboxAiPatch[]>();
      for (const p of patches) {
        const list = byItem.get(p.itemId);
        if (list) list.push(p);
        else byItem.set(p.itemId, [p]);
      }
      void targetDb.meta.where('key').equals(INBOX_ENTRIES_CACHE).modify((row) => {
        if (!Array.isArray(row.value)) return;
        row.value = (row.value as InboxEntry[]).map((entry) => {
          const itemPatches = byItem.get(entry.item.id);
          if (!itemPatches) return entry;
          const drafts = [...entry.drafts];
          let review = entry.review;
          let unifiedOpinion = entry.unifiedOpinion;
          for (const p of itemPatches) {
            if (p.unifiedOpinion) unifiedOpinion = p.unifiedOpinion;
            if (p.review) review = p.review;
            const cur = drafts[p.draftIdx];
            if (!cur) continue;
            let nextPending = p.aiPending ? { ...cur.aiPending, ...p.aiPending } : (cur.aiPending ? { ...cur.aiPending } : undefined);
            if (nextPending && p.clearAiCategoryPending) nextPending.needCategory = false;
            if (nextPending && p.clearAiTitlePending) nextPending.needTitle = false;
            if (nextPending && !nextPending.needCategory && !nextPending.needTitle) nextPending = undefined;
            drafts[p.draftIdx] = {
              ...cur,
              ...(p.categoryId ? { categoryId: p.categoryId, categorySource: p.categorySource ?? 'memory' } : {}),
              ...(p.note ? { note: p.note } : {}),
              aiPending: nextPending,
            };
          }
          return { ...entry, drafts, review, unifiedOpinion };
        });
      }).catch(() => undefined);
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent<InboxAiPatch[]>('aster:inbox-ai-updated', { detail: patches }));
    }
  }
  return changed;
}

/**
 * 特殊情況 AI 救援：當規則、商家記憶與關鍵字都無法判斷（例如沒見過的商店名、或完全看不懂金額）且使用者有開啟 AI 時，
 * 才交給 AI 協助解析／補分類，單次最多處理 5 筆避免過度消耗額度；失敗靜默退回原本規則結果。
 */
export async function enrichAmbiguousInboxWithAi(entries: InboxEntry[]): Promise<void> {
  const ai = useSettings.getState().inbox.aiAutoParse ? await import('../ai').catch(() => null) : null;
  if (!ai?.aiEnabledLocally()) {
    for (const e of entries) {
      if (e.ambiguous || isNoticeAmbiguous(e.item)) {
        e.ambiguous = true;
        e.review = e.review || '金額或折抵不明確，請確認後再記帳';
      }
    }
    return;
  }
  const targets = entries.filter((e) =>
    !e.drafts.length
    || e.ambiguous
    || isNoticeAmbiguous(e.item)
    || e.drafts.some((d) => d.kind !== 'transfer' && d.categorySource === 'default' && (d.categoryId === 'exp-other_exp' || d.categoryId === 'inc-other_inc')),
  ).slice(0, 5);
  if (!targets.length) return;
  const [ctx, fallback] = await Promise.all([parseContext(), fallbackAccount()]);
  const { cardMap, defaultAccountId } = useSettings.getState().inbox;
  const base = defaultAccountId && ctx.accounts.some((a) => a.id === defaultAccountId) ? defaultAccountId : fallback;
  for (const e of targets) {
    const isAmb = Boolean(e.ambiguous || isNoticeAmbiguous(e.item));
    const raw = (e.item.merchant ? `${e.item.merchant} ${e.item.text}` : e.item.text).trim();
    if (!raw) {
      if (isAmb) {
        e.ambiguous = true;
        e.review = e.review || '金額或折抵不明確，請確認後再記帳';
      }
      continue;
    }
    if ('isAiCircuitOpen' in ai && ai.isAiCircuitOpen?.()) {
      if (isAmb) {
        e.ambiguous = true;
        e.review = e.review || '金額或折抵不明確，請確認後再記帳';
      }
      continue;
    }
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeoutMs = 'AI_BG_TIMEOUT_MS' in ai && typeof ai.AI_BG_TIMEOUT_MS === 'number' ? ai.AI_BG_TIMEOUT_MS : 6000;
      const { drafts } = await Promise.race([
        ai.aiParseText(raw),
        new Promise<never>((_, reject) => {
          timeoutId = setTimeout(() => reject(new Error('AI 解析逾時')), timeoutMs);
        }),
      ]);
      const validDrafts = drafts.filter((d) => Number.isFinite(d.amount) && d.amount > 0);
      if (!validDrafts.length) {
        if (isAmb) {
          e.ambiguous = true;
          e.review = e.review || '金額或折抵不明確，請確認後再記帳';
        }
        continue;
      }
      const rawNumbers = extractNumbersFromText(raw);
      const itemCurrency = e.item.currency ? e.item.currency.trim().toUpperCase() : undefined;
      const prefAmt = extractPreferredNoticeAmountInternal(e.item.text, itemCurrency);
      const cardMapped = e.item.card && cardMap[e.item.card] && ctx.accounts.some((a) => a.id === cardMap[e.item.card])
        ? cardMap[e.item.card]
        : undefined;
      const byCard = cardAccount(e.item.card, ctx, cardMap);
      if (!e.drafts.length) {
        const allInRaw = validDrafts.every((d) => rawNumbers.some((n) => Math.abs(n - d.amount) < 1e-6));
        e.drafts = await Promise.all(validDrafts.map((d) => {
          const preferredAcc = cardMapped ?? d.accountId ?? byCard;
          return resolveDraft({ ...d, accountId: preferredAcc }, base, raw, e.item.merchant || d.note);
        }));
        if (allInRaw) {
          e.ambiguous = false;
          e.review = e.review || 'AI 已協助解析金額，請確認後再記帳';
        } else {
          e.ambiguous = true;
          e.review = e.review || 'AI 解析金額未出現在原文中，請確認後再記帳';
        }
      } else if (isAmb) {
        const nextDrafts: ResolvedDraft[] = [];
        let amountChanged = false;
        let amountUnverified = false;
        for (let i = 0; i < e.drafts.length; i++) {
          const cur = e.drafts[i];
          const aiHit = validDrafts[i] ?? validDrafts[0];
          const sameAsCur = Math.abs(aiHit.amount - cur.amount) < 1e-6;
          const inRawNumbers = rawNumbers.some((n) => Math.abs(n - aiHit.amount) < 1e-6);
          const curIsExplicitNet = Boolean(prefAmt.explicitNet && prefAmt.amount && Math.abs(cur.amount - prefAmt.amount) < 1e-6);
          let nextAmount = aiHit.amount;
          if (!sameAsCur) {
            if (curIsExplicitNet) {
              nextAmount = cur.amount;
            } else {
              amountChanged = true;
              if (!inRawNumbers) amountUnverified = true;
            }
          }
          // AI 可補金額與分類，付款帳戶仍須有通知或使用者設定的依據。
          const nextAccId = cardMapped ?? (cur.accountSource === 'default' ? byCard : cur.accountId);
          const nextCatId = cur.categorySource === 'rule'
            ? cur.categoryId
            : (aiHit.categoryId ?? (cur.categorySource !== 'default' ? cur.categoryId : undefined));
          const merged: DraftEntry = {
            ...cur,
            amount: nextAmount,
            currency: aiHit.currency ?? cur.currency ?? itemCurrency,
            kind: aiHit.kind,
            date: aiHit.dateGiven ? aiHit.date : cur.date,
            dateGiven: cur.dateGiven || aiHit.dateGiven,
            note: (e.item.merchant || aiHit.note || cur.note).trim(),
            categoryId: nextCatId,
            accountId: nextAccId,
            ...(aiHit.kind === 'transfer' && aiHit.toAccountId ? { toAccountId: aiHit.toAccountId } : {}),
          };
          const resolved = await resolveDraft(merged, base, raw, e.item.merchant || merged.note);
          if (cur.appliedRuleIds?.category && resolved.categoryId === cur.categoryId && !resolved.appliedRuleIds?.category) {
            resolved.appliedRuleIds = { ...resolved.appliedRuleIds, category: cur.appliedRuleIds.category };
            resolved.categorySource = 'rule';
          }
          nextDrafts.push(cardMapped
            ? withDraftAccount(resolved, cardMapped, 'text')
            : cur.accountSource === 'rule'
              ? withDraftAccount(resolved, cur.accountId, 'rule', cur.appliedRuleIds?.account)
              : resolved);
        }
        e.drafts = nextDrafts;
        if (amountChanged) {
          e.ambiguous = amountUnverified;
          e.review = e.review || (amountUnverified
            ? 'AI 調整金額未出現在原文中，請確認後再記帳'
            : 'AI 已調整金額，請確認後再記帳');
        } else {
          e.ambiguous = false;
        }
      } else {
        for (let i = 0; i < e.drafts.length; i++) {
          const cur = e.drafts[i];
          const aiHit = validDrafts[i] ?? validDrafts[0];
          if (cur.categorySource === 'default' && aiHit?.categoryId && aiHit.categoryId !== 'exp-other_exp' && aiHit.categoryId !== 'inc-other_inc') {
            e.drafts[i] = { ...cur, categoryId: aiHit.categoryId, categorySource: 'text' };
          }
        }
      }
    } catch {
      if (isAmb) {
        e.ambiguous = true;
        e.review = e.review || '金額或折抵不明確，請確認後再記帳';
      }
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
  }
  for (const e of entries) {
    if (e.ambiguous && !e.review) e.review = '金額或折抵不明確，請確認後再記帳';
  }
}
