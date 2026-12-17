import { Hono } from 'hono';
import { refreshRaetoRecords } from './agents/raeto';
import { pollFomo, refreshTokenTheses } from './fomo';
import { refilter, setHidden, sweepTrending, xOn, xUsage } from './xcalls';
import { complianceTick, lastCompliance } from './xcompliance';
import { readTrending, refreshTrending } from './trending';
import { applyQHooks, applyQHooksMarkets, fetchQHooksLaunches, fetchQHooksMarkets } from './qhooks-sync';
import { LAUNCHPADS } from '@rushr/core';
import { cors } from 'hono/cors';
import postgres from 'postgres';
import { dbUrl, gapJob, holderHistory, poolHistory, positionsJob, poller as pollerOf, type Env, type EnrichMessage, useChain } from './env';
import { liftfunOn, refreshWalletPnl } from './data';
import { checkGraduations, updateCurveProgress } from './curves';
import { Rpc } from './rpc';
import { isContractCode } from '@rushr/core';
import { ensureFunding, recomputeSignals } from './signals';
import { resolveMetadata } from './metadata';
import { api, tokenSummaries } from './api';
import { GATEWAY_COUNT, gateway } from './gateway';
import { v1, adminV1 } from './agents/app';
import { LLMS_TXT } from '@rushr/agents/llms-txt';
import { CONFIRM_DELAYS_S, confirmTrade, sweepStuckTrades, trades } from './ledger';
import { cashback } from './cashback';
import { x402 } from './x402';
import { PAUSED_REQUEUE_S, isPaused, readPause, writePause } from './pause';
import { pendingSupply, pendingSupplyCount, refreshSupply } from './supply';
import { reattributeSwaps } from './attribution';
import { freezeSeason } from './agents/board';
import type { AgentsEnv } from './agents/env';
import { updateMontraProgress } from './montra';
import { outlierTokens, repriceToken } from './reprice';
import { Pipeline } from './pipeline';

export { ChainPoller } from './poller';
export { LiveFeed } from './feed';
export { Backfiller } from './backfill';
export { Gateway } from './gateway';
export { TokenHydrator, RpcBudget } from './hydrator';
import { hydrator } from './hydrator';
import { applyLiftGraduations, liftGraduated, syncLiftProgress } from './liftfun';

/** Follow-up delays for launch metadata that wasn't loadable on the first try. */
const METADATA_RETRY_S = [10, 60, 300, 1800];

const app = new Hono<{ Bindings: Env }>();
// Every request runs on this deployment's chain (CHAIN_ID).
app.use('*', async (c, next) => {
  const chain = useChain(c.env);
  // Features this chain doesn't have answer 404 instead of running Robinhood Chain logic (trading, cashback,
  // x402 settlement, stocks, the treasury page). Read-only chains keep market data, tokens and the trenches.
  const path = c.req.path;
  const off =
    // (/v1/trades is the ledger, home API only; /v1/trade/* is the agent trade API, gated by AGENT_TRADE_ENABLED.)
    (!chain.features.trading && /^\/(v1\/(trades|me\/(trades|cashback|referrals))(\/|$)|transparency(\/|$))/.test(path)) ||
    (!chain.features.x402 && /^\/(x402|\.well-known\/x402)(\/|$)/.test(path)) ||
    (!chain.features.stocks && /^\/stocks(\/|$)/.test(path));
  if (off) return c.json({ error: { code: 'not_on_this_chain', message: `Not available on ${chain.name}.` } }, 404);
  await next();
});
app.use('*', cors());

app.get('/health', async (c) => {
  // Paused: answer from the database alone (no eth_blockNumber, no poller wake-up).
  const pdb = postgres(dbUrl(c.env), { max: 1, fetch_types: false, prepare: false });
  try {
    const pause = await readPause(pdb, { fresh: true });
    if (pause.paused) {
      const [cur] = await pdb<{ value: { block: string } }[]>`select value from indexer_state where key = 'cursor'`;
      return c.json({ ok: true, paused: true, pausedAt: pause.pausedAt, reason: pause.reason, cursor: cur?.value.block ?? null, running: false });
    }
  } finally {
    c.executionCtx.waitUntil(pdb.end({ timeout: 5 }));
  }
  const head = await fetch(c.env.RPC_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
  }).then((r) => r.json<{ result?: string }>());
  const poller = pollerOf(c.env);
  let status: Awaited<ReturnType<typeof poller.status>>;
  try {
    status = await poller.status();
  } catch (err) {
    const e = err as Record<string, unknown>;
    return c.json({ ok: false, error: String(err), details: { ...e, message: e?.message, remote: e?.remote, retryable: e?.retryable, overloaded: e?.overloaded } }, 503);
  }
  const chainHead = head.result ? Number(head.result) : null;
  return c.json({
    ok: true,
    paused: false,
    chainHead,
    cursor: status.cursor,
    lagBlocks: chainHead && status.cursor ? chainHead - Number(status.cursor) : null,
    running: status.running,
    live: status.live,
    last: status.last,
    attempt: status.attempt,
    stage: status.stage,
    alarmAt: status.alarmAt,
    lastError: status.lastError,
    previousError: status.previousError,
  });
});

// Admin routes need `Authorization: Bearer <ADMIN_TOKEN>`. Without the secret set (local dev)
// they only answer on localhost.
app.use('/admin/*', async (c, next) => {
  const token = c.env.ADMIN_TOKEN;
  if (!token) {
    const host = new URL(c.req.url).hostname;
    if (host === 'localhost' || host === '127.0.0.1') return next();
    return c.json({ error: 'admin disabled' }, 403);
  }
  const given = c.req.header('authorization')?.replace(/^Bearer /, '') ?? '';
  const a = new TextEncoder().encode(given);
  const b = new TextEncoder().encode(token);
  let diff = a.length ^ b.length;
  for (let i = 0; i < b.length; i++) diff |= (a[i] ?? 0) ^ b[i]!;
  if (diff !== 0) return c.json({ error: 'unauthorized' }, 401);
  return next();
});

// The off switch (pause.ts, scripts/indexer-switch.sh). pause: store the flag, stop the poller and close its
// Alchemy socket. resume: clear the flag and start the poller from its cursor (catch-up is capped in poller.ts).
// Queue delivery is paused and resumed by the script with wrangler; the consumers also hold messages back.
/** X calls usage today: posts and users read, searches, dollars spent against the daily cap. */
app.get('/admin/x/usage', async (c) => {
  const sql = postgres(dbUrl(c.env), { max: 1, fetch_types: false, prepare: false });
  try {
    return c.json({ ...(await xUsage(sql, c.env)), compliance: await lastCompliance(sql) });
  } finally {
    c.executionCtx.waitUntil(sql.end({ timeout: 5 }));
  }
});

/** Hide or unhide one X post (by its X id) everywhere it shows. */
app.post('/admin/x/posts/:id/:action{hide|unhide}', async (c) => {
  const id = c.req.param('id');
  if (!/^\d{1,25}$/.test(id)) return c.json({ error: 'bad post id' }, 422);
  const sql = postgres(dbUrl(c.env), { max: 1, fetch_types: false, prepare: false });
  try {
    const changed = await setHidden(sql, id, c.req.param('action') === 'hide');
    return c.json({ id, action: c.req.param('action'), changed });
  } finally {
    c.executionCtx.waitUntil(sql.end({ timeout: 5 }));
  }
});

/** Re-run the scam filter over stored X posts that are still shown. */
app.post('/admin/x/refilter', async (c) => {
  const sql = postgres(dbUrl(c.env), { max: 1, fetch_types: false, prepare: false });
  try {
    return c.json(await refilter(sql));
  } finally {
    c.executionCtx.waitUntil(sql.end({ timeout: 5 }));
  }
});

/** Run one X compliance step now (xcompliance.ts); ?force=1 starts a new job even if the last is under a day old. */
app.post('/admin/x/compliance', async (c) => {
  const sql = postgres(dbUrl(c.env), { max: 1, fetch_types: false, prepare: false });
  try {
    return c.json(await complianceTick(sql, c.env, { force: c.req.query('force') === '1' }));
  } finally {
    c.executionCtx.waitUntil(sql.end({ timeout: 5 }));
  }
});

app.get('/admin/indexer/state', async (c) => {
  const sql = postgres(dbUrl(c.env), { max: 1, fetch_types: false, prepare: false });
  try {
    const flag = await readPause(sql, { fresh: true });
    const [cur] = await sql<{ value: { block: string }; updated_at: Date }[]>`select value, updated_at from indexer_state where key = 'cursor'`;
    const poller = await pollerOf(c.env).status().catch((err) => ({ error: String(err) }));
    return c.json({ ...flag, cursor: cur?.value.block ?? null, cursorAt: cur?.updated_at ?? null, poller });
  } finally {
    await sql.end({ timeout: 5 });
  }
});
app.post('/admin/indexer/:action{pause|resume}', async (c) => {
  const pause = c.req.param('action') === 'pause';
  const sql = postgres(dbUrl(c.env), { max: 1, fetch_types: false, prepare: false });
  try {
    const state = await writePause(sql, pause, pause ? (c.req.query('reason') ?? null) : null);
    if (pause) await pollerOf(c.env).pause();
    else await pollerOf(c.env).resume();
    console.log(`indexer ${pause ? 'paused' : 'resumed'}`);
    return c.json({ ...state, poller: await pollerOf(c.env).status().catch((err) => ({ error: String(err) })) });
  } finally {
    await sql.end({ timeout: 5 });
  }
});

// The retired US-placed poller: stop it so only the Asia-Pacific one indexes.
app.post('/admin/poller-legacy/stop', async (c) => {
  await c.env.CHAIN_POLLER.get(c.env.CHAIN_POLLER.idFromName('main')).stop();
  return c.json({ stopped: true });
});

// Jump to live (an outage too long to catch up on): the poller moves to the chain head and the skipped blocks
// are filled by the gap backfill (swaps, launches, transfers of tokens in the gap, then positions). The season
// freeze waits until the gap is filled. GET /admin/gap shows progress.
app.post('/admin/poller/jump', async (c) => {
  if (await isPaused(c.env)) return c.json({ error: 'indexer is paused: POST /admin/indexer/resume' }, 409);
  try {
    const gap = await pollerOf(c.env).jump();
    const job = await gapJob(c.env).start(Number(gap.from), { to: BigInt(gap.to), gap: { fromTime: gap.fromTime } });
    return c.json({ gap, job });
  } catch (err) {
    return c.json({ error: String(err instanceof Error ? err.message : err) }, 409);
  }
});
app.get('/admin/gap', async (c) => c.json(await gapJob(c.env).status()));
app.post('/admin/gap/:action{start|stop}', async (c) => {
  const job = gapJob(c.env);
  if (c.req.param('action') === 'stop') return c.json(await job.stop());
  // Resume after a stop or error (an unfinished job continues from its cursor). Never starts a new one: that
  // would be a full-history backfill from block 0. New gaps come from /admin/poller/jump.
  const s = await job.status();
  if (!s || s.phase === 'done' || !s.gap) return c.json({ error: 'no unfinished gap backfill' }, 409);
  return c.json(await job.start(Number(s.start)));
});

// Dev controls for the poller.
app.post('/admin/poller/:action', async (c) => {
  const poller = pollerOf(c.env);
  if (c.req.param('action') === 'start') {
    if (await isPaused(c.env)) return c.json({ error: 'indexer is paused: POST /admin/indexer/resume' }, 409);
    await poller.start();
  }
  else if (c.req.param('action') === 'stop') await poller.stop();
  else if (c.req.param('action') === 'restart') {
    // After a deploy: make the running poller instance pick up the new code (alarm and cursor are kept).
    await poller.restart().catch(() => undefined);
    return c.json({ restarted: true });
  }
  else if (c.req.param('action') === 'backfill-launches') return c.json({ tokens: await poller.backfillLaunches() });
  else return c.json({ error: 'unknown action' }, 400);
  return c.json(await poller.status());
});

// Dev: queue a signal recompute for every tracked token.
app.post('/admin/signals/all', async (c) => {
  const sql = postgres(dbUrl(c.env), { max: 1, fetch_types: false, prepare: false });
  try {
    // ?tokens=a,b (max 10): recompute now and return the new signals (spot checks after a rule change).
    const now = (c.req.query('tokens') ?? '').split(',').map((t) => t.trim().toLowerCase()).filter(Boolean).slice(0, 10);
    if (now.length) {
      const rpc = new Rpc(c.env.RPC_URL);
      const out: Record<string, unknown> = {};
      for (const t of now) out[t] = await recomputeSignals(sql, rpc, t);
      return c.json(out);
    }
    // ?active: only tokens traded in the last 24h (the ones on cards), missing or oldest signals first.
    // ?flagged&days=N: tokens of the last N days flagged farm or serial dev, newest first, recomputed even if
    // fresh (after a rule change that can only clear those flags).
    const flagged = c.req.query('flagged') !== undefined;
    const days = Math.min(Number(c.req.query('days') ?? 7), 30);
    const rows = flagged
      ? await sql<{ address: string }[]>`
          select t.address from tokens t join signals g on g.token = t.address
          where t.created_at > now() - ${days} * interval '1 day'
            and ((g.data->'dev'->>'farm')::bool or (g.data->'dev'->>'serialLauncher')::bool)
          order by t.created_at desc`
      : c.req.query('active') !== undefined
        ? await sql<{ address: string }[]>`
            select t.address from tokens t left join signals g on g.token = t.address
            where t.volume_24h_usd > 0 order by g.updated_at nulls first`
        : await sql<{ address: string }[]>`select address from tokens`;
    for (let i = 0; i < rows.length; i += 100) {
      await c.env.ENRICH_QUEUE.sendBatch(rows.slice(i, i + 100).map((r) => ({ body: { kind: 'token-signals' as const, token: r.address, force: flagged } })));
    }
    return c.json({ queued: rows.length });
  } finally {
    await sql.end({ timeout: 5 });
  }
});

// Full-history backfill: start | stop | status | reset. `start?from=<block>` (default 0) resumes if one is in progress.
app.post('/admin/backfill/:action', async (c) => {
  const job = c.env.BACKFILLER.get(c.env.BACKFILLER.idFromName('main'));
  const action = c.req.param('action');
  if (action === 'start') return c.json(await job.start(Number(c.req.query('from') ?? 0)));
  if (action === 'stop') return c.json(await job.stop());
  if (action === 'reset') return c.json(await job.reset());
  return c.json({ error: 'unknown action' }, 400);
});
app.get('/admin/backfill', async (c) => {
  const job = c.env.BACKFILLER.get(c.env.BACKFILLER.idFromName('main'));
  return c.json(await job.status());
});

// Pool-history backfill (last 48h of swaps of newly discovered pools). POST ?token=<address> queues all its pools.
app.get('/admin/pools', async (c) => c.json(await poolHistory(c.env).poolStatus()));
app.post('/admin/pools/keys', async (c) => {
  await poolHistory(c.env).fillKeys();
  return c.json({ started: true });
});
app.post('/admin/pools/backfill', async (c) => {
  const token = c.req.query('token')?.toLowerCase();
  if (!token) return c.json({ error: 'token required' }, 400);
  const sql = postgres(dbUrl(c.env), { max: 1, fetch_types: false, prepare: false });
  try {
    const rows = await sql<{ id: string }[]>`select id from pools where token = ${token}`;
    await poolHistory(c.env).enqueuePools(rows.map((r) => r.id));
    return c.json({ queued: rows.length });
  } finally {
    await sql.end({ timeout: 5 });
  }
});

// PONS curves: recompute every curve's progress from its own threshold, then confirm graduations.
// lift.fun graduations (its API decides them; see liftfun.ts): adopt graduated tokens we don't track yet,
// then mark them migrated at lift.fun's graduation time. Re-run after hydration finishes to mark the adopted ones.
app.post('/admin/liftfun/graduations', async (c) => {
  if (!liftfunOn(c.env)) return c.json({ error: 'lift.fun sync is off (LIFTFUN_ENABLED)' }, 409);
  const sql = postgres(dbUrl(c.env), { max: 1, fetch_types: false, prepare: false });
  try {
    const grads = await liftGraduated();
    const known = new Set((await sql<{ address: string }[]>`select address from tokens where address = any(${grads.map((g) => g.token)})`).map((r) => r.address));
    const adopting: Record<string, string> = {};
    for (const g of grads.filter((x) => !known.has(x.token))) {
      adopting[g.token] = (await hydrator(c.env, g.token).hydrate(g.token).catch((e) => ({ state: `error: ${e}` }))).state;
    }
    const marked = await applyLiftGraduations(sql, grads);
    return c.json({ graduated: grads.map((g) => ({ token: g.token, graduated_at: g.migratedAt })), tracked: known.size, adopting, marked });
  } finally {
    await sql.end({ timeout: 5 });
  }
});

// lift.fun bonding progress now: tokens traded in the last ?window= minutes (default 30), at most ?max= (default 25).
app.post('/admin/liftfun/progress', async (c) => {
  if (!liftfunOn(c.env)) return c.json({ error: 'lift.fun sync is off (LIFTFUN_ENABLED)' }, 409);
  const sql = postgres(dbUrl(c.env), { max: 1, fetch_types: false, prepare: false });
  try {
    return c.json(await syncLiftProgress(sql, Math.min(Number(c.req.query('max') ?? 25), 100), Number(c.req.query('window') ?? 30)));
  } finally {
    await sql.end({ timeout: 5 });
  }
});

// Re-read totalSupply() at a known block (one eth_call per token) and reprice caps on it.
// ?tokens=a,b,c for specific tokens, else the next `limit` pending ones (supply_block null and active, see
// pendingSupply). Dry run unless ?write=1: the reply lists every change either way.
app.post('/admin/tokens/supply', async (c) => {
  const sql = postgres(dbUrl(c.env), { max: 1, fetch_types: false, prepare: false });
  try {
    if ((await readPause(sql, { fresh: true })).paused) return c.json({ error: 'indexer is paused' }, 409);
    const write = c.req.query('write') === '1';
    const listed = (c.req.query('tokens') ?? '').split(',').map((t) => t.trim().toLowerCase()).filter((t) => /^0x[0-9a-f]{40}$/.test(t));
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 100), 1), 500);
    const tokens = listed.length ? listed.slice(0, 500) : await pendingSupply(sql, { limit });
    const changes = await refreshSupply(sql, new Rpc(c.env.RPC_URL), tokens, { dryRun: !write });
    const changed = changes.filter((x) => x.before !== x.after);
    return c.json({
      write, asked: tokens.length, read: changes.length, changed: changed.length,
      pending: listed.length ? null : await pendingSupplyCount(sql),
      changes: changed.slice(0, 200),
    });
  } finally {
    await sql.end({ timeout: 5 });
  }
});

/**
 * Re-price tokens' stored swaps with the current outlier guard and repair their 1m candles, ATH and price
 * (reprice.ts). ?tokens=a,b,c, or ?scan=1 for tokens whose stored prices the guard now rejects (swaps of the
 * last ?days=, default 14, at most ?limit=, default 20). Dry run unless ?write=1: the reply lists each
 * token's swaps priced/unpriced, candles changed, and the 1m high and ATH before and after.
 * ?scan=1&list=1 only lists the flagged tokens (up to ?limit=, max 2000), to repair via ?tokens= in batches:
 * the scan is a heuristic and keeps listing tokens that are already repaired (repricing them is a no-op).
 */
app.post('/admin/tokens/reprice', async (c) => {
  const sql = postgres(dbUrl(c.env), { max: 1, fetch_types: false, prepare: false });
  try {
    if ((await readPause(sql, { fresh: true })).paused) return c.json({ error: 'indexer is paused' }, 409);
    const write = c.req.query('write') === '1';
    const days = Math.min(Math.max(Number(c.req.query('days') ?? 14), 1), 90);
    if (c.req.query('scan') === '1' && c.req.query('list') === '1') {
      const all = await outlierTokens(sql, days, Math.min(Math.max(Number(c.req.query('limit') ?? 2000), 1), 2000));
      return c.json({ count: all.length, tokens: all.map((t) => t.token), scanned: all });
    }
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 20), 1), 100);
    const listed = (c.req.query('tokens') ?? '').split(',').map((t) => t.trim().toLowerCase()).filter((t) => /^0x[0-9a-f]{40}$/.test(t));
    const scanned = !listed.length && c.req.query('scan') === '1'
      ? await outlierTokens(sql, days, limit)
      : [];
    const tokens = listed.length ? listed.slice(0, limit) : scanned.map((t) => t.token);
    const results = [];
    for (const token of tokens) results.push(await repriceToken(sql, token, { write }));
    return c.json({ write, scanned: scanned.length ? scanned : undefined, results: results.filter(Boolean) });
  } finally {
    await sql.end({ timeout: 5 });
  }
});

/**
 * Re-credit router-credited swaps to the wallet that traded (attribution.ts), newest first, `limit` per
 * call. Dry run unless write=1; with write=1 the affected wallets' positions are rebuilt too. Continue
 * with before=<next.block>:<next.logIndex> until next is null.
 */
app.post('/admin/swaps/reattribute', async (c) => {
  const sql = postgres(dbUrl(c.env), { max: 1, fetch_types: false, prepare: false });
  try {
    if ((await readPause(sql, { fresh: true })).paused) return c.json({ error: 'indexer is paused' }, 409);
    const write = c.req.query('write') === '1';
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 1000), 1), 5000);
    const [b, li] = (c.req.query('before') ?? '').split(':');
    const before = b && /^\d+$/.test(b) ? { block: b, logIndex: Number(li ?? 0) } : null;
    const r = await reattributeSwaps(sql, { limit, before, write });
    const recomputed = write && r.pairs.length ? await new Pipeline(sql, new Rpc(c.env.RPC_URL), { historical: true }).recomputePositions(r.pairs) : 0;
    return c.json({ write, ...r, pairs: r.pairs.length, recomputed });
  } finally {
    await sql.end({ timeout: 5 });
  }
});

app.post('/admin/curves/refresh', async (c) => {
  const sql = postgres(dbUrl(c.env), { max: 1, fetch_types: false, prepare: false });
  try {
    const rpc = new Rpc(c.env.RPC_URL);
    const updated = await updateCurveProgress(sql, rpc);
    const graduated = await checkGraduations(sql, rpc);
    return c.json({ updated, graduated });
  } finally {
    await sql.end({ timeout: 5 });
  }
});

// Wallet positions: rebuild from all swaps (once, after migration 0006), then live keeps them current.
app.post('/admin/positions/rebuild', async (c) => c.json(await positionsJob(c.env).rebuildPositions()));
app.get('/admin/positions', async (c) => c.json(await positionsJob(c.env).positionsStatus()));
app.post('/admin/positions/stop', async (c) => c.json(await positionsJob(c.env).stopPositions()));
// Recompute positions that disagree with their swaps (and, with ?since=<block>, every pair traded after it).
app.post('/admin/positions/reconcile', async (c) =>
  c.json(await positionsJob(c.env).reconcilePositions(c.req.query('since') ?? undefined, Number(c.req.query('max') ?? 2000), c.req.query('after') ?? undefined)));
app.post('/admin/wallet-pnl/refresh', async (c) => {
  const sql = postgres(dbUrl(c.env), { max: 1, fetch_types: false, prepare: false });
  try {
    const r = await refreshWalletPnl(sql);
    return c.json({ wallets: r.count });
  } finally {
    await sql.end({ timeout: 5 });
  }
});

// Full-history holder backfill. POST ?tokens=a,b,c, or ?top=N for the N tracked tokens with the most 24h volume.
app.get('/admin/holders', async (c) => c.json(await holderHistory(c.env).holderStatus()));
// Re-check wallets cached as contracts before EIP-7702 EOAs were told apart (any code counted then).
// Pages by address: POST ?after=<last address>&max=500 until next is null. One eth_getCode per wallet.
app.post('/admin/wallets/recheck-code', async (c) => {
  const sql = postgres(dbUrl(c.env), { max: 1, fetch_types: false, prepare: false });
  try {
    const max = Math.min(Number(c.req.query('max') ?? 500), 1000);
    const after = (c.req.query('after') ?? '').toLowerCase();
    const rows = await sql<{ address: string }[]>`
      select address from wallets where is_contract and address > ${after} order by address limit ${max}`;
    const rpc = new Rpc(c.env.RPC_URL);
    let people = 0;
    for (let i = 0; i < rows.length; i += 100) {
      const chunk = rows.slice(i, i + 100);
      const codes = await rpc.batch<string>(chunk.map((r) => ({ method: 'eth_getCode', params: [r.address, 'latest'] })));
      const flip = chunk.filter((_, j) => isContractCode(codes[j]) === false).map((r) => r.address);
      if (flip.length) await sql`update wallets set is_contract = false where address = any(${flip})`;
      people += flip.length;
    }
    return c.json({ checked: rows.length, nowPeople: people, next: rows.length === max ? rows.at(-1)!.address : null });
  } finally {
    await sql.end({ timeout: 5 });
  }
});

app.post('/admin/holders/backfill', async (c) => {
  let tokens = (c.req.query('tokens') ?? '').split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
  const top = Number(c.req.query('top') ?? 0);
  if (top > 0) {
    const sql = postgres(dbUrl(c.env), { max: 1, fetch_types: false, prepare: false });
    try {
      const rows = await sql<{ address: string }[]>`select address from tokens order by volume_24h_usd desc nulls last limit ${Math.min(top, 200)}`;
      tokens = [...tokens, ...rows.map((r) => r.address)];
    } finally {
      await sql.end({ timeout: 5 });
    }
  }
  if (!tokens.length) return c.json({ error: 'tokens or top required' }, 400);
  await holderHistory(c.env).enqueueHolders(tokens);
  return c.json({ queued: tokens.length });
});

// Dev: resolve icon and socials for every token that hasn't been tried yet.
app.post('/admin/metadata/all', async (c) => {
  const sql = postgres(dbUrl(c.env), { max: 1, fetch_types: false, prepare: false });
  try {
    // ?missing=1 also retries tokens that were checked but still have no icon (e.g. a DexScreener profile appeared since).
    const missing = c.req.query('missing') === '1';
    // ?full=1: re-read launchpad metadata too (not just DexScreener), e.g. after the resolver learned new sources.
    const full = c.req.query('full') === '1';
    const hours = Number(c.req.query('hours') ?? 0);
    const rows = await sql<{ address: string; tried: boolean }[]>`
      select address, metadata_at is not null as tried from tokens
      where (metadata_at is null ${missing ? sql`or image_url is null` : sql``})
        ${hours > 0 ? sql`and created_at > now() - make_interval(hours => ${hours})` : sql``}
      order by holders desc`;
    for (let i = 0; i < rows.length; i += 100) {
      await c.env.METADATA_QUEUE.sendBatch(
        rows.slice(i, i + 100).map((r) => ({ body: { kind: 'token-metadata' as const, token: r.address, dexOnly: r.tried && !full } })),
      );
    }
    return c.json({ queued: rows.length });
  } finally {
    await sql.end({ timeout: 5 });
  }
});

// Public reads: serve from the edge cache for as long as each route's s-maxage allows (1-30s),
// so a burst of page loads costs one database round instead of one each.
//
// - A hit goes out with the route's own cache-control. Served as is, a cached copy reached browsers with
//   the zone's 4-hour browser TTL (max-age=14400), so a browser could keep showing an old PnL or board.
// - Slow routes (the leaderboard takes ~6 s to compute) are stale-while-revalidate: past s-maxage the last
//   copy is still served at once, for up to STALE_SECONDS, while one background request recomputes it.
const CC_HEADER = 'x-rushr-cc';
const FRESH_UNTIL = 'x-rushr-fresh-until';
const REVALIDATE = 'x-rushr-revalidate';
/**
 * Per isolate: only this worker's own background refresh may skip the cache (a client can't force a
 * recompute). Made on first use: Workers don't allow random values at global scope.
 */
let revalidateToken: string | undefined;
const ownToken = () => (revalidateToken ??= crypto.randomUUID());
const STALE_SECONDS = 600;
const SWR_ROUTES = [/^\/v1\/leaderboard\b/, /^\/v1\/members\/[^/]+$/, /^\/v1\/events\//, /^\/stats$/];
/** URLs this isolate is already refreshing, so a burst of stale hits starts one recompute. */
const refreshing = new Set<string>();

app.use('*', async (c, next) => {
  if (c.req.method !== 'GET' || c.req.path === '/ws' || c.req.path === '/health') return next();
  const cache = caches.default;
  const key = new Request(c.req.url);
  const revalidating = c.req.header(REVALIDATE) === ownToken();
  if (!revalidating) {
    const hit = await cache.match(key);
    if (hit) {
      const res = new Response(hit.body, hit);
      const own = hit.headers.get(CC_HEADER);
      if (own) res.headers.set('cache-control', own);
      const freshUntil = Number(hit.headers.get(FRESH_UNTIL) ?? 0);
      res.headers.delete(CC_HEADER);
      res.headers.delete(FRESH_UNTIL);
      if (freshUntil && Date.now() > freshUntil && !refreshing.has(c.req.url)) {
        refreshing.add(c.req.url);
        const again = new Request(c.req.url, { headers: { [REVALIDATE]: ownToken() } });
        c.executionCtx.waitUntil(
          Promise.resolve(app.fetch(again, c.env, c.executionCtx)).catch(() => undefined).finally(() => refreshing.delete(c.req.url)),
        );
      }
      return res;
    }
  }
  await next();
  const cc = c.res.headers.get('cache-control') ?? '';
  const sMaxAge = Number(/s-maxage=(\d+)/.exec(cc)?.[1] ?? 0);
  if (c.res.status !== 200 || !sMaxAge) return;
  const stored = c.res.clone();
  const headers = new Headers(stored.headers);
  headers.set(CC_HEADER, cc);
  if (SWR_ROUTES.some((r) => r.test(c.req.path))) {
    headers.set(FRESH_UNTIL, String(Date.now() + sMaxAge * 1000));
    headers.set('cache-control', `public, s-maxage=${sMaxAge + STALE_SECONDS}`);
  }
  c.executionCtx.waitUntil(cache.put(key, new Response(stored.body, { status: 200, headers })));
});

// Trade ledger routes run inside /v1 (its auth, limits, errors). Hono copies routes on route(), so
// they must be added before /v1 is mounted.
v1.route('/', trades);
v1.route('/', cashback);
// Members, social, leaderboard and agents. Off unless AGENTS_ENABLED=1; after the edge
// cache so public /v1 responses with s-maxage are cached; authenticated ones are private, no-store.
app.route('/v1', v1);
// Agents' admin endpoints, behind the /admin/* ADMIN_TOKEN check above.
app.route('/admin/agents', adminV1);

// x402 paid data (x402.ts): before the free API so /x402/* is matched here first.
app.route('/', x402);
app.route('/', api);

/** Agent instructions (packages/agents/llms.txt), also served at rushr.trade/llms.txt. */
app.get('/llms.txt', (c) => c.body(LLMS_TXT, 200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=300, s-maxage=300' }));

/** Unknown /v1 routes answer in the /v1 error shape (Hono uses the parent's not-found for mounted apps). */
app.notFound((c) =>
  c.req.path.startsWith('/v1/')
    ? c.json({ error: { code: 'not_found', message: 'No such endpoint.', docs: 'https://rushr.trade/llms.txt' } }, 404)
    : c.text('404 Not Found', 404),
);

app.get('/ws', (c) => {
  // v2 (docs/realtime.md): snapshot + sequenced deltas, spread over the gateways. v1: the original feed.
  if (c.req.query('v') === '2') {
    // Auth hook: an API key in Sec-WebSocket-Protocol ("rushr.v2, key.<key>") will be validated here and
    // passed on as the principal. Not enforced yet: everyone is anonymous with public topics.
    const principal = { kind: 'anon', id: null, scopes: [] as string[] };
    const k = Math.floor(Math.random() * GATEWAY_COUNT);
    const headers = new Headers(c.req.raw.headers);
    headers.set('x-gateway-index', String(k));
    headers.set('x-principal', JSON.stringify(principal));
    return gateway(c.env, k).fetch(new Request(c.req.raw, { headers }));
  }
  const feed = c.env.LIVE_FEED.get(c.env.LIVE_FEED.idFromName('global'));
  return feed.fetch(c.req.raw);
});

export default {
  fetch: app.fetch,
  // Cron keeps the poller alive in case its alarm chain ever stops.
  async scheduled(event, env) {
    // Jobs for features this chain doesn't have (PONS, Rushr trading, QHooks...) are skipped below.
    const chain = useChain(env);
    // Switched off (pause.ts): no poller wake-up and no jobs, RPC or not. They pick up again on resume.
    if (await isPaused(env)) return;
    await pollerOf(env).start();
    // Every 5 minutes: confirm PONS graduations near the threshold (events can be missed or new).
    if (chain.features.ponsTax && new Date(event.scheduledTime).getUTCMinutes() % 5 === 1) {
      const sql = postgres(dbUrl(env), { max: 1, fetch_types: false, prepare: false });
      try {
        const done = await checkGraduations(sql, new Rpc(env.RPC_URL));
        if (done.length) console.log(`graduated: ${done.join(', ')}`);
      } catch (err) {
        console.error('graduation check failed', err);
      } finally {
        await sql.end({ timeout: 5 });
      }
    }
    // lift.fun (only with LIFTFUN_ENABLED=1): bonding progress of traded tokens every 2 minutes; graduations every 10.
    const minute = new Date(event.scheduledTime).getUTCMinutes();
    if (chain.features.liftfun && liftfunOn(env) && minute % 2 === 0) {
      const sql = postgres(dbUrl(env), { max: 1, fetch_types: false, prepare: false });
      try {
        const r = await syncLiftProgress(sql);
        if (minute % 10 === 0) r.graduated.push(...(await applyLiftGraduations(sql, await liftGraduated())));
        if (r.graduated.length) console.log(`lift.fun graduated: ${r.graduated.join(', ')}`);
      } catch (err) {
        console.error('lift.fun sync failed', err);
      } finally {
        await sql.end({ timeout: 5 });
      }
    }
    // Every 5 minutes: read the supply of up to 100 active tokens that predate supply tracking (supply.ts);
    // a newly migrated or newly busy old token is picked up here. One eth_call each, and the list drains.
    if (minute % 5 === 3) {
      const sql = postgres(dbUrl(env), { max: 1, fetch_types: false, prepare: false });
      try {
        const changes = await refreshSupply(sql, new Rpc(env.RPC_URL), await pendingSupply(sql, { limit: 100, days: 1 }));
        const moved = changes.filter((x) => x.before !== x.after);
        if (moved.length) console.log(`supply: ${changes.length} read, ${moved.length} changed (${moved.slice(0, 5).map((x) => x.symbol).join(', ')})`);
      } catch (err) {
        console.error('supply refresh failed', err);
      } finally {
        await sql.end({ timeout: 5 });
      }
    }
    // Every 2 minutes: trade-ledger rows whose confirmation job never ran (backstop for the queue).
    if (chain.features.trading && new Date(event.scheduledTime).getUTCMinutes() % 2 === 0) {
      const sql = postgres(dbUrl(env), { max: 1, fetch_types: false, prepare: false });
      try {
        const swept = await sweepStuckTrades(sql, env);
        if (swept.length) console.log(`trade ledger sweep: ${swept.map((s) => `${s.tx.slice(0, 10)} ${s.result}`).join(', ')}`);
      } catch (err) {
        console.error('trade ledger sweep failed', err);
      } finally {
        await sql.end({ timeout: 5 });
      }
    }
    // Every 5 minutes (home leaderboard only): freeze a season that has ended and has no final standings yet, so its
    // board and prizes stop moving the moment it closes. A board missing Elysium refuses to freeze; it retries here.
    if ((env as AgentsEnv).LEADERBOARD_ENABLED === '1' && new Date(event.scheduledTime).getUTCMinutes() % 5 === 3) {
      const sql = postgres(dbUrl(env), { max: 1, fetch_types: false, prepare: false });
      try {
        const due = await sql<{ id: string; ends_at: Date }[]>`
          select s.id, s.ends_at from seasons s
          where s.ends_at <= now() and s.ends_at > now() - interval '30 days'
            and not exists (select 1 from season_standings st where st.season_id = s.id)`;
        if (due.length) {
          // Only once this chain is indexed past the season's end: a lagging indexer would freeze a board missing the
          // last trades (13 Dec 2026: Robinhood was 3.5 days behind the day before Season 0 closed). Until then, retry.
          const [cur] = await sql<{ value: { block: string } }[]>`select value from indexer_state where key = 'cursor'`;
          // After a jump to live (Poller.jump) the cursor is at head but the skipped blocks are still being filled.
          const [gap] = await sql<{ value: { from: string; to: string } }[]>`select value from indexer_state where key = 'gap'`;
          if (gap) console.log(`seasons ${due.map((d) => d.id).join(', ')} ended; waiting to freeze until the gap backfill (${gap.value.from}-${gap.value.to}) is done`);
          const block = cur && !gap ? await new Rpc(env.RPC_URL).call<{ timestamp: string } | null>('eth_getBlockByNumber', [`0x${BigInt(cur.value.block).toString(16)}`, false]) : null;
          const indexedTo = block ? Number(BigInt(block.timestamp)) * 1000 : 0;
          for (const { id, ends_at } of due) {
            if (indexedTo < ends_at.getTime() + 2 * 60_000) {
              console.log(`season ${id} ended; waiting to freeze until indexed past ${ends_at.toISOString()} (indexed to ${new Date(indexedTo).toISOString()})`);
              continue;
            }
            console.log('season frozen', JSON.stringify(await freezeSeason(sql, id, env as AgentsEnv)));
          }
        }
      } catch (err) {
        console.error('season freeze failed', err);
      } finally {
        await sql.end({ timeout: 5 });
      }
    }
    // Every 15 minutes: wallet PnL summaries (once positions exist). Every 5 was nearly back to back once the
    // rebuild took over 4 minutes, and its reads starved the indexer (16 Dec 2026).
    if (new Date(event.scheduledTime).getUTCMinutes() % 15 === 2) {
      const sql = postgres(dbUrl(env), { max: 1, fetch_types: false, prepare: false });
      try {
        const [ready] = await sql`select 1 from indexer_state where key = 'positions_from'`;
        if (ready) await refreshWalletPnl(sql);
      } catch (err) {
        console.error('wallet pnl refresh failed', err);
      } finally {
        await sql.end({ timeout: 5 });
      }
    }
    // Every 15 minutes: recompute positions that drifted (history inserted out of order by backfills).
    if (new Date(event.scheduledTime).getUTCMinutes() % 15 === 9) {
      try {
        await positionsJob(env).reconcilePositions(undefined, 500, undefined, 30);
      } catch (err) {
        console.error('positions reconcile failed', err);
      }
    }
    // Every 15 minutes: holder backfill for tokens that matter (>= 50 holders or >= $10K 24h volume)
    // whose Transfer history we don't have from the start (discovered mid-life, history too big then).
    if (new Date(event.scheduledTime).getUTCMinutes() % 15 === 5) {
      const sql = postgres(dbUrl(env), { max: 1, fetch_types: false, prepare: false });
      try {
        const rows = await sql<{ address: string }[]>`
          select t.address from tokens t
          where (t.holders >= 50 or t.volume_24h_usd >= 10000)
            and not exists (select 1 from indexer_state i where i.key = 'holders:' || t.address)
            and coalesce((select min(x.block) from transfers x where x.token = t.address), 0) > t.created_block + 100
          order by t.volume_24h_usd desc nulls last limit 20`;
        if (rows.length) await holderHistory(env).enqueueHolders(rows.map((r) => r.address));
      } finally {
        await sql.end({ timeout: 5 });
      }
    }
    // Every minute on chains with Montra: bonding progress from the market cap in the native token (Montra has
    // no curve contract to read; its hook graduates a pool at ~690 HYPE of market cap, see core chain/elysium.ts).
    if (chain.launchpads.some((l) => l.id === 'montra')) {
      const sql = postgres(dbUrl(env), { max: 1, fetch_types: false, prepare: false });
      try {
        await updateMontraProgress(sql);
      } catch (err) {
        console.error('montra progress failed', err);
      } finally {
        await sql.end({ timeout: 5 });
      }
    }
    // Every 2 minutes: Trending (last hour's volume per token, trending.ts).
    if (minute % 2 === 1) {
      const sql = postgres(dbUrl(env), { max: 1, fetch_types: false, prepare: false });
      try {
        await refreshTrending(sql);
      } catch (err) {
        console.error('trending refresh failed', err);
      } finally {
        await sql.end({ timeout: 5 });
      }
    }
    // X calls (xcalls.ts): every 30 minutes, search X for the top trending tokens (each at most every 30 minutes,
    // only new posts, stops at the daily cap). Featured tokens are skipped unless they trend.
    if (chain.features.trading && xOn(env) && minute % 30 === 7) {
      const sql = postgres(dbUrl(env), { max: 1, fetch_types: false, prepare: false });
      try {
        const { rows } = await readTrending(sql);
        const r = await sweepTrending(sql, env, rows.filter((x) => !x.featured || x.volume1h > 0).map((x) => x.token));
        if (r.searched) console.log(`x calls: ${r.searched} tokens searched, ${r.added} new posts`);
      } catch (err) {
        console.error('x sweep failed', err);
      } finally {
        await sql.end({ timeout: 5 });
      }
    }
    // X compliance (xcompliance.ts), hourly: finish the open job, or start the day's job (deleted, protected or
    // edited posts are removed or refreshed).
    if (chain.features.trading && xOn(env) && minute === 37) {
      const sql = postgres(dbUrl(env), { max: 1, fetch_types: false, prepare: false });
      try {
        const r = await complianceTick(sql, env);
        if (r.step === 'failed') console.error('x compliance', r);
        else if (r.step !== 'idle') console.log('x compliance', r);
      } catch (err) {
        console.error('x compliance failed', err);
      } finally {
        await sql.end({ timeout: 5 });
      }
    }
    // FOMO theses and big trades (fomo.ts), every FOMO_POLL_MINUTES (default 2) when FOMOAPI_KEY is set.
    const fomoEvery = Math.max(1, Number(env.FOMO_POLL_MINUTES) || 2);
    if (chain.features.fomo && env.FOMOAPI_KEY && minute % fomoEvery === 0) {
      const sql = postgres(dbUrl(env), { max: 1, fetch_types: false, prepare: false });
      try {
        const added = await pollFomo(sql, env.FOMOAPI_KEY);
        if (added) console.log(`fomo: ${added} new`);
      } catch (err) {
        console.error('fomo poll failed', err);
      }
      try {
        // Once a day per token: theses the alerts feed leaves out (posted without a new trade).
        const theses = await refreshTokenTheses(sql, env.FOMOAPI_KEY);
        if (theses) console.log(`fomo theses: ${theses} new`);
      } catch (err) {
        console.error('fomo theses refresh failed', err);
      } finally {
        await sql.end({ timeout: 5 });
      }
    }
    // Every 5 minutes: QHooks launches' bonding progress and tags (qhooks-sync.ts).
    if (chain.features.qhooks && env.QHOOKS_SYNC !== '0' && minute % 5 === 4) {
      const sql = postgres(dbUrl(env), { max: 1, fetch_types: false, prepare: false });
      try {
        const r = await applyQHooks(sql, await fetchQHooksLaunches(), LAUNCHPADS.find((l) => l.id === 'qhooks')?.hooks ?? []);
        if (r.changed) console.log(`qhooks: ${r.changed} tokens updated`);
        if (r.newHooks.length) console.warn(`qhooks: launches use hooks not in the registry yet: ${r.newHooks.join(', ')}`);
        // Every launch type (auction launches aren't in list_launches): tag by token, index the ones we lack.
        const m = await applyQHooksMarkets(sql, await fetchQHooksMarkets());
        if (m.changed) console.log(`qhooks markets: ${m.changed} tokens tagged`);
        for (const t of m.missing.slice(0, 5)) await hydrator(env, t).hydrate(t).catch((e: unknown) => console.warn(`qhooks: hydrate ${t} failed`, e));
      } catch (err) {
        console.error('qhooks sync failed', err);
      } finally {
        await sql.end({ timeout: 5 });
      }
    }
    // Every 15 minutes: re-read linked Raeto account records (raeto.ts), so "On record" follows Raeto.
    if (chain.features.trading && minute % 15 === 11) {
      const sql = postgres(dbUrl(env), { max: 1, fetch_types: false, prepare: false });
      try {
        const changed = await refreshRaetoRecords(sql);
        if (changed) console.log(`raeto records: ${changed} changed status`);
      } catch (err) {
        console.error('raeto record refresh failed', err);
      } finally {
        await sql.end({ timeout: 5 });
      }
    }
    // Every 15 minutes: retry metadata for active tokens that still have no icon, and any never tried.
    if (new Date(event.scheduledTime).getUTCMinutes() % 15 === 0) {
      const sql = postgres(dbUrl(env), { max: 1, fetch_types: false, prepare: false });
      try {
        const rows = await sql<{ address: string; tried: boolean }[]>`
          select address, metadata_at is not null as tried from tokens
          where metadata_at is null
             or (image_url is null and metadata_at < now() - interval '6 hours' and (holders >= 20 or volume_24h_usd >= 1000))
          order by holders desc limit 200`;
        for (let i = 0; i < rows.length; i += 100) {
          await env.METADATA_QUEUE.sendBatch(
            rows.slice(i, i + 100).map((r) => ({ body: { kind: 'token-metadata' as const, token: r.address, dexOnly: r.tried } })),
          );
        }
      } finally {
        await sql.end({ timeout: 5 });
      }
    }
  },
  // Recompute safety signals for tokens the poller saw trading (deduped within the batch).
  async queue(batch, env) {
    useChain(env);
    // Workers allow 6 simultaneous outgoing connections per invocation, and Hyperdrive stalls when the
    // client pipelines queries on a busy connection: so 2 connections and never more than 2 queries at once.
    const sql = postgres(dbUrl(env), { max: 2, fetch_types: false, prepare: false });
    // Switched off (pause.ts): put every message back for later, without calling RPC. Re-sent rather than
    // retried, so a long pause doesn't use up max_retries (delivery is normally paused by the script too).
    if (await isPaused(env, sql)) {
      try {
        const q = batch.queue === 'rushr-metadata' ? env.METADATA_QUEUE : env.ENRICH_QUEUE;
        for (let i = 0; i < batch.messages.length; i += 100) {
          await q.sendBatch(batch.messages.slice(i, i + 100).map((m) => ({ body: m.body, delaySeconds: PAUSED_REQUEUE_S })));
        }
        batch.ackAll();
      } catch (err) {
        console.error('paused requeue failed', err);
        batch.retryAll({ delaySeconds: PAUSED_REQUEUE_S });
      } finally {
        await sql.end({ timeout: 5 });
      }
      return;
    }
    const rpc = new Rpc(env.RPC_URL);
    const done = new Set<string>();
    // Tokens whose card changed (signals or metadata), pushed to open terminals at the end.
    const refreshed = new Set<string>();
    try {
      // Metadata lookups are mostly network waits (RPC + launchpad CDNs), so run them 8 at a time.
      const metadata = batch.messages.filter((m) => m.body.kind === 'token-metadata');
      for (let i = 0; i < metadata.length; i += 2) {
        await Promise.all(
          metadata.slice(i, i + 2).map(async (msg) => {
            const { token, dexOnly, attempt = 0 } = msg.body as { token: string; dexOnly?: boolean; attempt?: number };
            try {
              const r = await resolveMetadata(sql, rpc, token, { dexOnly });
              refreshed.add(token);
              // Metadata that isn't loadable yet (IPFS still propagating, CDN upload lagging the tx):
              // look again soon rather than at the 15-minute sweep.
              if (r.retry && attempt < METADATA_RETRY_S.length) {
                await env.METADATA_QUEUE.send({ kind: 'token-metadata', token, attempt: attempt + 1 }, { delaySeconds: METADATA_RETRY_S[attempt]! });
              }
              msg.ack();
            } catch (err) {
              console.error('metadata failed', token, err);
              msg.retry({ delaySeconds: 30 });
            }
          }),
        );
      }
      // Wallet funding (e.g. members signing up, sent by the Agents API): first funder + is_contract.
      const funding = batch.messages.filter((m) => m.body.kind === 'wallet-funding');
      if (funding.length) {
        try {
          await ensureFunding(sql, rpc, funding.map((m) => (m.body as { wallet: string }).wallet.toLowerCase()));
          for (const m of funding) m.ack();
        } catch (err) {
          console.error('wallet funding failed', err);
          for (const m of funding) m.retry({ delaySeconds: 30 });
        }
      }
      // Trade ledger confirmations (receipt, our decoded swap, the treasury's fee from a call trace).
      for (const msg of batch.messages) {
        if (msg.body.kind !== 'trade-confirm') continue;
        const { tx, attempt = 0 } = msg.body;
        try {
          const final = attempt >= CONFIRM_DELAYS_S.length - 1;
          const r = await confirmTrade(sql, env, tx, final);
          // Past the last delay, rows still 'submitted' are left to the 2-minute sweep (e.g. after a pause,
          // until the poller has caught up with the trade's block).
          if (r === 'retry' && attempt + 1 < CONFIRM_DELAYS_S.length) {
            await env.ENRICH_QUEUE.send({ kind: 'trade-confirm', tx, attempt: attempt + 1 }, { delaySeconds: CONFIRM_DELAYS_S[attempt + 1] });
          }
          msg.ack();
        } catch (err) {
          console.error('trade confirm failed', tx, err);
          msg.retry({ delaySeconds: 30 });
        }
      }
      // Signals are re-queued on every trade (debounced 15s), so busy older tokens would swamp the queue.
      // Skip tokens whose signals are fresh enough for their age: young tokens change fast, old ones don't.
      const wanted = [...new Set(batch.messages.filter((m) => m.body.kind === 'token-signals').map((m) => (m.body as { token: string }).token))];
      const fresh = new Set(
        wanted.length
          ? (
              await sql<{ token: string }[]>`
                select g.token from signals g join tokens t on t.address = g.token
                where g.token = any(${wanted})
                  and g.updated_at > now() - case
                    when t.created_at > now() - interval '1 hour' then interval '15 seconds'
                    when t.created_at > now() - interval '24 hours' then interval '2 minutes'
                    else interval '10 minutes' end`
            ).map((r) => r.token)
          : [],
      );
      for (const msg of batch.messages) {
        const body = msg.body;
        if (body.kind === 'token-metadata' || body.kind === 'wallet-funding' || body.kind === 'trade-confirm') continue;
        if (body.kind !== 'token-signals' || done.has(body.token) || (fresh.has(body.token) && !body.force)) {
          msg.ack();
          continue;
        }
        try {
          const s = await recomputeSignals(sql, rpc, body.token);
          done.add(body.token);
          refreshed.add(body.token);
          if (s?.risk === 'high') console.log(`signals ${body.token}: ${s.verdict}`);
          msg.ack();
        } catch (err) {
          console.error('signals failed', body.token, err);
          msg.retry({ delaySeconds: 10 });
        }
      }
      // Push refreshed risk badges to open terminals.
      if (refreshed.size) {
        const cards = await tokenSummaries(sql, { addresses: [...refreshed] });
        const feed = env.LIVE_FEED.get(env.LIVE_FEED.idFromName('global'));
        await pollerOf(env).publishCards(cards).catch((err) => console.error('v2 card publish failed', err));
        await feed.publish(cards.flatMap((card) => [
          { topic: 'trenches', type: 'token' as const, data: card },
          { topic: `token:${card.address}`, type: 'token' as const, data: card },
        ]));
      }
    } finally {
      await sql.end({ timeout: 5 });
    }
  },
} satisfies ExportedHandler<Env, EnrichMessage>;
