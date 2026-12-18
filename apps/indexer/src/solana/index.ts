import { Hono } from 'hono';
import { cors } from 'hono/cors';
import postgres, { type Sql } from 'postgres';
import { SOLANA, USDC_MINT, WSOL_MINT, isSolanaAddress, tagHolders } from '@rushr/core';
import { minuteCandles, subMinuteCandles, tokenDetail, tokenPools, tokenSnapshot, tokenStats, tokenSummaries, trenchesList, walletPnl } from '../data';
import { rankSearch, type SearchCandidate } from '../search';
import { readTrending } from '../trending';
import { solanaSnapshot } from './signals';
import { walletTrades } from '../wallet-history';
import { solanaDbUrl, solanaPoller, type SolanaEnv } from './env';

export { SolanaPoller } from './poller';

/**
 * Entry point of the Solana indexer (`wrangler … --env solana`, which sets `main` to this file).
 *
 * It shares the EVM indexers' database schema and read queries (data.ts, wallet-history.ts), but none of their
 * ingest code: no eth_getLogs poller, hydrator, backfills or EVM-only jobs are bundled here. Routes mirror the
 * EVM API's paths and shapes for what Solana has in Phase 1 (read-only trenches, token pages, wallet trades),
 * so the web can point at api-solana.rushr.trade like it points at api-elysium.rushr.trade.
 * Addresses are base58 and case-sensitive: they are validated, never lowercased.
 */

type Ctx = { Bindings: SolanaEnv; Variables: { sql: Sql } };
const app = new Hono<Ctx>();
app.use('*', cors());

const cache = (seconds: number) => ({ 'cache-control': `public, max-age=${seconds}, s-maxage=${seconds}` });
const QUOTE_SYMBOLS: Record<string, string> = { [WSOL_MINT]: 'SOL', [USDC_MINT]: 'USDC' };

/** Token cards from the shared queries, with Solana's quote symbols (the shared SQL only knows EVM quotes). */
function solanaCard<T>(card: T): T {
  const c = card as { quote?: string; quote_symbol?: string | null };
  if (c?.quote && QUOTE_SYMBOLS[c.quote]) c.quote_symbol = QUOTE_SYMBOLS[c.quote];
  return card;
}

app.get('/health', (c) => c.json({ ok: true, chain: SOLANA.slug }));

/** Admin: poller status (socket, cursor, counters). Bearer ADMIN_TOKEN; open in local dev when unset. */
app.use('/admin/*', async (c, next) => {
  if (c.env.ADMIN_TOKEN && c.req.header('authorization') !== `Bearer ${c.env.ADMIN_TOKEN}`) return c.json({ error: 'unauthorized' }, 401);
  await next();
});
app.get('/admin/poller', async (c) => c.json(await solanaPoller(c.env).status()));
app.post('/admin/poller/start', async (c) => {
  await solanaPoller(c.env).start();
  return c.json(await solanaPoller(c.env).status());
});
/** Admin: what each SOL/USD source answers from Cloudflare (solana/rpc.ts solUsd). */
app.get('/admin/sol-usd', async (c) => {
  const urls = {
    pyth: `${c.env.PYTH_HERMES_URL ?? 'https://hermes.pyth.network'}/v2/updates/price/latest?ids[]=ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d&parsed=true`,
    coinbase: 'https://api.coinbase.com/v2/prices/SOL-USD/spot',
    kraken: 'https://api.kraken.com/0/public/Ticker?pair=SOLUSD',
  };
  const out: Record<string, unknown> = {};
  for (const [k, u] of Object.entries(urls)) {
    try {
      const r = await fetch(u);
      out[k] = { status: r.status, body: (await r.text()).slice(0, 160) };
    } catch (e) {
      out[k] = { error: String(e) };
    }
  }
  return c.json(out);
});
app.post('/admin/poller/stop', async (c) => {
  await solanaPoller(c.env).stop();
  return c.json({ stopped: true });
});

// Short-lived connections per request, as in the EVM API.
app.use('*', async (c, next) => {
  const sql = postgres(solanaDbUrl(c.env), { max: 2, fetch_types: false, prepare: false });
  c.set('sql', sql);
  try {
    await next();
  } finally {
    c.executionCtx.waitUntil(sql.end({ timeout: 5 }));
  }
});

app.get('/chain', async (c) => {
  const [r] = await c.var.sql<{ value: { usd: number }; updated_at: Date }[]>`select value, updated_at from indexer_state where key = 'eth_usd'`;
  return c.json(
    { id: SOLANA.id, slug: SOLANA.slug, name: SOLANA.name, kind: SOLANA.kind, native: { symbol: SOLANA.nativeSymbol, usd: r?.value.usd ?? null, at: r?.updated_at ?? null } },
    200,
    cache(30),
  );
});

app.get('/tokens', async (c) => {
  const q = (k: string) => c.req.query(k);
  const column = q('column') ?? 'new';
  const tokens = await trenchesList(c.var.sql, {
    column,
    limit: Math.min(Number(q('limit') ?? 50), 100),
    minMcap: Number(q('minMcap') ?? 0),
    maxMcap: Number(q('maxMcap') ?? 1e15),
    maxAgeMin: Number(q('maxAgeMin') ?? 7 * 24 * 60),
    minHolders: Number(q('minHolders') ?? 0),
    launchpad: q('launchpad') ?? null,
    hideHighRisk: q('hideHighRisk') === '1',
    showSpam: q('showSpam') === '1',
    showPlain: true, // no plain-pool launches on Solana yet: every token comes from a launchpad
    showDust: q('dust') === '1',
  });
  return c.json({ column, tokens: tokens.map(solanaCard) }, 200, cache(2));
});

/** 1h volume leaders, kept by the poller (solana/trending.ts). */
app.get('/tokens/trending', async (c) => {
  const { at, rows } = await readTrending(c.var.sql);
  const cards = await tokenSummaries(c.var.sql, { addresses: rows.map((r) => r.token) });
  const byAddr = new Map(cards.map((t) => [t.address as string, t]));
  // The EVM featured tokens aren't on Solana, so they drop out here (no card).
  const tokens = rows.flatMap((r) => {
    const card = byAddr.get(r.token);
    return card ? [{ ...solanaCard(card), trend: { volume1h: r.volume1h, trades1h: r.trades1h, calls1h: r.calls1h, featured: false } }] : [];
  });
  return c.json({ updatedAt: at, tokens }, 200, cache(30));
});

/**
 * Search by mint address or exact ticker. Unlike the EVM search there's no name or prefix match: a substring
 * search over millions of pump.fun launches has no index to use (tokens_lower_symbol_idx covers exact tickers).
 */
app.get('/search', async (c) => {
  const q = (c.req.query('q') ?? '').trim().replace(/^\$/, '');
  if (q.length < 2) return c.json({ tokens: [] });
  const sql = c.var.sql;
  const rows = await sql<SearchCandidate[]>`
    select t.address, t.symbol, t.name, t.status, t.holders, 0 as airdropped,
      (s.data->>'spam')::bool as spam, (s.data->>'copycat')::bool as copycat,
      t.liquidity_usd::float8 as liquidity_usd, t.volume_24h_usd::float8 as volume_24h_usd
    from tokens t left join signals s on s.token = t.address
    where ${isSolanaAddress(q) ? sql`t.address = ${q}` : sql`lower(t.symbol) = lower(${q})`}
    order by t.holders desc limit 200`;
  const order = rankSearch(rows, q).map((r) => r.address);
  const cards = await tokenSummaries(sql, { addresses: order });
  const at = new Map(order.map((a, i) => [a, i]));
  cards.sort((x, y) => (at.get(String(x.address)) ?? 99) - (at.get(String(y.address)) ?? 99));
  return c.json({ tokens: cards.map(solanaCard) }, 200, cache(5));
});

/** Rejects anything that isn't a base58 32-byte key before a route touches the database. */
app.use('/tokens/:address/*', async (c, next) => {
  if (!isSolanaAddress(c.req.param('address') ?? '')) return c.json({ error: 'bad address' }, 400);
  await next();
});

app.get('/tokens/:address', async (c) => {
  const token = c.req.param('address');
  if (!isSolanaAddress(token)) return c.json({ error: 'bad address' }, 400);
  const detail = await tokenDetail(c.var.sql, token);
  // No on-demand hydration on Solana yet: tokens are indexed from launch (Phase 1, follow head).
  if (!detail) return c.json({ error: 'not found' }, 404);
  return c.json(solanaCard(detail), 200, cache(2));
});

app.get('/tokens/:address/trades', async (c) => {
  const token = c.req.param('address');
  if (!isSolanaAddress(token)) return c.json({ error: 'bad address' }, 400);
  const limit = Math.min(Number(c.req.query('limit') ?? 100), 500);
  const rows = await c.var.sql`
    select tx, log_index, time, trader, side, token_amount, quote, quote_amount,
      price_usd::float8 as price_usd, usd::float8 as usd
    from swaps where token = ${token}
    order by time desc, block desc, log_index desc limit ${limit}`;
  return c.json({ trades: rows }, 200, cache(1));
});

app.get('/tokens/:address/candles', async (c) => {
  const token = c.req.param('address');
  if (!isSolanaAddress(token)) return c.json({ error: 'bad address' }, 400);
  const iv = c.req.query('interval') ?? '1m';
  const maxHours = ['1h', '4h', '1d'].includes(iv) ? 24 * 730 : 24 * 7;
  const hours = Math.min(Number(c.req.query('hours') ?? 24) || 24, maxHours);
  const sub: Record<string, number> = { '1s': 1, '15s': 15, '30s': 30 };
  if (sub[iv]) {
    const minutes = Math.min(Number(c.req.query('minutes') ?? (iv === '1s' ? 60 : 360)), 24 * 60);
    return c.json({ candles: await subMinuteCandles(c.var.sql, token, sub[iv], minutes) }, 200, cache(1));
  }
  const intervals: Record<string, string> = { '1m': '1 minute', '5m': '5 minutes', '15m': '15 minutes', '1h': '1 hour', '4h': '4 hours', '1d': '1 day' };
  return c.json({ candles: await minuteCandles(c.var.sql, token, intervals[iv] ?? '1 minute', hours) }, 200, cache(2));
});

/**
 * Holders with tags, largest first, in the EVM route's shape. On Solana they're trade-based (bought minus sold per
 * wallet; see solana/signals.ts), so `source: 'trades'` tells the web to label them as such. No pools or burns are
 * listed: the bonding curve and PumpSwap pools never appear as traders.
 */
app.get('/tokens/:address/holders', async (c) => {
  const snapshot = await solanaSnapshot(c.var.sql, c.req.param('address'));
  if (!snapshot) return c.json({ error: 'not found' }, 404);
  const tags = tagHolders(snapshot);
  const supply = Number(snapshot.totalSupply);
  const holders = snapshot.holders.map((h) => ({
    wallet: h.wallet,
    amount: h.amount.toString(),
    tags: (tags[h.wallet] ?? []) as string[],
    excluded: false,
    funder: null,
    pct: supply ? (Number(h.amount) / supply) * 100 : 0,
  }));
  return c.json({ holders, total: snapshot.holderCount, source: 'trades' }, 200, cache(5));
});

app.get('/tokens/:address/stats', async (c) => {
  const token = c.req.param('address');
  return c.json((await tokenStats(c.var.sql, [token])).get(token), 200, cache(2));
});

app.get('/tokens/:address/pools', async (c) => {
  // No RPC: pump curve and PumpSwap liquidity isn't measured yet (liquidity_usd stays null).
  const pools = await tokenPools(c.var.sql, null, c.req.param('address'));
  if (!pools) return c.json({ error: 'not found' }, 404);
  return c.json({ pools }, 200, cache(30));
});

app.get('/tokens/:address/signals', async (c) => {
  const [row] = await c.var.sql`select data, risk_level, verdict, updated_at from signals where token = ${c.req.param('address')}`;
  return row ? c.json(row, 200, cache(5)) : c.json({ error: 'not found' }, 404);
});

/** The realtime `token:` snapshot shape, for server rendering (Solana has no live socket yet: clients poll). */
app.get('/tokens/:address/snapshot', async (c) => {
  const snap = await tokenSnapshot(c.var.sql, null, c.req.param('address'));
  if (!snap) return c.json({ error: 'not found' }, 404);
  return c.json({ ...snap, card: solanaCard(snap.card), state: 'live', source: 'index' }, 200, cache(2));
});

/** A creator's record and launches. */
app.get('/dev/:address', async (c) => {
  const dev = c.req.param('address');
  if (!isSolanaAddress(dev)) return c.json({ error: 'bad address' }, 400);
  const sql = c.var.sql;
  const [stats] = await sql`select * from deployer_stats where deployer = ${dev}`;
  const tokens = await sql<{ address: string }[]>`select address from tokens where deployer = ${dev} order by created_at desc limit 100`;
  return c.json({ deployer: dev, stats: stats ?? null, tokens: (await tokenSummaries(sql, { addresses: tokens.map((t) => t.address) })).map(solanaCard) }, 200, cache(10));
});

app.get('/wallets/:address/trades', async (c) => {
  const wallet = c.req.param('address');
  if (!isSolanaAddress(wallet)) return c.json({ error: 'bad address' }, 400);
  const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 50) || 50, 1), 200);
  const before = Number(c.req.query('before') ?? 0) || null;
  return c.json(await walletTrades(c.var.sql, wallet, { limit, before }), 200, cache(10));
});

app.get('/wallets/:address/pnl', async (c) => {
  const wallet = c.req.param('address');
  if (!isSolanaAddress(wallet)) return c.json({ error: 'bad address' }, 400);
  const offset = Math.max(Number(c.req.query('offset') ?? 0) || 0, 0);
  const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 100) || 100, 1), 500);
  return c.json(await walletPnl(c.var.sql, wallet, { offset, limit }), 200, cache(10));
});

app.notFound((c) => c.json({ error: { code: 'not_on_this_chain', message: `Not available on ${SOLANA.name} yet.` } }, 404));

export default {
  fetch: app.fetch,
  // The cron keeps the poller's alarm loop alive (it does nothing unless SOLANA_INGEST=1).
  async scheduled(_event, env) {
    await solanaPoller(env).start();
  },
} satisfies ExportedHandler<SolanaEnv>;
