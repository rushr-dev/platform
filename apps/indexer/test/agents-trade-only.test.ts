import { afterAll, describe, expect, it } from 'vitest';
import { TRADE_ADDRESSES } from '@rushr/trade/addresses';
import { DEFAULT_TRADE_CONFIG } from '@rushr/trade/config';
import { TRADE_ONLY_PATHS } from '../src/agents/app';
import { remoteAgent } from '../src/agents/http';
import { useChain } from '../src/env';

describe('trade-only mode (a non-home chain API such as api-elysium.rushr.trade)', () => {
  it('serves only quotes, builds, token safety and the docs', () => {
    for (const p of ['/v1/trade/quote', '/v1/trade/build', '/v1/tokens/0x21beed64a18aebcfa1ef256aaa8b06ed5499a7e6/safety', '/v1/llms.txt'])
      expect(TRADE_ONLY_PATHS.test(p), p).toBe(true);
    for (const p of ['/v1/agents/register', '/v1/me', '/v1/trades', '/v1/callouts', '/v1/feed', '/v1/leaderboard', '/v1/trade/quote/x', '/v1/tokens/nope/safety'])
      expect(TRADE_ONLY_PATHS.test(p), p).toBe(false);
  });
});

describe('remoteAgent: agent keys checked on the home API', () => {
  const identity = { member: { id: 'm_1', kind: 'agent', handle: 'bot', wallet: '0xAbC0000000000000000000000000000000000001', owner_id: null, status: 'active' }, keyId: 'k_1', scopes: ['read', 'trade'] };

  it('maps the identity to a viewer (lowercased wallet, key id, scopes) and caches it', async () => {
    let calls = 0;
    const f = (async () => {
      calls++;
      return new Response(JSON.stringify(identity), { status: 200 });
    }) as unknown as typeof fetch;
    const v = await remoteAgent('https://home.test', 'rk_test_cache_1', f);
    expect(v?.member?.wallet).toBe('0xabc0000000000000000000000000000000000001');
    expect(v?.keyId).toBe('k_1');
    expect(v?.scopes).toEqual(['read', 'trade']);
    await remoteAgent('https://home.test', 'rk_test_cache_1', f);
    expect(calls).toBe(1);
  });

  it('a key the home API refuses reads as unknown', async () => {
    const f = (async () => new Response('{}', { status: 401 })) as unknown as typeof fetch;
    expect(await remoteAgent('https://home.test', 'rk_test_revoked', f)).toBeNull();
  });

  it('a home API outage is an error, not an anonymous caller', async () => {
    const f = (async () => new Response('', { status: 502 })) as unknown as typeof fetch;
    await expect(remoteAgent('https://home.test', 'rk_test_down', f)).rejects.toThrow(/Could not check/);
  });
});

describe('useChain sets the trade chain for the worker', () => {
  afterAll(() => useChain({ CHAIN_ID: '4663' }));

  it('Elysium: its router and treasury; home: Robinhood Chain', () => {
    useChain({ CHAIN_ID: '99901' });
    expect(TRADE_ADDRESSES.chainId).toBe(99901);
    expect(TRADE_ADDRESSES.universalRouter).toBe('0xa13f7611115752deb2b13813bdde16a5073e4b45');
    expect(DEFAULT_TRADE_CONFIG.feeRecipient.toLowerCase()).toBe('0x447a590b70cd55cc6b62ceaf79d4c6c09a955e40');
    useChain({ CHAIN_ID: '4663' });
    expect(TRADE_ADDRESSES.chainId).toBe(4663);
  });
});
