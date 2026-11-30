import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import { freshDb, pgAvailable } from '../../../packages/agents/test/pg';
import { queryFor, searchToken, tokenXCalls, xUsage } from '../src/xcalls';

const T = '0x1111111111111111111111111111111111111111';
const env = { X_BEARER_TOKEN: 'test-bearer', X_DAILY_CAP_USD: '5' };

/** A fake X recent-search API: answers with `pages` in order and records each request URL. */
function fakeX(pages: unknown[]) {
  const urls: URL[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    urls.push(u);
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test-bearer');
    return Response.json(pages.shift() ?? { meta: { result_count: 0 } });
  }) as typeof fetch;
  return { fetcher, urls };
}

const post = (id: string, at: string, author = 'u1') => ({ id, text: `aped ${T} early`, author_id: author, created_at: at, public_metrics: { like_count: 3, retweet_count: 1, reply_count: 0 } });
const user = (id: string, username: string) => ({ id, username, name: username.toUpperCase(), profile_image_url: `https://pbs.example/${username}.jpg`, verified: false, public_metrics: { followers_count: 1200 } });

describe('queryFor', () => {
  it('matches the address as a word or in a link, without reposts', () => {
    expect(queryFor(T)).toBe(`(${T} OR url:${T}) -is:retweet`);
  });
});

describe.runIf(await pgAvailable())('x calls', () => {
  let sql: Sql;
  let drop: () => Promise<void>;

  beforeAll(async () => {
    ({ sql, drop } = await freshDb('xcalls'));
    await sql`insert into tokens (address, name, symbol, decimals, total_supply, deployer, created_block, created_at, price_usd, market_cap_usd)
      values (${T}, 'Test', 'TST', 18, '1000000000', '0xd', 1, now() - interval '2 hours', 0.002, 2000000)`;
    // Price 0.001 at 10:00, peak 0.003 at 10:05 (minute candles).
    for (const [m, close, high] of [[0, 0.001, 0.001], [5, 0.0025, 0.003], [10, 0.002, 0.002]] as const)
      await sql`insert into candles (token, interval, bucket, open, high, low, close, volume_usd, trades)
        values (${T}, '1m', ${new Date(Date.UTC(2026, 10, 30, 10, m))}, ${close}, ${high}, ${close}, ${close}, 10, 1)`;
  });
  afterAll(async () => drop?.());

  it('stores new posts with the price at the post, bills them, and moves the cursor', async () => {
    const x = fakeX([{ data: [post('900', '2026-11-30T10:00:30.000Z')], includes: { users: [user('u1', 'alice')] }, meta: { newest_id: '900', result_count: 1 } }]);
    expect(await searchToken(sql, env, T, 10, x.fetcher)).toBe(1);
    expect(x.urls[0]!.searchParams.get('query')).toBe(queryFor(T));
    expect(x.urls[0]!.searchParams.has('since_id')).toBe(false);
    expect(x.urls[0]!.searchParams.get('max_results')).toBe('25');

    const [call] = await tokenXCalls(sql, T);
    expect(call!.url).toBe('https://x.com/alice/status/900');
    expect(call!.author).toMatchObject({ username: 'alice', followers: 1200 });
    expect(call!.atPost.priceUsd).toBeCloseTo(0.001);
    expect(call!.atPost.marketCapUsd).toBeCloseTo(1_000_000); // 0.001 × (2M / 0.002)
    expect(call!.result.peakSincePostPct).toBeCloseTo(200);
    expect(call!.result.sincePostPct).toBeCloseTo(100);

    const u = await xUsage(sql, env);
    expect(u.today).toMatchObject({ posts: 1, users: 1, searches: 1 });
    expect(u.today.usd).toBeCloseTo(0.015);
  });

  it("doesn't search the same token again inside its interval", async () => {
    const x = fakeX([]);
    expect(await searchToken(sql, env, T, 10, x.fetcher)).toBeNull();
    expect(x.urls).toHaveLength(0);
  });

  it('asks only for posts newer than the last one, and updates metrics of known posts', async () => {
    await sql`update x_search_state set searched_at = now() - interval '1 hour' where token = ${T}`;
    const x = fakeX([
      {
        data: [post('901', '2026-11-30T10:06:00.000Z', 'u2'), { ...post('900', '2026-11-30T10:00:30.000Z'), public_metrics: { like_count: 50, retweet_count: 4, reply_count: 2 } }],
        includes: { users: [user('u1', 'alice'), user('u2', 'bob')] },
        meta: { newest_id: '901', result_count: 2 },
      },
    ]);
    expect(await searchToken(sql, env, T, 10, x.fetcher)).toBe(1);
    expect(x.urls[0]!.searchParams.get('since_id')).toBe('900');
    expect(x.urls[0]!.searchParams.get('max_results')).toBe('100');
    const calls = await tokenXCalls(sql, T);
    expect(calls.map((c) => c.id)).toEqual(['901', '900']);
    expect(calls[1]!.metrics.likes).toBe(50);
  });

  it('stops at the daily cap', async () => {
    await sql`update x_search_state set searched_at = now() - interval '1 hour' where token = ${T}`;
    await sql`update x_spend set mills = 5000 where day = (now() at time zone 'utc')::date`;
    const x = fakeX([]);
    expect(await searchToken(sql, env, T, 10, x.fetcher)).toBeNull();
    expect(x.urls).toHaveLength(0);
  });

  it('does nothing without a bearer token', async () => {
    const x = fakeX([]);
    expect(await searchToken(sql, {}, T, 10, x.fetcher)).toBeNull();
    expect(x.urls).toHaveLength(0);
  });
});
