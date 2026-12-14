// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/stores/auth', () => ({
  AUTH_ENABLED: true,
  useAuth: { getState: () => ({ user: { id: 1, username: 'alice' } }) },
}));

describe('收件匣封鎖規則同步至後端 (syncInboxBlockRulesToServer)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('應呼叫 PUT /api/inbox/block-rules（無重複 /api）且 body 為單層 JSON 物件', async () => {
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      calls.push({ url, method: init?.method, body: typeof init?.body === 'string' ? init.body : undefined });
      if (url.endsWith('/health')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ blacklist: ['廣告'], block_rules: [{ field: 'sender', value: '街口支付' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }));

    const { syncInboxBlockRulesToServer } = await import('@/services/inbox');
    const cfg = {
      blacklist: ['廣告'],
      blockRules: [{ field: 'sender' as const, value: '街口支付' }],
    };

    await syncInboxBlockRulesToServer(cfg, true);

    const putCalls = calls.filter((c) => c.method === 'PUT');
    expect(putCalls).toHaveLength(1);
    expect(putCalls[0].url).toBe('/api/inbox/block-rules');
    expect(putCalls[0].url).not.toContain('/api/api/');
    const parsed = JSON.parse(putCalls[0].body ?? '');
    expect(typeof parsed).toBe('object');
    expect(parsed).toEqual({
      blacklist: ['廣告'],
      block_rules: [{ field: 'sender', value: '街口支付' }],
    });

    // 相同指紋且 force=false 時不重複送出；force=true 會再送一次
    await syncInboxBlockRulesToServer(cfg, false);
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(1);
    await syncInboxBlockRulesToServer(cfg, true);
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(2);
  });
});
