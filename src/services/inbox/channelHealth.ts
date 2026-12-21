/**
 * 自動記帳通道健康檢查（Apple Pay／銀行通知／Email 轉寄／電子發票）。
 * 由 inbox.ts 抽出，避免單一檔案過大；不改變任何原有行為。
 */
import { db } from '@/db/schema';
import { detectTemplateDrift, type TemplateParseRecord } from '@/domain/sourceTemplates';
import {
  SOURCE_LABEL,
  type ChannelHealthAlert,
  type ChannelHealthSummaryItem,
  type EmailForwardBinding,
  type InboxEntry,
  type InboxRaw,
} from './types';

export const TEMPLATE_HISTORY_KEY = 'inbox.templateHistory';
export type StoredTemplateRecord = TemplateParseRecord & { itemId?: number };

interface ChannelHealthRecord {
  lastSeenAt: number;
  unparsed: number;
  lastCheckedAt: number;
}

const CHANNEL_SILENT_MS = 14 * 86_400_000;
const MONITORED_SOURCES = new Set(['notify', 'email', 'applepay']);

export async function getChannelHealthSummary(
  opts: {
    hasShortcutTokens?: boolean;
    emailBinding?: EmailForwardBinding | null;
    hasEinvoice?: boolean;
  } = {},
  nowMs = Date.now(),
): Promise<ChannelHealthSummaryItem[]> {
  const [healthRow, tplRow] = await Promise.all([
    db.meta.get('inbox.channelHealth').catch(() => undefined),
    db.meta.get(TEMPLATE_HISTORY_KEY).catch(() => undefined),
  ]);
  const map = (healthRow?.value as Record<string, ChannelHealthRecord> | undefined) ?? {};
  const history: StoredTemplateRecord[] = Array.isArray(tplRow?.value) ? tplRow.value : [];
  const driftedTemplates: string[] = [];
  for (const tid of new Set(history.map((h) => h.templateId))) {
    if (tid === 'unknown') continue;
    if (detectTemplateDrift(history, { templateId: tid }).drifted) {
      driftedTemplates.push(tid);
    }
  }

  const emailLast = opts.emailBinding?.last_received_at
    ? Date.parse(opts.emailBinding.last_received_at)
    : null;

  const specs: Array<{
    source: ChannelHealthSummaryItem['source'];
    label: string;
    configured: boolean;
    lastSeenAt: number | null;
    unparsedCount: number;
    drifted: string[];
  }> = [
    {
      source: 'applepay',
      label: 'Apple Pay 感應',
      configured: Boolean(opts.hasShortcutTokens || map.applepay?.lastSeenAt),
      lastSeenAt: map.applepay?.lastSeenAt || null,
      unparsedCount: map.applepay?.unparsed ?? 0,
      drifted: [],
    },
    {
      source: 'notify',
      label: '銀行／支付通知',
      configured: Boolean(opts.hasShortcutTokens || map.notify?.lastSeenAt),
      lastSeenAt: map.notify?.lastSeenAt || null,
      unparsedCount: map.notify?.unparsed ?? 0,
      drifted: driftedTemplates,
    },
    {
      source: 'email',
      label: 'Email 自動轉寄',
      configured: Boolean(opts.emailBinding?.status === 'verified' || map.email?.lastSeenAt),
      lastSeenAt: Math.max(map.email?.lastSeenAt ?? 0, emailLast && !Number.isNaN(emailLast) ? emailLast : 0) || null,
      unparsedCount: map.email?.unparsed ?? 0,
      drifted: [],
    },
    {
      source: 'einvoice',
      label: '電子發票載具',
      configured: Boolean(opts.hasEinvoice),
      lastSeenAt: map.einvoice?.lastSeenAt || null,
      unparsedCount: map.einvoice?.unparsed ?? 0,
      drifted: [],
    },
  ];

  return specs.map((sp) => {
    const daysSilent = sp.lastSeenAt ? Math.max(0, Math.floor((nowMs - sp.lastSeenAt) / 86_400_000)) : null;
    const isSilent = daysSilent !== null && daysSilent >= 14;
    const hasParseIssue = sp.unparsedCount >= 2 || sp.drifted.length > 0;
    const status: ChannelHealthSummaryItem['status'] = !sp.configured
      ? 'idle'
      : isSilent || hasParseIssue
        ? 'warn'
        : 'healthy';

    const parts: string[] = [];
    if (!sp.configured) {
      parts.push('尚未設定');
    } else if (daysSilent === null) {
      parts.push('已設定 · 尚無進帳紀錄');
    } else if (daysSilent === 0) {
      parts.push('最後收到：今天');
    } else if (isSilent) {
      parts.push(`已 ${daysSilent} 天未收到通知（可能中斷）`);
    } else {
      parts.push(`最後收到：${daysSilent} 天前`);
    }
    if (sp.unparsedCount > 0) parts.push(`近期 ${sp.unparsedCount} 則無法解析`);
    if (sp.drifted.length > 0) parts.push(`格式異動：${sp.drifted.join('、')}`);

    return {
      source: sp.source,
      label: sp.label,
      configured: sp.configured,
      status,
      lastSeenAt: sp.lastSeenAt,
      daysSilent,
      unparsedCount: sp.unparsedCount,
      driftedTemplates: sp.drifted,
      detail: parts.join(' · '),
    };
  });
}

/** Wallet 捷徑也可能以 notify 送出，依欄位辨識實際通道。 */
export function effectiveChannelSource(item: Pick<InboxRaw, 'source' | 'amount' | 'merchant' | 'text'>): InboxRaw['source'] {
  if (item.source === 'applepay') return 'applepay';
  if (item.source === 'notify' && item.amount.trim().length > 0 && item.merchant.trim().length > 0 && !item.text.trim()) {
    return 'applepay';
  }
  return item.source;
}

export async function updateChannelHealth(
  entries: InboxEntry[],
  resolveEventMs: (it: Pick<InboxRaw, 'event_at' | 'occurred' | 'created_at'>) => number | undefined,
  nowMs = Date.now(),
): Promise<void> {
  if (!entries.length) return;
  const row = await db.meta.get('inbox.channelHealth').catch(() => undefined);
  const map: Record<string, ChannelHealthRecord> = { ...((row?.value as Record<string, ChannelHealthRecord>) ?? {}) };
  const batchUnparsed: Record<string, number> = {};
  for (const e of entries) {
    const src = effectiveChannelSource(e.item);
    if (!MONITORED_SOURCES.has(src)) continue;
    const evMs = resolveEventMs(e.item) ?? nowMs;
    const prev = map[src] ?? { lastSeenAt: 0, unparsed: 0, lastCheckedAt: nowMs };
    map[src] = {
      lastSeenAt: Math.max(prev.lastSeenAt, evMs),
      unparsed: prev.unparsed,
      lastCheckedAt: nowMs,
    };
    if (!e.drafts.length || e.driftWarning) {
      batchUnparsed[src] = (batchUnparsed[src] ?? 0) + 1;
    }
  }
  for (const [src, rec] of Object.entries(map)) {
    if (batchUnparsed[src] !== undefined) rec.unparsed = batchUnparsed[src];
    else if (entries.some((e) => effectiveChannelSource(e.item) === src && e.drafts.length > 0 && !e.driftWarning)) rec.unparsed = 0;
  }
  await db.meta.put({ key: 'inbox.channelHealth', value: map }).catch(() => undefined);
}

export async function getChannelHealthAlerts(nowMs = Date.now()): Promise<ChannelHealthAlert[]> {
  const row = await db.meta.get('inbox.channelHealth').catch(() => undefined);
  const map = (row?.value as Record<string, ChannelHealthRecord> | undefined) ?? {};
  const alerts: ChannelHealthAlert[] = [];
  for (const [src, rec] of Object.entries(map)) {
    if (!MONITORED_SOURCES.has(src)) continue;
    const label = SOURCE_LABEL[src as InboxRaw['source']]?.label ?? src;
    if (rec.lastSeenAt > 0 && nowMs - rec.lastSeenAt >= CHANNEL_SILENT_MS) {
      const days = Math.floor((nowMs - rec.lastSeenAt) / 86_400_000);
      alerts.push({
        source: src,
        label,
        kind: 'silent',
        message: `${label} 已 ${days} 天沒有新通知進來，自動化或轉寄設定可能已中斷`,
      });
    }
    if (rec.unparsed >= 2) {
      alerts.push({
        source: src,
        label,
        kind: 'parse_fail',
        message: `${label} 近期有 ${rec.unparsed} 則通知無法解析或格式異動`,
      });
    }
  }
  return alerts;
}
