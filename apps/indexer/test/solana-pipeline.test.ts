import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));
import type { Sql } from 'postgres';
import { WSOL_MINT, base64ToBytes, type SolanaTxLogs } from '@rushr/core';
import { freshDb, pgAvailable } from '../../../packages/agents/test/pg';
import { SolanaPipeline } from '../src/solana/pipeline';
import type { SolanaRpc } from '../src/solana/rpc';
import { tokenDetail, trenchesList, TRENCHES_DEFAULTS } from '../src/data';
import solanaApi from '../src/solana/index';
import { TrendWindow } from '../src/solana/trending';
import { SignalsThrottle, ensureSolanaIndexes, refreshSolanaSignals } from '../src/solana/signals';

/**
 * The Solana write path on real mainnet transactions (packages/core/test/fixtures/solana), into a throwaway
 * local database with every migration applied. No network: PumpSwap pool accounts come from a stub RPC.
 */
const fx = JSON.parse(readFileSync(new URL('../../../packages/core/test/fixtures/solana/pump-mainnet.json', import.meta.url), 'utf8')) as Record<
  string,
  SolanaTxLogs
> & { amm: SolanaTxLogs[]; ammPool: string; ammPoolAccount: string };

const MINT = '2tBf8X2ji87GGxuddXZKabbaR6FEonXnSuDwTXaDG1XY';
const CREATOR = '766TDMP8XtorMyNWXKNh2ZvPx7EBcghz4XpdevuxEw4J';
const SOL_USD = 150;

/** getMultipleAccounts only, from the fixture's Pool account; counts calls. */
function stubRpc() {
  const calls: string[][] = [];
  const rpc = {
    async getMultipleAccounts(ids: string[]) {
      calls.push(ids);
      return ids.map((id) => (id === fx.ammPool ? base64ToBytes(fx.ammPoolAccount) : null));
    },
  } as unknown as SolanaRpc;
  return { rpc, calls };
}

const ok = await pgAvailable();
describe.skipIf(!ok)('Solana pipeline (local Postgres)', () => {
  let db: { url: string; sql: Sql; drop: () => Promise<void> };
  /** The Solana worker's API against the test database (waitUntil is a no-op). */
  const api = async (path: string) => {
    const res = await solanaApi.fetch(new Request(`http://x${path}`), { DATABASE_URL: db.url } as never, { waitUntil() {}, passThroughOnException() {} } as never);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  let pipeline: SolanaPipeline;
  let rpc: ReturnType<typeof stubRpc>;

  beforeAll(async () => {
    db = await freshDb('solana');
    rpc = stubRpc();
    pipeline = new SolanaPipeline(db.sql, rpc.rpc);
    await pipeline.load();
    await pipeline.setSolUsd(SOL_USD);
  });
  afterAll(async () => db?.drop());

  it('writes a pump.fun launch: token, curve pool, dev buy, candle and position, base58 untouched', async () => {
    const s = await pipeline.process([fx.create!]);
    expect(s).toMatchObject({ launches: 1, swaps: 1, newTokens: [MINT] });
    expect(s.newLaunches[0]).toMatchObject({ token: MINT, uri: 'https://j7m.io/metadata/87782344fdfd41b4.json', symbol: 'HUMANS' });

    const [t] = await db.sql`select * from tokens where address = ${MINT}`;
    expect(t).toMatchObject({ address: MINT, symbol: 'HUMANS', decimals: 6, deployer: CREATOR, launchpad: 'pump', quote: WSOL_MINT, status: 'new' });
    expect(String(t!.total_supply)).toBe('1000000000000000');
    // Price from the dev buy: 9 SOL for 247,615,384.59 tokens at $150/SOL; cap on the 1B supply.
    const price = (9 * SOL_USD) / 247_615_384.59422;
    expect(Number(t!.price_usd)).toBeCloseTo(price, 12);
    expect(Number(t!.market_cap_usd)).toBeCloseTo(price * 1e9, 2);
    // Bonding progress: 1 - real token reserves left / initial real reserves (793.1M).
    expect(Number(t!.bonding_progress)).toBeCloseTo(1 - 545_484_615.40578 / 793_100_000, 6);

    const [pool] = await db.sql`select * from pools where token = ${MINT}`;
    expect(pool).toMatchObject({ id: '5jY9tarxD4N7KizosyhpX1y3UnKQ2po62GVBo5EBgGhQ', dex: 'pump-curve', launchpad: 'pump', quote: WSOL_MINT });

    const swaps = await db.sql`select * from swaps where token = ${MINT}`;
    expect(swaps).toHaveLength(1);
    expect(swaps[0]).toMatchObject({ tx: fx.create!.signature, log_index: 1, trader: CREATOR, side: 'buy', block: '481436281' });
    expect(Number(swaps[0]!.usd)).toBeCloseTo(9 * SOL_USD, 6);

    const [candle] = await db.sql`select * from candles where token = ${MINT}`;
    expect(candle).toMatchObject({ interval: '1m', trades: 1 });
    const [pos] = await db.sql`select * from positions where token = ${MINT}`;
    expect(pos).toMatchObject({ wallet: CREATOR, buys: 1, sells: 0 });
  });

  it('computes safety signals from the Solana DB: dev share, the creation-slot bundle, holder count', async () => {
    await ensureSolanaIndexes(db.sql);
    await ensureSolanaIndexes(db.sql); // idempotent
    const s = await refreshSolanaSignals(db.sql, MINT);
    // The dev bought 247.6M of the 1B supply in the create tx: 24.8% held, and that buy is the launch bundle.
    expect(s!.devPct).toBeCloseTo(24.8, 1);
    expect(s!.top10Pct).toBeCloseTo(24.8, 1);
    expect(s!.holders).toBe(1);
    expect(s!.bundledPct).toBeCloseTo(24.8, 1);
    expect(s!.snipersPct).toBe(0); // the dev's own buy isn't a snipe
    expect(['low', 'medium', 'high']).toContain(s!.risk);
    const [row] = await db.sql`select risk_level, (data->>'devPct')::float8 as dev from signals where token = ${MINT}`;
    expect(row).toMatchObject({ risk_level: s!.risk, dev: s!.devPct });
    const [t] = await db.sql`select holders from tokens where address = ${MINT}`;
    expect(t!.holders).toBe(1);
    const [d] = await db.sql`select launches from deployer_stats where deployer = ${CREATOR}`;
    expect(d!.launches).toBe(1);
  });

  it('serves holders, signals, stats, search, trending and dev routes; rejects non-base58', async () => {
    const h = await api(`/tokens/${MINT}/holders`);
    expect(h.status).toBe(200);
    expect(h.body).toMatchObject({ total: 1, source: 'trades' });
    expect((h.body.holders as { wallet: string; tags: string[]; pct: number }[])[0]).toMatchObject({ wallet: CREATOR, tags: expect.arrayContaining(['dev']) });

    expect((await api(`/tokens/${MINT}/signals`)).body).toMatchObject({ risk_level: expect.any(String) });
    expect((await api(`/tokens/${MINT}/stats`)).status).toBe(200);
    expect((await api(`/tokens/${MINT}/pools`)).body.pools).toHaveLength(1);
    // Lowercasing a base58 mint makes it a different (or invalid) key: never matched.
    expect([400, 404]).toContain((await api(`/tokens/${MINT.toLowerCase()}/holders`)).status);
    expect((await api('/tokens/0x0000000000000000000000000000000000000001/stats')).status).toBe(400);

    const byTicker = await api('/search?q=$humans');
    expect((byTicker.body.tokens as { address: string; quote_symbol: string }[])[0]).toMatchObject({ address: MINT, quote_symbol: 'SOL' });
    expect(((await api(`/search?q=${MINT}`)).body.tokens as unknown[]).length).toBe(1);

    const tw = new TrendWindow();
    tw.add(new Map([[MINT, { trades: 3, usd: 500 }]]));
    await tw.save(db.sql);
    const tr = await api('/tokens/trending');
    expect((tr.body.tokens as { address: string; trend: { volume1h: number } }[])[0]).toMatchObject({ address: MINT, trend: { volume1h: 500, trades1h: 3 } });

    const dev = await api(`/dev/${CREATOR}`);
    expect(dev.body).toMatchObject({ deployer: CREATOR, stats: { launches: 1 } });
  });

  it('keeps a rolling 1h trending window', () => {
    const tw = new TrendWindow();
    const t0 = 1_800_000_000_000;
    tw.add(new Map([['a', { trades: 1, usd: 10 }], ['b', { trades: 2, usd: 30 }]]), t0);
    tw.add(new Map([['a', { trades: 1, usd: 25 }]]), t0 + 30 * 60_000);
    expect(tw.top(t0 + 31 * 60_000).items.map((i) => [i.token, i.volume1h])).toEqual([['a', 35], ['b', 30]]);
    // An hour after the first batch only the later one counts.
    expect(tw.top(t0 + 61 * 60_000).items.map((i) => [i.token, i.volume1h])).toEqual([['a', 25]]);
  });

  it('throttles signals refreshes per token, busiest first', () => {
    const th = new SignalsThrottle(60_000, 2);
    const m = (o: Record<string, number>) => new Map(Object.entries(o).map(([k, trades]) => [k, { trades }]));
    expect(th.pick(m({ a: 1, b: 5, c: 3 }), 0)).toEqual(['b', 'c']);
    expect(th.pick(m({ a: 1, b: 5 }), 1_000)).toEqual(['a']);
    expect(th.pick(m({ b: 5 }), 61_000)).toEqual(['b']);
  });

  it('is idempotent: the same transactions again (socket + gap fill overlap) change nothing', async () => {
    const s = await pipeline.process([fx.create!]);
    expect(s).toMatchObject({ launches: 0, swaps: 0 });
    const [{ n }] = await db.sql<{ n: number }[]>`select count(*)::int as n from swaps`;
    expect(n).toBe(1);
    const [{ trades }] = await db.sql<{ trades: number }[]>`select trades from candles where token = ${MINT}`;
    expect(trades).toBe(1);
  });

  it('skips trades of tokens it never saw launch (follow-head scope)', async () => {
    const s = await pipeline.process([fx.curveBuy!, fx.curveSell!]);
    expect(s).toMatchObject({ swaps: 0, skippedSwaps: 2 });
  });

  it('resolves an unknown PumpSwap pool once, and remembers pools of untracked tokens', async () => {
    const before = rpc.calls.length;
    await pipeline.process(fx.amm);
    await pipeline.process(fx.amm);
    expect(rpc.calls.length - before).toBe(1);
    const [{ n }] = await db.sql<{ n: number }[]>`select count(*)::int as n from pools where id = ${fx.ammPool}`;
    expect(n).toBe(0);
  });

  it('marks a graduation: migrated, main pool moves to PumpSwap', async () => {
    // Pretend we tracked the graduating token from its launch.
    const token = 'CycCrhBaHutMBsKazfGfcGvChMygFr6SqQXFX4fFpump';
    await db.sql`insert into tokens (address, name, symbol, decimals, total_supply, deployer, launchpad, created_block, created_at, main_pool)
      values (${token}, 'x', 'X', 6, 1000000000000000, ${CREATOR}, 'pump', 1, now(), 'curve')`;
    const p2 = new SolanaPipeline(db.sql, rpc.rpc);
    const s = await p2.process([fx.migrate!]);
    expect(s.migrations).toBe(1);
    const [t] = await db.sql`select status, main_pool, bonding_progress::float8 as bp from tokens where address = ${token}`;
    expect(t).toMatchObject({ status: 'migrated', main_pool: 'DAaxHhkDjBKUiK3RAGG3sPrTWPASQWWxBCNs1XYtX18H', bp: 1 });
    const [pool] = await db.sql`select dex, launchpad, token_is_currency0 from pools where id = 'DAaxHhkDjBKUiK3RAGG3sPrTWPASQWWxBCNs1XYtX18H'`;
    expect(pool).toMatchObject({ dex: 'pumpswap', launchpad: 'pump', token_is_currency0: true });
  });

  it('serves the token through the shared read queries (trenches, token page)', async () => {
    // The fixture's trade times age; the trenches only list recent tokens with recent trades.
    await db.sql`update tokens set created_at = now(), price_at = now() where address = ${MINT}`;
    // 31% bonded after the 9 SOL dev buy: past the 20% line, so it sits in Almost bonded (pump is a curve launchpad).
    const cards = await trenchesList(db.sql, { ...TRENCHES_DEFAULTS, column: 'almost', showPlain: true });
    expect(cards.map((c) => (c as { address: string }).address)).toContain(MINT);
    const detail = await tokenDetail(db.sql, MINT);
    expect(detail).toMatchObject({ address: MINT, symbol: 'HUMANS', launchpad: 'pump' });
  });

  it('ignores SOL/USD outside the sanity range', async () => {
    await pipeline.setSolUsd(0.5);
    await pipeline.setSolUsd(1e6);
    const [r] = await db.sql<{ value: { usd: number } }[]>`select value from indexer_state where key = 'eth_usd'`;
    expect(r!.value.usd).toBe(SOL_USD);
  });
});
