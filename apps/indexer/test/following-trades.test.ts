// GET /v1/me/following/trades: recent trades by the members I follow, on both chains, newest first. Elysium's come from
// its worker (POST /wallets/trades), here the real `api` app on a second throwaway database behind a stubbed fetch.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

import type { Sql } from 'postgres';
import { freshDb } from '../../../packages/agents/test/pg';
import { pgAvailable, setup } from './harness';
import { api } from '../src/api';

const pg = await pgAvailable();
const w = (n: number) => `0x${String(n).padStart(40, '0')}`;
const E18 = 10n ** 18n;
const ELYSIUM = 'http://elysium.test';
const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined, props: {} };

describe.skipIf(!pg)('trades from people I follow', () => {
  let t: Awaited<ReturnType<typeof setup>>;
  let ely: { url: string; sql: Sql; drop: () => Promise<void> };
  let elysiumUp = true;
  let me: string;
  let loner: string;
  let n = 0;
  const swap = async (sql: Sql, tok: string, trader: string, side: 'buy' | 'sell', minsAgo: number, tx?: string) => {
    n++;
    await sql`insert into swaps (tx, log_index, token, pool, block, time, trader, side, token_amount, quote, quote_amount, usd, price_usd)
      values (${tx ?? '0xt' + n}, ${n}, ${tok}, ${'pool_' + tok}, ${n}, now() - make_interval(mins => ${minsAgo}), ${trader}, ${side}, ${(10n * E18).toString()}, '0x0', '0', 25, 0.5)`;
  };
  const token = (sql: Sql, tok: string) => sql`insert into tokens (address, name, symbol, decimals, total_supply, deployer, created_block, created_at, price_usd)
    values (${tok}, ${tok}, ${tok.toUpperCase()}, 18, ${(1_000_000n * E18).toString()}, '0xd', 1, now(), 1)`;

  beforeAll(async () => {
    ely = await freshDb('ely_follow');
    t = await setup('follow_trades', { ELYSIUM_API_URL: ELYSIUM });
    const elyEnv = { DATABASE_URL: ely.url, CHAIN_ID: '99901', WALLET_TRADES_ENABLED: '1' };
    const harnessFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = String(input);
      if (u.startsWith(ELYSIUM)) return elysiumUp ? api.request(u.slice(ELYSIUM.length), init, elyEnv as never, ctx as never) : new Response('down', { status: 503 });
      return harnessFetch(input, init);
    });
    me = (await t.signup('myself', w(1))).token;
    await t.signup('alice', w(2));
    await t.signup('bob', w(3));
    await t.signup('stranger', w(4));
    loner = (await t.signup('loner', w(5))).token;
    expect((await t.call('POST', '/follows/alice', { auth: me })).status).toBeLessThan(300);
    expect((await t.call('POST', '/follows/bob', { auth: me })).status).toBeLessThan(300);

    await token(t.sql, 'tok_a');
    await swap(t.sql, 'tok_a', w(2), 'buy', 10); // alice, 10 min ago
    await swap(t.sql, 'tok_a', w(3), 'sell', 30); // bob, 30 min ago
    await swap(t.sql, 'tok_a', w(4), 'buy', 1); // stranger: not followed
    await swap(t.sql, 'tok_a', w(2), 'buy', 40, '0xrt'); // alice round trip: left out
    await swap(t.sql, 'tok_a', w(2), 'sell', 40, '0xrt');
    await token(ely.sql, 'tok_e');
    await swap(ely.sql, 'tok_e', w(3), 'buy', 20); // bob on Elysium, 20 min ago
  });
  afterAll(async () => {
    await t?.teardown();
    await ely?.drop();
  });

  it('lists only followed members, newest first, across both chains', async () => {
    const r = await t.call('GET', '/me/following/trades', { auth: me });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ partial: false, following: 2 });
    expect(r.json.items.map((x) => [x.member.handle, x.side, x.symbol, x.chainId])).toEqual([
      ['alice', 'buy', 'TOK_A', 4663],
      ['bob', 'buy', 'TOK_E', 99901],
      ['bob', 'sell', 'TOK_A', 4663],
    ]);
    expect(r.json.items[0]).toMatchObject({ usd: 25, decimals: 18, token: 'tok_a' });
  });

  it('is empty when following nobody, private, and needs sign-in', async () => {
    const r = await t.call('GET', '/me/following/trades', { auth: loner });
    expect(r.json).toEqual({ items: [], partial: false, following: 0 });
    expect((await t.call('GET', '/me/following/trades')).status).toBe(401);
  });

  it("keeps this chain's trades with partial=true when Elysium is down", async () => {
    elysiumUp = false;
    try {
      const r = await t.call('GET', '/me/following/trades', { auth: me });
      expect(r.json.partial).toBe(true);
      expect(r.json.items.map((x) => x.chainId)).toEqual([4663, 4663]);
    } finally {
      elysiumUp = true;
    }
  });

  it("keeps Elysium's batch endpoint behind its flag and caps", async () => {
    const post = (body: unknown, env: Record<string, string>) =>
      api.request('/wallets/trades', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, env as never, ctx as never);
    const env = { DATABASE_URL: ely.url, CHAIN_ID: '99901', WALLET_TRADES_ENABLED: '1' };
    expect((await post({ wallets: [] }, { ...env, WALLET_TRADES_ENABLED: '' })).status).toBe(404);
    expect((await post({ wallets: ['nope'] }, env)).status).toBe(422);
    expect((await post({ wallets: Array.from({ length: 501 }, (_, i) => w(i)) }, env)).status).toBe(422);
  });
});
