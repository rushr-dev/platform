import { Hono } from 'hono';
import postgres, { type Sql } from 'postgres';
import { activeChain, circulatingSupply, tagHolders } from '@rushr/core';
import { dbUrl, type Env } from './env';
import { hydrator } from './hydrator';
import {
  POOL_TVL_TTL_S, walletPnl, minuteCandles, subMinuteCandles, tokenDetail, tokenPools, tokenSnapshot, tokenStats, tokenSummaries, trenchesList,
  liftfunOn,
} from './data';

export { tokenSummaries } from './data';
import { loadSnapshot } from './signals';
import { searchTokens } from './search';
import { refreshSignalsIfStale } from './signals-refresh';
import { page, repairBalances, walletHoldings, walletPosition } from './wallets';
import { PAUSED_BODY, readPause } from './pause';
import { TRANSPARENCY_CACHE_S, transparency } from './transparency';
import { STOCKS_CACHE_S, stocksList } from './stocks';
import { tokenFomo } from './fomo';
import { OPEN_EVERY_MIN, searchToken, tokenXCalls, xOn } from './xcalls';
import { readTrending } from './trending';
import { PNL_RANGES, walletPnlHistory, walletTrades, walletsTrades, type PnlRange } from './wallet-history';
import { AggsError, cachedAggs, parseAggsRequest } from './leaderboard-aggs';

type Ctx = { Bindings: Env; Variables: { sql: Sql } };

export const api = new Hono<Ctx>();

// Short-lived connections per request (Neon's pooler in production).
api.use('*', async (c, next) => {
  const sql = postgres(dbUrl(c.env), { max: 2, fetch_types: false, prepare: false });
  c.set('sql', sql);
  try {
    await next();
  } finally {
    c.executionCtx.waitUntil(sql.end({ timeout: 5 }));
  }
});

/** The RPC URL for best-effort chain refreshes inside reads, or null while the indexer is paused. */
const chainUrl = async (c: { env: Env; var: { sql: Sql } }) => ((await readPause(c.var.sql)).paused ? null : c.env.RPC_URL);

const cache = (seconds: number) => ({ 'cache-control': `public, max-age=${seconds}, s-maxage=${seconds}` });
const addr = (s: string | undefined) => (s ?? '').toLowerCase();

/**
 * A token we have nothing on: ask its hydrator to fetch it from chain (coalesced per token, rate
 * limited) and answer 202 so the page can show "fetching from chain" and follow the socket.
 */
async function hydrating(c: { env: Env; var: { sql: Sql }; json: (b: unknown, s: 202 | 404 | 503) => Response }, token: string) {
  if (!/^0x[0-9a-f]{40}$/.test(token)) return c.json({ error: 'not found' }, 404);
  // Paused: no chain lookups at all (checked here too, so a paused indexer doesn't even wake the hydrator).
  if ((await readPause(c.var.sql)).paused) return c.json(PAUSED_BODY, 503);
  const { state } = await hydrator(c.env, token).hydrate(token);
  if (state === 'paused') return c.json(PAUSED_BODY, 503);
  if (state === 'not_token') return c.json({ error: 'not found' }, 404);
  return c.json({ address: token, state, source: 'chain' }, 202);
}

/** Trenches columns. new / almost (bonding) / migrated, with GMGN-style filters. */
api.get('/tokens', async (c) => {
  const q = (k: string) => c.req.query(k);
  const column = q('column') ?? 'new';
  const tokens = await trenchesList(c.var.sql, {
    column,
    liftfun: liftfunOn(c.env),
    limit: Math.min(Number(q('limit') ?? 50), 100),
    minMcap: Number(q('minMcap') ?? 0),
    maxMcap: Number(q('maxMcap') ?? 1e15),
    maxAgeMin: Number(q('maxAgeMin') ?? 7 * 24 * 60),
    minHolders: Number(q('minHolders') ?? 0),
    launchpad: q('launchpad') ?? null,
    hideHighRisk: q('hideHighRisk') === '1',
    showSpam: q('showSpam') === '1',
    showPlain: q('plain') === '1',
    showDust: q('dust') === '1',
  });
  return c.json({ column, tokens }, 200, cache(2));
});

/**
 * Trending: tokens by swap volume over the last hour (trending.ts, refreshed by the cron every 2 minutes),
 * featured tokens first. Each card carries `trend` {volume1h, trades1h, calls1h, featured}.
 */
/** This chain and its native token's USD price, read on-chain by the indexer from the busiest native/stable pools. */
api.get('/chain', async (c) => {
  const chain = activeChain();
  const [r] = await c.var.sql<{ value: { usd: number }; updated_at: Date }[]>`select value, updated_at from indexer_state where key = 'eth_usd'`;
  return c.json(
    { id: chain.id, slug: chain.slug, name: chain.name, native: { symbol: chain.nativeSymbol, usd: r?.value.usd ?? null, at: r?.updated_at ?? null } },
    200,
    cache(30),
  );
});

api.get('/tokens/trending', async (c) => {
  const { at, rows } = await readTrending(c.var.sql);
  const cards = await tokenSummaries(c.var.sql, { addresses: rows.map((r) => r.token) });
  const byAddr = new Map(cards.map((t) => [t.address as string, t]));
  const tokens = rows.flatMap((r) => {
    const card = byAddr.get(r.token);
    return card ? [{ ...card, trend: { volume1h: r.volume1h, trades1h: r.trades1h, calls1h: r.calls1h, featured: r.featured } }] : [];
  });
  return c.json({ updatedAt: at, tokens }, 200, cache(30));
});

/** Token page header: summary + full signals + dev record. */
api.get('/tokens/:address', async (c) => {
  const sql = c.var.sql;
  const token = addr(c.req.param('address'));
  const detail = await tokenDetail(sql, token);
  if (!detail) return hydrating(c, token);
  refreshSignalsIfStale(c, token, (detail as { signals_updated_at?: Date | string | null }).signals_updated_at);
  return c.json(detail, 200, cache(2));
});

/** Every pool of a token with its routing key, 24h volume and liquidity (see tokenPools). */
api.get('/tokens/:address/pools', async (c) => {
  const pools = await tokenPools(c.var.sql, await chainUrl(c), addr(c.req.param('address')));
  if (!pools) return c.json({ error: 'not found' }, 404);
  return c.json({ pools }, 200, cache(POOL_TVL_TTL_S));
});

/** 5m/1h/6h/24h windows: price change, volume, buys/sells, buy/sell USD, makers. */
api.get('/tokens/:address/stats', async (c) => {
  const token = addr(c.req.param('address'));
  const stats = await tokenStats(c.var.sql, [token]);
  return c.json(stats.get(token), 200, cache(2));
});

/** The realtime `token:` snapshot (docs/realtime.md), for server rendering. */
api.get('/tokens/:address/snapshot', async (c) => {
  const token = addr(c.req.param('address'));
  const rpcUrl = await chainUrl(c);
  const snap = await tokenSnapshot(c.var.sql, rpcUrl, token);
  if (!snap) return hydrating(c, token);
  if (!snap.trades.length && rpcUrl) c.executionCtx.waitUntil(hydrator(c.env, token).hydrate(token).catch(() => undefined));
  return c.json({ ...snap, state: 'live', source: 'index' }, 200, cache(2));
});

api.get('/tokens/:address/signals', async (c) => {
  const [row] = await c.var.sql`select data, risk_level, verdict, updated_at from signals where token = ${addr(c.req.param('address'))}`;
  return row ? c.json(row, 200, cache(5)) : c.json({ error: 'not found' }, 404);
});

api.get('/tokens/:address/trades', async (c) => {
  const limit = Math.min(Number(c.req.query('limit') ?? 100), 500);
  const rows = await c.var.sql`
    select tx, log_index, time, trader, side, token_amount, quote, quote_amount,
      price_usd::float8 as price_usd, usd::float8 as usd
    from swaps where token = ${addr(c.req.param('address'))}
    order by time desc, block desc, log_index desc limit ${limit}`;
  return c.json({ trades: rows }, 200, cache(1));
});

/**
 * Holders with tags (dev, sniper, bundler, insider, fresh, airdrop), largest first. Burn addresses, pools
 * (curves, hooks, the PoolManager) and contracts are listed too, tagged `burn` / `pool` / `contract` with
 * `excluded: true`: they don't count in top-10 or other concentration signals.
 */
api.get('/tokens/:address/holders', async (c) => {
  const sql = c.var.sql;
  const token = addr(c.req.param('address'));
  const loaded = await loadSnapshot(sql, token, null);
  if (!loaded) return c.json({ error: 'not found' }, 404);
  const { snapshot, excluded } = loaded;
  const tags = tagHolders(snapshot);
  // Shares of circulating supply (as signals and GMGN/DexScreener); burn addresses as % of totalSupply.
  const supply = Number(circulatingSupply(snapshot));
  const onChain = Number(snapshot.totalSupply);
  const holders = [
    ...snapshot.holders.map((h) => ({
      wallet: h.wallet,
      amount: h.amount,
      tags: (tags[h.wallet] ?? []) as string[],
      excluded: false,
      funder: snapshot.wallets[h.wallet]?.firstFunder ?? null,
    })),
    ...excluded.map((h) => ({ wallet: h.wallet, amount: h.amount, tags: [h.kind] as string[], excluded: true, funder: null })),
  ]
    .sort((a, b) => (b.amount > a.amount ? 1 : b.amount < a.amount ? -1 : 0))
    .map((h) => {
      const of = h.tags[0] === 'burn' ? onChain : supply;
      return { ...h, amount: h.amount.toString(), pct: of ? (Number(h.amount) / of) * 100 : 0 };
    });
  return c.json({ holders, total: snapshot.holderCount }, 200, cache(5));
});

/** OHLCV. 1m is stored (5m/15m/1h/4h/1d aggregated from it); 1s/15s/30s come from trades (last 24h). */
api.get('/tokens/:address/candles', async (c) => {
  const token = addr(c.req.param('address'));
  const iv = c.req.query('interval') ?? '1m';
  // Hours of history: a week for minute charts, everything since launch (up to two years) for 1h and up.
  const maxHours = ['1h', '4h', '1d'].includes(iv) ? 24 * 730 : 24 * 7;
  const hours = Math.min(Number(c.req.query('hours') ?? 24) || 24, maxHours);
  const sub: Record<string, number> = { '1s': 1, '15s': 15, '30s': 30 };
  if (sub[iv]) {
    // Default windows keep responses small: 1s → 1h, 15s/30s → 6h (max 24h).
    const minutes = Math.min(Number(c.req.query('minutes') ?? (iv === '1s' ? 60 : 360)), 24 * 60);
    return c.json({ candles: await subMinuteCandles(c.var.sql, token, sub[iv], minutes) }, 200, cache(1));
  }
  const intervals: Record<string, string> = { '1m': '1 minute', '5m': '5 minutes', '15m': '15 minutes', '1h': '1 hour', '4h': '4 hours', '1d': '1 day' };
  return c.json({ candles: await minuteCandles(c.var.sql, token, intervals[iv] ?? '1 minute', hours) }, 200, cache(2));
});

/**
 * X calls on this token (xcalls.ts): public X posts with its contract address, newest first. Opening the page also
 * starts a search in the background (at most every 10 minutes per token, within the daily cap), so new posts show
 * on the next poll.
 */
api.get('/tokens/:address/x-calls', async (c) => {
  const token = addr(c.req.param('address'));
  if (!/^0x[0-9a-f]{40}$/.test(token)) return c.json({ error: 'bad address' }, 422);
  const items = await tokenXCalls(c.var.sql, token);
  if (xOn(c.env)) {
    c.executionCtx.waitUntil(
      (async () => {
        const sql = postgres(dbUrl(c.env), { max: 1, fetch_types: false, prepare: false });
        try {
          const known = await sql`select 1 from tokens where address = ${token}`;
          if (known.length) await searchToken(sql, c.env, token, OPEN_EVERY_MIN);
        } catch (err) {
          console.error('x search', token, String(err).slice(0, 200));
        } finally {
          await sql.end({ timeout: 5 });
        }
      })(),
    );
  }
  return c.json({ items, on: xOn(c.env) }, 200, cache(30));
});

/** FOMO theses and large FOMO buys/sells on this token (fomo.ts), newest first, for chart markers. */
api.get('/tokens/:address/fomo', async (c) => {
  const token = addr(c.req.param('address'));
  if (!/^0x[0-9a-f]{40}$/.test(token)) return c.json({ error: 'bad address' }, 422);
  return c.json({ items: await tokenFomo(c.var.sql, token) }, 200, cache(30));
});

/**
 * Bubble map: top holders as nodes, linked when they share a funder, one funded the other,
 * or they sent the token to each other.
 */
api.get('/tokens/:address/bubblemap', async (c) => {
  const sql = c.var.sql;
  const token = addr(c.req.param('address'));
  const loaded = await loadSnapshot(sql, token, null);
  if (!loaded) return c.json({ error: 'not found' }, 404);
  const { snapshot } = loaded;
  const tags = tagHolders(snapshot);
  const supply = Number(circulatingSupply(snapshot));
  const nodes = snapshot.holders.slice(0, 60).map((h) => ({
    wallet: h.wallet,
    pct: supply ? (Number(h.amount) / supply) * 100 : 0,
    tags: tags[h.wallet] ?? [],
    funder: snapshot.wallets[h.wallet]?.firstFunder ?? null,
  }));
  const ids = new Set(nodes.map((n) => n.wallet));
  const edges: { a: string; b: string; kind: 'shared-funder' | 'funded' | 'transfer' }[] = [];
  const byFunder = new Map<string, string[]>();
  for (const n of nodes) {
    if (!n.funder) continue;
    if (ids.has(n.funder)) edges.push({ a: n.funder, b: n.wallet, kind: 'funded' });
    const group = byFunder.get(n.funder) ?? [];
    group.push(n.wallet);
    byFunder.set(n.funder, group);
  }
  for (const group of byFunder.values()) for (let i = 1; i < group.length; i++) edges.push({ a: group[0]!, b: group[i]!, kind: 'shared-funder' });
  const wallets = [...ids];
  const moves = await sql<{ from: string; to: string }[]>`
    select distinct "from", "to" from transfers
    where token = ${token} and "from" = any(${wallets}) and "to" = any(${wallets}) and "from" <> "to"`;
  for (const m of moves) edges.push({ a: m.from, b: m.to, kind: 'transfer' });
  const clusters = [...byFunder.entries()]
    .filter(([, w]) => w.length > 1)
    .map(([funder, w]) => ({ funder, wallets: w, pct: nodes.filter((n) => w.includes(n.wallet)).reduce((t, n) => t + n.pct, 0) }))
    .sort((a, b) => b.pct - a.pct);
  return c.json({ nodes, edges, clusters }, 200, cache(10));
});

/**
 * A wallet's PnL across every indexed venue: summary (all-time realized/unrealized, realized 24h/7d/30d,
 * volume, win rate) and positions with average cost. The summary refreshes every ~5 min.
 */
api.get('/wallets/:address/pnl', async (c) => {
  const wallet = addr(c.req.param('address'));
  if (!/^0x[0-9a-f]{40}$/.test(wallet)) return c.json({ error: 'bad address' }, 400);
  return c.json(await walletPnl(c.var.sql, wallet, page((k) => c.req.query(k))), 200, cache(10));
});

/** Cumulative realized PnL over ?range=24h|7d|30d|all (default 7d): one point per sell, for the profile chart. */
api.get('/wallets/:address/pnl/history', async (c) => {
  const wallet = addr(c.req.param('address'));
  if (!/^0x[0-9a-f]{40}$/.test(wallet)) return c.json({ error: 'bad address' }, 400);
  const range = (c.req.query('range') ?? '7d') as PnlRange;
  if (!PNL_RANGES.includes(range)) return c.json({ error: 'range is 24h, 7d, 30d or all' }, 400);
  return c.json(await walletPnlHistory(c.var.sql, wallet, range), 200, cache(10));
});

/** A wallet's buys and sells, newest first (?limit=50, max 200; ?before=<unix seconds> pages back). */
api.get('/wallets/:address/trades', async (c) => {
  const wallet = addr(c.req.param('address'));
  if (!/^0x[0-9a-f]{40}$/.test(wallet)) return c.json({ error: 'bad address' }, 400);
  const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 50) || 50, 1), 200);
  const before = Number(c.req.query('before') ?? 0) || null;
  return c.json(await walletTrades(c.var.sql, wallet, { limit, before }), 200, cache(10));
});

/**
 * What a wallet holds now (from Transfers, not trades), by $ value: amount, decimals, price, value, 24h
 * change, icon, cost basis and PnL where it traded. Paged with ?offset=&limit= (default 200, max 500).
 * Balances of tokens indexed after launch are checked against the chain in the background.
 */
api.get('/wallets/:address/holdings', async (c) => {
  const wallet = addr(c.req.param('address'));
  if (!/^0x[0-9a-f]{40}$/.test(wallet)) return c.json({ error: 'bad address' }, 400);
  const out = await walletHoldings(c.var.sql, wallet, page((k) => c.req.query(k), 200));
  if (!(await readPause(c.var.sql)).paused) c.executionCtx.waitUntil(
    (async () => {
      const sql = postgres(dbUrl(c.env), { max: 1, fetch_types: false, prepare: false });
      try { await repairBalances(sql, c.env.RPC_URL, wallet); } catch { /* best effort */ } finally { await sql.end({ timeout: 5 }); }
    })(),
  );
  return c.json(out, 200, cache(10));
});

/** One position: bought, sold, held (actual balance), cost basis, realized and unrealized PnL, plus the trades. */
api.get('/wallets/:address/positions/:token', async (c) => {
  const wallet = addr(c.req.param('address'));
  const token = addr(c.req.param('token'));
  if (!/^0x[0-9a-f]{40}$/.test(wallet) || !/^0x[0-9a-f]{40}$/.test(token)) return c.json({ error: 'bad address' }, 400);
  const out = await walletPosition(c.var.sql, wallet, token);
  if (!out) return c.json({ error: 'not found' }, 404);
  return c.json(out, 200, cache(10));
});

/** Dev page: stats plus every token from the deployer. */
api.get('/dev/:address', async (c) => {
  const sql = c.var.sql;
  const dev = addr(c.req.param('address'));
  const [stats] = await sql`select * from deployer_stats where deployer = ${dev}`;
  const tokens = await sql<{ address: string }[]>`select address from tokens where deployer = ${dev} order by created_at desc limit 100`;
  return c.json({ deployer: dev, stats: stats ?? null, tokens: await tokenSummaries(sql, { addresses: tokens.map((t) => t.address) }) }, 200, cache(10));
});

/** Search by contract, symbol or name. */
/** Robinhood's tokenized stocks with 24h change and hourly sparklines, plus memecoins priced in the featured one. */
api.get('/stocks', async (c) => c.json(await stocksList(c.var.sql), 200, cache(STOCKS_CACHE_S)));

api.get('/search', async (c) => {
  const sql = c.var.sql;
  const q = (c.req.query('q') ?? '').trim();
  if (q.length < 2) return c.json({ tokens: [] });
  // Real token first (see search.ts); tokenSummaries doesn't keep order, so restore it.
  const order = await searchTokens(sql, q);
  const cards = await tokenSummaries(sql, { addresses: order });
  const at = new Map(order.map((a, i) => [a, i]));
  cards.sort((x, y) => (at.get(String(x.address)) ?? 99) - (at.get(String(y.address)) ?? 99));
  return c.json({ tokens: cards }, 200, cache(5));
});

/**
 * Recent trades of up to 500 wallets, newest first (`{ wallets, limit?, before? }`): the home worker's "trades from
 * people you follow" reads Elysium's through this, since members and follows live only in the home database.
 * Off unless WALLET_TRADES_ENABLED=1.
 */
api.post('/wallets/trades', async (c) => {
  if (c.env.WALLET_TRADES_ENABLED !== '1') return c.json({ error: 'not found' }, 404);
  const b = (await c.req.json().catch(() => null)) as { wallets?: unknown; limit?: unknown; before?: unknown } | null;
  const wallets = Array.isArray(b?.wallets) ? b.wallets.map((w) => String(w).toLowerCase()) : null;
  if (!wallets || wallets.length > 500 || wallets.some((w) => !/^0x[0-9a-f]{40}$/.test(w))) {
    return c.json({ error: 'wallets must be up to 500 addresses' }, 422);
  }
  const limit = Math.min(Math.max(Number(b?.limit ?? 30) || 30, 1), 100);
  const before = Number(b?.before ?? 0) || null;
  return c.json({ chainId: activeChain().id, trades: await walletsTrades(c.var.sql, wallets, { limit, before }) }, 200, { 'cache-control': 'no-store' });
});

/**
 * Leaderboard aggregates from this chain's swaps for members the home worker sends (leaderboard-aggs.ts). Lets the
 * home board include Elysium trades. Off unless LEADERBOARD_AGGS_ENABLED=1.
 */
api.post('/leaderboard/aggs', async (c) => {
  if (c.env.LEADERBOARD_AGGS_ENABLED !== '1') return c.json({ error: 'not found' }, 404);
  let req;
  try {
    req = parseAggsRequest(await c.req.json().catch(() => null));
  } catch (err) {
    if (err instanceof AggsError) return c.json({ error: err.message }, 422);
    throw err;
  }
  return c.json({ chainId: activeChain().id, aggs: await cachedAggs(c.var.sql, req) }, 200, { 'cache-control': 'no-store' });
});

/** Treasury, platform fees and (after $RUSHR) buybacks, for the public Transparency page (transparency.ts). */
api.get('/transparency', async (c) => c.json(
    // Our Alchemy RPC only (the public RPC rate-limits); PUBLIC_RPC_URL stays an override for tests.
    await transparency(c.var.sql, [...[c.env.PUBLIC_RPC_URL ?? (await chainUrl(c))].filter((u): u is string => !!u)], {
      rpcUrls: [c.env.ELYSIUM_RPC_URL].filter((u): u is string => !!u),
      apiUrl: c.env.ELYSIUM_API_URL,
    }),
    200, cache(TRANSPARENCY_CACHE_S)));

/** Headline numbers for the landing page. */
api.get('/stats', async (c) => {
  const [row] = await c.var.sql`
    select (select count(*)::int from tokens) as tokens_tracked,
      (select count(*)::int from tokens where created_at > now() - interval '24 hours') as launches_24h,
      (select count(*)::int from signals) as safety_checks,
      (select count(*)::int from signals where risk_level = 'high') as flagged_high_risk,
      -- From 1-minute candles (2.5M rows), not swaps (20M+ rows, no index on time alone): counting swaps
      -- here scanned the 14 GB table on every cache miss and starved the indexer (3 Dec 2026).
      (select coalesce(sum(trades), 0)::int from candles where interval = '1m' and bucket > now() - interval '24 hours') as trades_24h`;
  // Served stale-while-revalidate by the edge cache (SWR_ROUTES in index.ts): one recompute per 5 minutes.
  return c.json(row, 200, cache(300));
});

