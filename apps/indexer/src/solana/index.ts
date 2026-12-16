import { Hono } from 'hono';
import { cors } from 'hono/cors';
import postgres, { type Sql } from 'postgres';
import { SOLANA, USDC_MINT, WSOL_MINT, isSolanaAddress } from '@rushr/core';
import { minuteCandles, subMinuteCandles, tokenDetail, trenchesList, walletPnl } from '../data';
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
