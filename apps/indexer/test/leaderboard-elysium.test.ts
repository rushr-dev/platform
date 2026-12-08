// The combined board: the home worker sends its members to the Elysium worker's POST /leaderboard/aggs, which
// aggregates Elysium's own swaps; ranks sum both chains in USD, with a per-chain breakdown and a chain filter.
// Here "Elysium" is the real `api` app on a second throwaway database, reached through a stubbed fetch.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));
import type { Sql } from 'postgres';
import { freshDb } from '../../../packages/agents/test/pg';
import { pgAvailable, setup } from './harness';
import { api } from '../src/api';
import { resetAggsMemo } from '../src/leaderboard-aggs';

const pg = await pgAvailable();
const w = (n: number) => `0x${String(n).padStart(40, '0')}`;
const E18 = 10n ** 18n;
const ELYSIUM = 'http://elysium.test';
const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined, props: {} };

describe.skipIf(!pg)('combined leaderboard (Robinhood + Elysium)', () => {
  let t: Awaited<ReturnType<typeof setup>>;
  let ely: { url: string; sql: Sql; drop: () => Promise<void> };
  let elysiumUp = true;
  let n = 0;
  const swap = async (sql: Sql, tok: string, trader: string, side: 'buy' | 'sell', tokens: number, usd: number) => {
    n++;
    await sql`insert into swaps (tx, log_index, token, pool, block, time, trader, side, token_amount, quote, quote_amount, usd)
      values (${'0xt' + n}, ${n}, ${tok}, ${'pool_' + tok}, ${n}, now() - interval '1 hour', ${trader}, ${side}, ${(BigInt(tokens) * E18).toString()}, '0x0', '0', ${usd})`;
  };
  const token = (sql: Sql, tok: string) => sql`insert into tokens (address, name, symbol, decimals, total_supply, deployer, created_block, created_at, price_usd, liquidity_usd)
    values (${tok}, ${tok}, ${tok}, 18, '1', '0xdeployer', 1, now() - interval '30 days', 1, 1000000)`;

  beforeAll(async () => {
    ely = await freshDb('ely_board');
    t = await setup('board_ely', { LEADERBOARD_ELYSIUM: '1', ELYSIUM_API_URL: ELYSIUM });
    const elyEnv = { DATABASE_URL: ely.url, CHAIN_ID: '99901', LEADERBOARD_AGGS_ENABLED: '1' };
    const harnessFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = String(input);
      if (u.startsWith(ELYSIUM)) {
        if (!elysiumUp) return new Response('down', { status: 503 });
        return api.request(u.slice(ELYSIUM.length), init, elyEnv as never, ctx as never);
      }
      return harnessFetch(input, init);
    });

    await t.signup('alice', w(1));
    await t.signup('bob', w(2));
    // Robinhood: alice +10, bob +50.
    await token(t.sql, 'rh_tok');
    await swap(t.sql, 'rh_tok', w(1), 'buy', 100, 100);
    await swap(t.sql, 'rh_tok', w(1), 'sell', 100, 110);
    await swap(t.sql, 'rh_tok', w(2), 'buy', 100, 100);
    await swap(t.sql, 'rh_tok', w(2), 'sell', 100, 150);
    // Elysium: alice +100 (so she leads overall); a non-member trades too and is ignored.
    await token(ely.sql, 'ely_tok');
    await swap(ely.sql, 'ely_tok', w(1), 'buy', 100, 100);
    await swap(ely.sql, 'ely_tok', w(1), 'sell', 100, 200);
    await swap(ely.sql, 'ely_tok', w(7), 'buy', 100, 999);
  });
  afterAll(async () => {
    await t?.teardown();
    await ely?.drop();
  });

  it('sums both chains on chain=all, with a per-chain breakdown', async () => {
    resetAggsMemo();
    const r = await t.call('GET', '/leaderboard?window=24h');
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ chain: 'all', partial: false });
    expect(r.json.rows.map((x) => [x.member.handle, x.pnl])).toEqual([['alice', 110], ['bob', 50]]);
    const alice = r.json.rows[0];
    expect(alice.byChain).toEqual({
      robinhood: { pnl: 10, volumeUsd: 210, trades: 2 },
      elysium: { pnl: 100, volumeUsd: 300, trades: 2 },
    });
    expect(alice.trades).toBe(4);
    expect(alice.tokens).toBe(2);
    expect(r.json.rows[1].byChain).toEqual({ robinhood: { pnl: 50, volumeUsd: 250, trades: 2 } });
  });

  it('filters to one chain', async () => {
    const rh = await t.call('GET', '/leaderboard?window=24h&chain=robinhood');
    expect(rh.json.rows.map((x) => [x.member.handle, x.pnl])).toEqual([['bob', 50], ['alice', 10]]);
    const el = await t.call('GET', '/leaderboard?window=24h&chain=elysium');
    expect(el.json.rows.map((x) => [x.member.handle, x.pnl])).toEqual([['alice', 100], ['bob', 0]]);
    expect((await t.call('GET', '/leaderboard?window=24h&chain=solana')).json.error.code).toBe('invalid_field');
    const rank = await t.call('GET', '/members/bob/rank?window=24h&chain=robinhood');
    expect(rank.json).toMatchObject({ chain: 'robinhood', rank: 1, pnl: 50 });
  });

  it('falls back to Robinhood with partial=true when Elysium is down', async () => {
    resetAggsMemo();
    elysiumUp = false;
    try {
      const r = await t.call('GET', '/leaderboard?window=7d');
      expect(r.status).toBe(200);
      expect(r.json.partial).toBe(true);
      expect(r.json.rows.map((x) => [x.member.handle, x.pnl])).toEqual([['bob', 50], ['alice', 10]]);
      expect(r.headers.get('cache-control')).toContain('s-maxage=10');
    } finally {
      elysiumUp = true;
    }
  });

  it('keeps the Elysium aggregates endpoint behind its flag and caps', async () => {
    const body = (members: unknown[], from = new Date(Date.now() - 86_400_000).toISOString()) =>
      ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ from, to: new Date().toISOString(), members }) });
    const env = { DATABASE_URL: ely.url, CHAIN_ID: '99901', LEADERBOARD_AGGS_ENABLED: '1' };
    expect((await api.request('/leaderboard/aggs', body([]), { ...env, LEADERBOARD_AGGS_ENABLED: '' } as never, ctx as never)).status).toBe(404);
    expect((await api.request('/leaderboard/aggs', body([{ id: 'x', wallet: 'nope' }]), env as never, ctx as never)).status).toBe(422);
    const many = Array.from({ length: 5_001 }, (_, i) => ({ id: `m${i}`, wallet: w(i) }));
    expect((await api.request('/leaderboard/aggs', body(many), env as never, ctx as never)).status).toBe(422);
    const long = new Date(Date.now() - 200 * 86_400_000).toISOString();
    expect((await api.request('/leaderboard/aggs', body([], long), env as never, ctx as never)).status).toBe(422);
    const ok = await api.request('/leaderboard/aggs', body([{ id: 'a', wallet: w(1).toUpperCase().replace('0X', '0x') }]), env as never, ctx as never);
    const json = (await ok.json()) as { aggs: { memberId: string; soldUsd: number }[] };
    expect(json.aggs).toEqual([expect.objectContaining({ memberId: 'a', token: 'ely_tok', boughtUsd: 100, soldUsd: 200 })]);
  });

  it('is unavailable as chain=elysium without the home flag', async () => {
    const { v1 } = await import('../src/agents/app');
    const res = await v1.request('/leaderboard?chain=elysium', {}, { ...t.env, LEADERBOARD_ELYSIUM: '' }, ctx as never);
    expect(res.status).toBe(404);
  });
});
