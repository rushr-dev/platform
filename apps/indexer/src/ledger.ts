// Trade ledger (Swap stream's request): every trade placed through Rushr is recorded from the chain,
// with the platform fee the treasury actually received and the referrer's accrual. Clients only tell
// us the tx hash; amounts never come from the client.
//
//   POST /v1/trades                  { txHash, chainId: 4663 | 99901, source: { kind, id? }, feeTxHash? }  → 202 { id, status }
//
// Elysium (99901) trades are recorded here too, by the home worker: one ledger, one cashback and referral book for the
// whole community. They're read from Elysium's RPC (ELYSIUM_RPC_URL); their fees go to Elysium's treasury in HYPE.
// Elysium's swaps are in its own database, so the token, side and pool come from the receipt itself.
//
// Curve trades (a PONS token still on its bonding curve, traded on the curve directly) pay the fee in a
// second transaction: a plain ETH transfer to the treasury at the trade's nonce + 1. The client posts
// the same trade again with `feeTxHash` once it is sent; until the schema has a column for it, the hash
// is kept in `flags` as `fee_tx:<hash>`. A curve trade whose fee transfer never arrives (or doesn't
// check out) is confirmed with `fee_missed` and fee 0.
//
// Pair trades (a PONS curve priced in another token, e.g. AMC priced in ANT) are two transactions: a
// Universal Router swap ETH <-> pair token, which carries the fee in ETH like any Uniswap route, and the
// curve call pair token <-> token. `txHash` is the swap; the client marks the row `pairRoute: true` and
// adds `curveTxHash` once the curve leg is sent (flags `pair_route`, `curve_tx:<hash>`). The row records
// the curve token with the fee audited on the swap. If the curve leg never lands, the row records the
// pair token the trader bought or sold, flagged `pair_leg_only`.
//   GET  /v1/me/trades?before=&limit= the member's trades, newest first
//   GET  /v1/me/referrals/accrued     confirmed fees and accruals of trades the member referred, per fee token
//   (cashback, accrued here per trade, is served and claimed in cashback.ts)
//
// Mounted inside Agents' /v1 app, so auth (Privy humans, agent API keys with scope 'trade'), rate limits
// and error format are theirs. Confirmation runs on the enrich queue ('trade-confirm').
import { Hono } from 'hono';
import type { Sql } from 'postgres';
import { auditCurveFee, cashbackOf, curveFillFromLogs, DEFAULT_TRADE_CONFIG, QHOOKS_FEE_ROUTER, feeCommands, effectiveFeeBps, holderDiscountBps, pairCurveFillFromLogs, tradeChainOf, tradeConfigFor, treasuriesOf, type FeeTxInfo, type PairCurveFill } from '@rushr/trade';
import { NATIVE_ETH } from '@rushr/core';
import { fail, limit, requireMember, PRIVATE, type Ctx } from './agents/http';
import { referralFor } from './agents/referrals';
import type { Env } from './env';
import { Rpc } from './rpc';

const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
/** Uniswap v4 PoolManager Swap(bytes32 id, address sender, int128, int128, uint160, uint128, int24, uint24). */
const V4_SWAP_TOPIC = '0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f';
/** Robinhood Chain: where this worker's own swaps, PONS curves, QHooks and $RUSHR live. */
const HOME_CHAIN_ID = 4663;
const ELYSIUM_CHAIN_ID = 99901;
/** Chains whose trades this ledger records. */
export const LEDGER_CHAINS = [HOME_CHAIN_ID, ELYSIUM_CHAIN_ID] as const;
const CHAIN_NAMES: Record<number, string> = { [HOME_CHAIN_ID]: 'Robinhood Chain', [ELYSIUM_CHAIN_ID]: 'Elysium' };

/** The RPC for a ledger chain, or null when this worker can't read it (Elysium without ELYSIUM_RPC_URL). */
export function ledgerRpcUrl(env: Env, chainId: number): string | null {
  if (chainId === HOME_CHAIN_ID) return env.RPC_URL;
  if (chainId === ELYSIUM_CHAIN_ID) return env.ELYSIUM_RPC_URL ?? null;
  return null;
}
const TX = /^0x[0-9a-f]{64}$/;
/** Confirmation retries: the receipt, then our own indexing of the swap (a few seconds behind). */
export const CONFIRM_DELAYS_S = [3, 5, 10, 20, 30, 60, 120, 300];

export const trades = new Hono<Ctx>();

trades.post('/trades', async (c) => {
  const m = requireMember(c, { scope: 'trade' });
  await limit(c, 'write');
  const b = (c.var.body ?? {}) as { txHash?: unknown; chainId?: unknown; source?: { kind?: unknown; id?: unknown }; feeTxHash?: unknown; curveTxHash?: unknown; pairRoute?: unknown };
  const txHash = typeof b.txHash === 'string' ? b.txHash.toLowerCase() : '';
  if (!TX.test(txHash)) throw fail(400, 'bad_tx_hash', 'txHash must be a 32-byte hex hash.');
  const feeTxHash = b.feeTxHash == null ? null : typeof b.feeTxHash === 'string' ? b.feeTxHash.toLowerCase() : '';
  if (feeTxHash !== null && (!TX.test(feeTxHash) || feeTxHash === txHash)) throw fail(400, 'bad_fee_tx_hash', 'feeTxHash must be a 32-byte hex hash of another transaction.');
  const curveTxHash = b.curveTxHash == null ? null : typeof b.curveTxHash === 'string' ? b.curveTxHash.toLowerCase() : '';
  if (curveTxHash !== null && (!TX.test(curveTxHash) || curveTxHash === txHash)) throw fail(400, 'bad_curve_tx_hash', 'curveTxHash must be a 32-byte hex hash of another transaction.');
  if (feeTxHash && curveTxHash) throw fail(400, 'bad_curve_tx_hash', 'A trade has a feeTxHash (curve fee transfer) or a curveTxHash (pair trade), not both.');
  const pairRoute = b.pairRoute === true || curveTxHash !== null;
  // chainId defaults to Robinhood Chain for clients from before Elysium.
  const chainId = b.chainId === undefined ? HOME_CHAIN_ID : b.chainId;
  const rpcUrl = typeof chainId === 'number' ? ledgerRpcUrl(c.env, chainId) : null;
  if (!rpcUrl) throw fail(400, 'bad_chain', 'Supported chains: Robinhood Chain (4663) and Elysium (99901).');
  const chainName = CHAIN_NAMES[chainId as number]!;
  if (chainId !== HOME_CHAIN_ID && (feeTxHash || curveTxHash || pairRoute)) throw fail(400, 'bad_chain', `Curve and pair trades are Robinhood Chain only.`);
  const kind = b.source?.kind ?? (m.kind === 'agent' ? 'agent' : 'web');
  if (kind !== 'web' && kind !== 'agent' && kind !== 'api') throw fail(400, 'bad_source', 'source.kind must be web, agent or api.');
  const sourceId = typeof b.source?.id === 'string' ? b.source.id.slice(0, 100) : null;
  // A tx hash has the same shape as a private key. Store it only once the chain confirms it is a
  // transaction (sent or pending): a key pasted here by mistake never matches one and is never written.
  const rpc = new Rpc(rpcUrl);
  const lookup = (h: string) => rpc.call<{ from: string } | null>('eth_getTransactionByHash', [h]).catch(() => null);
  const [onChain, feeOnChain, curveOnChain] = await Promise.all([lookup(txHash), feeTxHash ? lookup(feeTxHash) : null, curveTxHash ? lookup(curveTxHash) : null]);
  if (!onChain) throw fail(404, 'tx_not_found', `No transaction with this hash on ${chainName} (yet). Send it after the wallet broadcasts it.`);
  if (onChain.from.toLowerCase() !== m.wallet) throw fail(403, 'not_your_tx', "This transaction wasn't sent from your wallet.");
  if (feeTxHash && !feeOnChain) throw fail(404, 'tx_not_found', 'No transaction with the fee hash on Robinhood Chain (yet).');
  if (feeTxHash && feeOnChain!.from.toLowerCase() !== m.wallet) throw fail(403, 'not_your_tx', "The fee transaction wasn't sent from your wallet.");
  if (curveTxHash && !curveOnChain) throw fail(404, 'tx_not_found', 'No transaction with the curve hash on Robinhood Chain (yet).');
  if (curveTxHash && curveOnChain!.from.toLowerCase() !== m.wallet) throw fail(403, 'not_your_tx', "The curve transaction wasn't sent from your wallet.");
  const sql = c.var.sql;
  const id = crypto.randomUUID();
  const [row] = await sql<{ id: string; status: string; trader: string }[]>`
    insert into trades_ledger (id, chain_id, status, tx_hash, ts, trader, source_kind, source_id, flags)
    values (${id}, ${chainId as number}, 'submitted', ${txHash}, now(), ${m.wallet}, ${kind}, ${sourceId}, ${pairRoute ? ['pair_route'] : []})
    on conflict (tx_hash) do update set tx_hash = excluded.tx_hash
    returning id, status, trader`;
  if (row!.trader !== m.wallet) throw fail(409, 'tx_claimed', 'This transaction is already recorded for another member.');
  let status = row!.status;
  if (feeTxHash) {
    // First fee hash wins (the confirmation checks it is the transfer at the next nonce). A trade
    // already confirmed without it is confirmed again.
    const [u] = await sql<{ status: string; reconfirm: boolean }[]>`
      update trades_ledger set flags = array_append(array_remove(flags, 'fee_missed'), ${`fee_tx:${feeTxHash}`}),
        status = case when status = 'confirmed' then 'submitted' else status end, updated_at = now()
      where id = ${row!.id} and not exists (select 1 from unnest(flags) f where f like 'fee_tx:%')
      returning status, (${row!.status} = 'confirmed') as reconfirm`;
    if (u) status = u.status;
    // The fee transfer is what a curve trade's confirmation waits for: confirm now, whatever happened
    // to the job queued with the trade (confirming twice is harmless). The cron sweep is the backstop.
    if (u && row!.id !== id) await c.env.ENRICH_QUEUE.send({ kind: 'trade-confirm', tx: txHash }, { delaySeconds: CONFIRM_DELAYS_S[0] });
  }
  if (curveTxHash) {
    // Same rules as the fee hash: the first curve hash wins, and a confirmed row is confirmed again with it.
    const [u] = await sql<{ status: string }[]>`
      update trades_ledger set flags = array_append(array_remove(array_remove(flags, 'pair_leg_only'), 'pair_route'), 'pair_route') || ${[`curve_tx:${curveTxHash}`]}::text[],
        status = case when status = 'confirmed' then 'submitted' else status end, updated_at = now()
      where id = ${row!.id} and not exists (select 1 from unnest(flags) f where f like 'curve_tx:%' or f like 'fee_tx:%')
      returning status`;
    if (u) status = u.status;
    if (u && row!.id !== id) await c.env.ENRICH_QUEUE.send({ kind: 'trade-confirm', tx: txHash }, { delaySeconds: CONFIRM_DELAYS_S[0] });
  } else if (pairRoute && row!.id !== id) {
    await sql`update trades_ledger set flags = array_append(flags, 'pair_route'), updated_at = now() where id = ${row!.id} and not ('pair_route' = any(flags))`;
  }
  if (row!.id === id) await c.env.ENRICH_QUEUE.send({ kind: 'trade-confirm', tx: txHash }, { delaySeconds: CONFIRM_DELAYS_S[0] });
  return c.json({ id: row!.id, status }, 202, PRIVATE);
});

trades.get('/me/trades', async (c) => {
  const m = requireMember(c);
  await limit(c, 'read');
  const before = c.req.query('before') ? new Date(Number(c.req.query('before')) * 1000) : new Date(Date.now() + 60_000);
  const n = Math.min(Math.max(Number(c.req.query('limit') ?? 50) || 50, 1), 200);
  const rows = await c.var.sql`
    select id, status, chain_id, tx_hash, block_number::text, extract(epoch from ts)::int as ts, trader, source_kind, source_id, side, token,
      quote_asset, venue, pool_id, router, amount_in::text, amount_out::text, fee_token, base_fee_bps, fee_bps::float8, fee_amount::text,
      referrer, referral_code, referral_discount::text, referrer_share_bps, referrer_accrual::text, cashback_share_bps, cashback_accrual::text, flags
    from trades_ledger where trader = ${m.wallet} and ts < ${before} order by ts desc limit ${n}`;
  return c.json({ trades: rows }, 200, PRIVATE);
});

trades.get('/me/referrals/accrued', async (c) => {
  const m = requireMember(c);
  await limit(c, 'read');
  const rows = await c.var.sql`
    select fee_token, count(*)::int as trades, coalesce(sum(fee_amount), 0)::text as confirmed_fee_amount,
      coalesce(sum(referrer_accrual), 0)::text as referrer_accrual
    from trades_ledger where referrer = ${m.wallet} and status = 'confirmed' group by fee_token`;
  return c.json({ accrued: rows }, 200, PRIVATE);
});

interface CallFrame {
  type: string;
  from: string;
  to?: string;
  value?: string;
  error?: string;
  calls?: CallFrame[];
}

/** Native ETH moved to `to` by successful calls anywhere in the trace (internal transfers included). */
export function ethReceived(frame: CallFrame, to: string): bigint {
  let sum = 0n;
  const walk = (f: CallFrame) => {
    if (f.error) return; // reverted frames moved nothing
    if (f.to?.toLowerCase() === to && f.value && f.type !== 'DELEGATECALL' && f.type !== 'STATICCALL') sum += BigInt(f.value);
    for (const ch of f.calls ?? []) walk(ch);
  };
  walk(frame);
  return sum;
}

/** Net ERC-20 flow of `token` into (positive) or out of (negative) `who` from receipt logs. */
export function tokenFlow(logs: { address: string; topics: string[]; data: string }[], token: string, who: string): bigint {
  let net = 0n;
  const w = who.toLowerCase();
  for (const l of logs) {
    if (l.address.toLowerCase() !== token || l.topics[0] !== TRANSFER || l.topics.length !== 3) continue;
    const from = `0x${l.topics[1]!.slice(26)}`.toLowerCase();
    const to = `0x${l.topics[2]!.slice(26)}`.toLowerCase();
    const v = BigInt(l.data);
    if (to === w) net += v;
    if (from === w) net -= v;
  }
  return net;
}

/** A trade still `submitted` this long after its last attempt has lost its confirmation job. */
export const STUCK_AFTER_S = 180;
/** Past this age, the sweep's attempt is the final one (the same window as CONFIRM_DELAYS_S, ~10 min). */
export const FINAL_AFTER_S = CONFIRM_DELAYS_S.reduce((a, b) => a + b, 0) + 60;

/**
 * Backstop for confirmation jobs that never ran (a queue send that failed after the row was written,
 * a message dropped after its retries): confirms trades left `submitted`. Run from the cron.
 */
export async function sweepStuckTrades(sql: Sql, env: Env, limit = 20): Promise<{ tx: string; result: 'done' | 'retry' }[]> {
  const rows = await sql<{ tx_hash: string; final: boolean }[]>`
    select tx_hash, ts < now() - make_interval(secs => ${FINAL_AFTER_S}) as final from trades_ledger
    where status = 'submitted' and chain_id = any(${[...LEDGER_CHAINS]}) and updated_at < now() - make_interval(secs => ${STUCK_AFTER_S})
    order by ts limit ${limit}`;
  const out: { tx: string; result: 'done' | 'retry' }[] = [];
  for (const r of rows) out.push({ tx: r.tx_hash, result: await confirmTrade(sql, env, r.tx_hash, r.final) });
  return out;
}

/**
 * Fill a ledger row from the chain. Returns 'retry' while the receipt or our indexing of the swap isn't
 * there yet; 'done' otherwise (confirmed, failed, or confirmed with flags when something didn't match).
 */
export async function confirmTrade(sql: Sql, env: Env, txHash: string, finalAttempt: boolean): Promise<'done' | 'retry'> {
  const [row] = await sql<{ id: string; status: string; trader: string; flags: string[] | null; chain_id: number }[]>`select id, status, trader, flags, chain_id from trades_ledger where tx_hash = ${txHash}`;
  if (!row || row.status === 'confirmed' || row.status === 'failed') return 'done';
  const chainId = row.chain_id;
  const rpcUrl = ledgerRpcUrl(env, chainId);
  if (!rpcUrl) return finalAttempt ? 'done' : 'retry'; // a chain this worker can't read (its RPC secret is missing)
  await sql`update trades_ledger set confirm_attempts = confirm_attempts + 1, updated_at = now() where id = ${row.id}`;
  const rpc = new Rpc(rpcUrl);
  const home = chainId === HOME_CHAIN_ID;
  /** This chain's trading contracts and fee config (treasury, router), from @rushr/trade. */
  const tc = tradeChainOf(chainId);
  const cfg = tradeConfigFor(chainId);
  const [receipt, tx] = await rpc.batch<Record<string, unknown>>([
    { method: 'eth_getTransactionReceipt', params: [txHash] },
    { method: 'eth_getTransactionByHash', params: [txHash] },
  ]);
  if (!receipt || !tx) {
    if (finalAttempt) await sql`update trades_ledger set status = 'failed', flags = array_append(flags, 'not_found'), updated_at = now() where id = ${row.id}`;
    return finalAttempt ? 'done' : 'retry';
  }
  const from = String(tx.from).toLowerCase();
  // Kept across confirmations: the fee transfer reported by the client (curve trades), and a pair trade's
  // marker and curve leg.
  const feeTxFlag = (row.flags ?? []).find((f) => f.startsWith('fee_tx:')) ?? null;
  const curveTxFlag = (row.flags ?? []).find((f) => f.startsWith('curve_tx:')) ?? null;
  const pairRoute = (row.flags ?? []).includes('pair_route');
  const flags: string[] = [...(feeTxFlag ? [feeTxFlag] : []), ...(pairRoute ? ['pair_route'] : []), ...(curveTxFlag ? [curveTxFlag] : [])];
  if (from !== row.trader) flags.push('trader_mismatch');
  const block = BigInt(receipt.blockNumber as string);
  const blk = await rpc.call<{ timestamp: string }>('eth_getBlockByNumber', [`0x${block.toString(16)}`, false]);
  const ts = new Date(Number(BigInt(blk.timestamp)) * 1000);
  if (receipt.status !== '0x1') {
    await sql`update trades_ledger set status = 'failed', block_number = ${block.toString()}, ts = ${ts}, router = ${String(tx.to ?? '').toLowerCase()},
      flags = ${[...flags, 'reverted']}, updated_at = now() where id = ${row.id}`;
    return 'done';
  }

  // Pair trade: the swap is this tx (fee in ETH); the token, side and token amount come from the curve leg.
  let pairFill: PairCurveFill | null = null;
  if (pairRoute) {
    if (!curveTxFlag && !finalAttempt) return 'retry';
    if (curveTxFlag) {
      const curveTx = curveTxFlag.slice('curve_tx:'.length);
      const [cr, ct] = await rpc.batch<Record<string, unknown> | null>([
        { method: 'eth_getTransactionReceipt', params: [curveTx] },
        { method: 'eth_getTransactionByHash', params: [curveTx] },
      ]);
      if (!cr || !ct) {
        if (!finalAttempt) return 'retry';
      } else if (cr.status === '0x1' && String(ct.from).toLowerCase() === from) {
        const curveLogs = cr.logs as { address: string; topics: string[]; data: string }[];
        pairFill = pairCurveFillFromLogs(curveLogs, from as `0x${string}`, curveFillFromLogs(curveLogs, from));
      }
    }
    if (!pairFill) flags.push('pair_leg_only');
  }

  // Which token, side and pool: our own decoded swap rows for this tx (any venue we index).
  // Elysium's swaps are indexed in its own database: there, the receipt alone gives the token and side (below).
  const swaps = pairRoute || !home ? [] : await sql<{ token: string; side: 'buy' | 'sell'; pool: string; quote: string; venue: string | null; dex: string | null }[]>`
    select s.token, s.side, s.pool, s.quote, p.venue, p.dex from swaps s left join pools p on p.id = s.pool
    where s.tx = ${txHash} and s.trader = ${from} order by s.usd desc nulls last`;
  if (home && !swaps.length && !finalAttempt && !pairRoute) return 'retry';
  if (home && !swaps.length && !pairRoute) {
    // Even on the last attempt: if the poller hasn't indexed this block yet (catching up after a pause or
    // an outage), wait for it rather than settle as swap_not_indexed. The 2-minute sweep comes back.
    const [cur] = await sql<{ value: { block: string } }[]>`select value from indexer_state where key = 'cursor'`;
    if (!cur || BigInt(cur.value.block) < block) return 'retry';
  }
  const logs = receipt.logs as { address: string; topics: string[]; data: string }[];
  // The current treasury (a Safe since 2026-11-16) and earlier ones: a fee paid to any of them is a correct fee
  // (trades built before a switch can still land on the old one).
  const treasuries = treasuriesOf(chainId).map((a) => a.toLowerCase());
  const toTreasuries = (f: (t: string) => bigint) => treasuries.reduce((sum, t) => sum + f(t), 0n);
  // Multi-hop routes (ETH -> NVDA -> NVDAc) index a swap per hop: the trade is the hop whose token reached or
  // left the trader (an intermediate token only passes through the router).
  let s = swaps.find((x) => tokenFlow(logs, x.token, from) !== 0n) ?? swaps[0];
  if (pairRoute) {
    // The fee leg is a Universal Router swap paid in ETH. With its curve leg: the curve token. Without (the
    // curve leg failed or never came): the pair token the trader bought or sold with ETH.
    if (pairFill) s = { token: pairFill.token, side: pairFill.side, pool: pairFill.curve, quote: NATIVE_ETH, venue: 'pons-curve', dex: 'pons' };
    else {
      const moved = [...new Set(logs.filter((l) => l.topics[0] === TRANSFER).map((l) => l.address.toLowerCase()))]
        .filter((a) => a !== tc.weth)
        .map((a) => ({ token: a, net: tokenFlow(logs, a, from) }))
        .filter((x) => x.net !== 0n);
      const t = moved[0];
      if (!t) {
        await sql`update trades_ledger set status = 'confirmed', block_number = ${block.toString()}, ts = ${ts}, flags = ${[...flags, 'no_token_moved']},
          router = ${String(tx.to ?? '').toLowerCase()}, updated_at = now() where id = ${row.id}`;
        return 'done';
      }
      s = { token: t.token, side: t.net > 0n ? 'buy' : 'sell', pool: '', quote: NATIVE_ETH, venue: null, dex: null };
    }
  } else if (!s) {
    // Not indexed (a token we don't track), or an Elysium trade: the token is what moved to or from the trader.
    if (home) flags.push('swap_not_indexed');
    const moved = [...new Set(logs.filter((l) => l.topics[0] === TRANSFER).map((l) => l.address.toLowerCase()))]
      .filter((a) => a !== tc.weth && a !== tc.usdg)
      .map((a) => ({ token: a, net: tokenFlow(logs, a, from) }))
      .filter((x) => x.net !== 0n);
    const t = moved[0];
    if (!t) {
      await sql`update trades_ledger set status = 'confirmed', block_number = ${block.toString()}, ts = ${ts}, flags = ${[...flags, 'no_token_moved']},
        router = ${String(tx.to ?? '').toLowerCase()}, updated_at = now() where id = ${row.id}`;
      return 'done';
    }
    const usdgMoved = tokenFlow(logs, tc.usdg, from) !== 0n;
    // The v4 pool it traded in: the PoolManager's Swap log (topic 1 is the pool id).
    const v4Swap = home ? null : logs.find((l) => l.address.toLowerCase() === tc.v4.poolManager && l.topics[0] === V4_SWAP_TOPIC);
    s = { token: t.token, side: t.net > 0n ? 'buy' : 'sell', pool: v4Swap?.topics[1] ?? '', quote: usdgMoved ? tc.usdg : NATIVE_ETH, venue: null, dex: v4Swap ? 'uniswap-v4' : null };
  }
  // QHooks launch tokens trade through QHooks' fee router (packages/trade/src/qhooks.ts): WETH in or out, no
  // Rushr fee in the transaction (QHooks charges its own and credits Rushr's referral share on its router).
  // Recorded as a fee-free QHooks trade, not as a missed Rushr fee.
  if (home && String(tx.to ?? '').toLowerCase() === QHOOKS_FEE_ROUTER.toLowerCase() && !pairRoute) {
    // Rushr's QHooks trades name the treasury as referrer in the router call; one placed elsewhere doesn't.
    const viaRushr = String(tx.input ?? '').toLowerCase().includes(cfg.feeRecipient.toLowerCase().slice(2));
    const weth = tokenFlow(logs, tc.weth, from);
    const tokenNet = tokenFlow(logs, s.token, from);
    const amountIn = s.side === 'buy' ? (weth < 0n ? -weth : 0n) : tokenNet < 0n ? -tokenNet : 0n;
    const amountOut = s.side === 'buy' ? (tokenNet > 0n ? tokenNet : 0n) : weth > 0n ? weth : 0n;
    await sql`update trades_ledger set status = 'confirmed', block_number = ${block.toString()}, ts = ${ts}, side = ${s.side}, token = ${s.token},
      quote_asset = 'ETH', venue = 'qhooks', pool_id = ${s.pool || null}, router = ${QHOOKS_FEE_ROUTER.toLowerCase()},
      amount_in = ${amountIn.toString()}, amount_out = ${amountOut.toString()}, fee_token = ${tc.weth}, base_fee_bps = 0, fee_bps = 0,
      fee_amount = '0', referrer = null, referral_code = null, referral_discount = '0', referrer_share_bps = 0, referrer_accrual = '0', cashback_share_bps = 0, cashback_accrual = '0',
      flags = ${[...flags, 'via_qhooks', ...(viaRushr ? [] : ['qhooks_no_rushr_referrer'])]}, updated_at = now() where id = ${row.id}`;
    return 'done';
  }
  // A Universal Router call whose fee command pays the treasury in ETH is an ETH trade, whatever its last hop
  // is quoted in (a multi-hop route through USDG or a stock token).
  const toRouter = String(tx.to ?? '').toLowerCase() === cfg.universalRouter.toLowerCase();
  const ethFee = toRouter && treasuries.some((t) => (feeCommands(String(tx.input ?? '0x') as `0x${string}`, t as `0x${string}`) ?? []).some((c) => c.asset.toLowerCase() === NATIVE_ETH));
  // 'ETH' / 'USDG' are the chain's native and stable assets (HYPE / USDC on Elysium); chain_id tells them apart.
  const quoteAsset: 'ETH' | 'USDG' = ethFee ? 'ETH' : s.quote === tc.usdg ? 'USDG' : 'ETH';

  // The fee: what the treasury actually received in this tx. ETH from the call trace (internal
  // transfers aren't logs); USDG from Transfer logs.
  let feeToken: string = quoteAsset === 'USDG' ? tc.usdg : NATIVE_ETH;
  let fee = 0n;
  let trace: CallFrame | null = null;
  if (quoteAsset === 'ETH') {
    trace = await rpc.call<CallFrame>('debug_traceTransaction', [txHash, { tracer: 'callTracer' }]);
    fee = toTreasuries((t) => ethReceived(trace!, t));
    if (fee === 0n) {
      const weth = toTreasuries((t) => tokenFlow(logs, tc.weth, t)); // fee paid in WETH instead
      if (weth > 0n) { fee = weth; feeToken = tc.weth; }
    }
  } else {
    fee = toTreasuries((t) => tokenFlow(logs, tc.usdg, t));
  }

  // Amounts from the trader's side of the chain (a pair trade's token side: what its curve leg moved).
  const tokenNet = pairFill ? (pairFill.side === 'buy' ? pairFill.tokenAmount : -pairFill.tokenAmount) : tokenFlow(logs, s.token, from);
  let amountIn: bigint;
  let amountOut: bigint;
  if (s.side === 'buy') {
    amountOut = tokenNet > 0n ? tokenNet : 0n;
    amountIn = quoteAsset === 'ETH' ? BigInt((tx.value as string) ?? '0x0') - (trace ? ethReceived(trace, from) : 0n) : -tokenFlow(logs, tc.usdg, from);
  } else {
    amountIn = tokenNet < 0n ? -tokenNet : 0n;
    amountOut = quoteAsset === 'ETH' ? (trace ? ethReceived(trace, from) : 0n) : tokenFlow(logs, tc.usdg, from);
  }
  const ref = await referralFor(sql, from);
  // $RUSHR holder tier as the trade was quoted: the trader's balance at the block before it. $RUSHR is on Robinhood
  // Chain; for a trade on another chain, its balance there now (the trade confirmed seconds ago).
  const holderBps = home ? await holderBpsAt(rpc, from, block - 1n) : await holderBpsAt(new Rpc(env.RPC_URL), from, null);
  const expectedBps = effectiveFeeBps(cfg, ref ? { referrer: ref.referrer as `0x${string}` } : null, holderBps);
  /** The rate with only the holder discount: referral accounting counts what the referral took off on top. */
  const holderOnlyBps = effectiveFeeBps(cfg, null, holderBps);

  // Direct curve trade: the fee is the follow-up transfer, checked against the curve's own fill.
  const fill = home && String(tx.to ?? '').toLowerCase() !== cfg.universalRouter.toLowerCase() ? curveFillFromLogs(logs, from) : null;
  let notional: bigint;
  if (fill) {
    const feeTxHash = feeTxFlag?.slice('fee_tx:'.length) ?? null;
    if (!feeTxHash && !finalAttempt) return 'retry';
    let feeTx: FeeTxInfo | null = null;
    if (feeTxHash) {
      const [fr, ft] = await rpc.batch<Record<string, unknown> | null>([
        { method: 'eth_getTransactionReceipt', params: [feeTxHash] },
        { method: 'eth_getTransactionByHash', params: [feeTxHash] },
      ]);
      if (!fr || !ft) {
        if (!finalAttempt) return 'retry';
      } else {
        feeTx = { hash: feeTxHash as `0x${string}`, from: String(ft.from) as `0x${string}`, to: (ft.to ?? null) as `0x${string}` | null, value: BigInt((ft.value as string) ?? '0x0'), input: String(ft.input ?? '0x') as `0x${string}`, nonce: Number(BigInt(ft.nonce as string)), status: fr.status === '0x1' ? 'success' : 'reverted' };
      }
    }
    const audit = auditCurveFee({
      hash: txHash as `0x${string}`, from: from as `0x${string}`, nonce: Number(BigInt(tx.nonce as string)), value: BigInt((tx.value as string) ?? '0x0'),
      status: 'success', logs, trace, feeTx,
      // Audit against the treasury the fee went to, when it's the current one or a legacy one.
      treasury: feeTx?.to && treasuries.includes(feeTx.to.toLowerCase()) ? feeTx.to : cfg.feeRecipient, feeBps: holderOnlyBps, referredFeeBps: expectedBps, referred: !!ref,
    });
    flags.push(...audit.flags);
    // A fee transfer that doesn't check out (wrong nonce, recipient, sender, reverted) counts as missed.
    if (audit.flags.some((f) => f.startsWith('fee_tx_'))) flags.push('fee_missed');
    fee = audit.fee;
    feeToken = NATIVE_ETH;
    notional = fill.quoteAmount;
    // Sells: the fee came out of what the curve paid, so the seller ended with that minus the fee.
    if (s.side === 'sell') amountOut = amountOut > fee ? amountOut - fee : 0n;
  } else {
    // Fee rate on the quote notional: buys pay it out of the input, sells out of the gross output.
    notional = s.side === 'buy' ? amountIn : amountOut + fee;
  }
  const feeBps = notional > 0n ? (Number(fee) * 10_000) / Number(notional) : null;
  if (!fill) {
    if (fee === 0n) flags.push('no_fee');
    else if (feeBps != null && Math.abs(feeBps - expectedBps) > 1) flags.push(`fee_bps_${feeBps.toFixed(1)}_expected_${expectedBps}`);
  }
  const baseFee = (notional * BigInt(holderOnlyBps)) / 10_000n;
  const discount = ref && baseFee > fee ? baseFee - fee : 0n;
  const accrual = ref ? (fee * BigInt(cfg.referrerShareBps)) / 10_000n : 0n;
  // Cashback: a share of the fee the treasury actually received (none when the fee was missed).
  const cashback = cashbackOf(fee, cfg);

  await sql`update trades_ledger set status = 'confirmed', block_number = ${block.toString()}, ts = ${ts}, side = ${s.side}, token = ${s.token},
    quote_asset = ${quoteAsset}, venue = ${s.venue ?? (s.dex === 'uniswap-v4' ? 'uniswap' : s.dex)}, pool_id = ${s.pool || null},
    router = ${String(tx.to ?? '').toLowerCase()}, amount_in = ${amountIn.toString()}, amount_out = ${amountOut.toString()},
    fee_token = ${feeToken}, base_fee_bps = ${cfg.feeBps}, fee_bps = ${feeBps}, fee_amount = ${fee.toString()},
    referrer = ${ref?.referrer ?? null}, referral_code = ${ref?.code ?? null}, referral_discount = ${discount.toString()},
    referrer_share_bps = ${ref ? cfg.referrerShareBps : 0}, referrer_accrual = ${accrual.toString()},
    cashback_share_bps = ${cashback > 0n ? cfg.cashbackShareBps : 0}, cashback_accrual = ${cashback.toString()}, flags = ${flags}, updated_at = now()
    where id = ${row.id}`;
  return 'done';
}

/**
 * The $RUSHR holder discount (bps of the fee) a wallet had at a block, from its balance there. 0 when the read
 * fails: the audit then expects the full rate, and a holder's discounted fee shows up as a flag to look at,
 * never as a missed fee.
 */
async function holderBpsAt(rpc: Rpc, wallet: string, block: bigint | null): Promise<number> {
  const cfg = DEFAULT_TRADE_CONFIG;
  if (!cfg.holderTiers.length || (block != null && block < 0n)) return 0;
  const data = `0x70a08231${wallet.toLowerCase().replace(/^0x/, '').padStart(64, '0')}`; // balanceOf(wallet)
  try {
    const out = await rpc.call<string>('eth_call', [{ to: cfg.rushrToken, data }, block == null ? 'latest' : `0x${block.toString(16)}`]);
    return holderDiscountBps(cfg, BigInt(out && out !== '0x' ? out : '0x0'));
  } catch {
    return 0;
  }
}
