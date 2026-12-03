/* global Response, fetch, setTimeout */
import PostalMime from 'postal-mime';

const RECIPIENT_RE = /^in-[a-f0-9]{20}@/i;
const MAX_TEXT_CHARS = 8000;

function stripHtml(html) {
  if (!html) return '';
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, dec) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/\s+/g, ' ')
    .trim();
}

function formatFrom(parsedFrom, fallback) {
  if (parsedFrom && parsedFrom.address) {
    return parsedFrom.name
      ? `${parsedFrom.name} <${parsedFrom.address}>`
      : parsedFrom.address;
  }
  return fallback || '';
}

export default {
  async email(message, env) {
    const to = (message.to || '').trim().toLowerCase();
    if (!RECIPIENT_RE.test(to)) {
      message.setReject('Unknown recipient');
      return;
    }

    const webhookUrl = (env.ASTER_WEBHOOK_URL || '').trim();
    if (!webhookUrl) {
      throw new Error('ASTER_WEBHOOK_URL is not configured');
    }
    const webhookSecret = (env.ASTER_WEBHOOK_SECRET || '').trim();
    if (!webhookSecret) {
      throw new Error('ASTER_WEBHOOK_SECRET is not configured');
    }

    const rawBuffer = await new Response(message.raw).arrayBuffer();
    const parsed = await PostalMime.parse(rawBuffer);

    const plain = (parsed.text || '').trim();
    const bodyText = (plain || stripHtml(parsed.html || '')).slice(0, MAX_TEXT_CHARS);
    const subject = (parsed.subject || message.headers.get('subject') || '').trim().slice(0, 300);
    const fromAddr = formatFrom(parsed.from, message.from).slice(0, 320);
    const messageId = (parsed.messageId || message.headers.get('message-id') || '').trim() || null;

    const payload = JSON.stringify({
      to,
      from_addr: fromAddr,
      subject,
      text: bodyText,
      message_id: messageId,
      date: (parsed.date || message.headers.get('date') || '').toString().slice(0, 64) || undefined,
    });

    const delays = [0, 1000, 2500, 5000, 10000];
    let lastErr = '';
    for (let attempt = 0; attempt < delays.length; attempt++) {
      if (delays[attempt] > 0) await new Promise((r) => setTimeout(r, delays[attempt]));
      try {
        const res = await fetch(webhookUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Aster-Webhook-Secret': webhookSecret,
          },
          body: payload,
        });
        if (res.status === 404) {
          message.setReject('Recipient address is not active');
          return;
        }
        if (res.ok) return;
        const detail = await res.text().catch(() => '');
        lastErr = `Aster webhook failed (${res.status}): ${detail.slice(0, 200)}`;
        if (res.status < 500 && res.status !== 429) {
          const nonRetryable = new Error(lastErr);
          nonRetryable.nonRetryable = true;
          throw nonRetryable;
        }
      } catch (err) {
        if (err && err.nonRetryable) throw err;
        lastErr = String(err && err.message ? err.message : err);
        if (attempt === delays.length - 1) throw new Error(lastErr);
      }
    }
    throw new Error(lastErr || 'Aster webhook failed');
  },
};
