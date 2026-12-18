import type { Sql } from 'postgres';
import { computeSignals, type TokenSignals, type TokenSnapshot } from '@rushr/core';

/**
 * Safety signals for Solana (pump.fun) tokens, from the Solana database only. No RPC calls.
 *
 * This feeds the same pure `computeSignals` as the EVM indexers, but builds the snapshot differently:
 * - Holders are trade-based: each wallet's tokens bought minus tokens sold (`positions.held_tokens`). SPL
 *   transfers aren't indexed yet, so tokens moved between wallets without a trade aren't seen. Until they are,
 *   top-10 and dev shares are measured over traded supply, and a bundler that spreads its buys to fresh wallets
 *   still counts as the wallets that bought.
 * - The launch bundle is the creation slot only (`bundleBlocks: 0`). Jito bundles land in one slot, and a slot
 *   is 400ms, so a wider window would also catch ordinary fast snipers.
 * - Wallet funding (first funder, wallet age) isn't looked up on Solana yet, so insiders, fresh wallets and
 *   funder clusters read 0. Dev history comes from the creator wallet alone.
 * - pump.fun coins have no transfer tax, so the tax fields are left unknown rather than guessed.
 *
 * Every query is keyed by an index (tokens pk, tokens_deployer_idx, positions_token_idx, swaps_token_time_idx,
 * swaps_trader_time_idx, and tokens_lower_symbol_idx from ensureSolanaIndexes) and has a LIMIT, so refreshing one
 * token stays cheap however busy it is.
 */

/** Top holders kept in the snapshot (holder tags and concentration only need the head of the list). */
const TOP_HOLDERS = 100;

/** Indexes only the Solana database needs (run once per poller start; no-ops when they exist). */
export async function ensureSolanaIndexes(sql: Sql): Promise<void> {
  // Same-ticker lookups (copycat and launch-farm checks). Concurrently, so a live table is never locked.
  await sql.unsafe('create index concurrently if not exists tokens_lower_symbol_idx on tokens (lower(symbol))');
}

export async function solanaSnapshot(sql: Sql, token: string, now = Math.floor(Date.now() / 1000)): Promise<TokenSnapshot | null> {
  const [t] = await sql<
    { address: string; symbol: string; name: string; total_supply: string; deployer: string; created_at: Date; created_block: string; launch_indexed: boolean; launchpad: string | null }[]
  >`select address, symbol, name, total_supply::text, deployer, created_at, created_block::text, launch_indexed, launchpad from tokens where address = ${token}`;
  if (!t) return null;
  const createdAt = Math.floor(t.created_at.getTime() / 1000);

  const [holders, [count], earlyBuys, devTokens, [twin], [earlier], [counts], [farm], devSwaps] = await Promise.all([
    sql<{ wallet: string; amount: string }[]>`
      select wallet, held_tokens::text as amount from positions
      where token = ${token} and held_tokens > 0 order by held_tokens desc limit ${TOP_HOLDERS}`,
    sql<{ n: number }[]>`select count(*)::int as n from positions where token = ${token} and held_tokens > 0`,
    sql<{ trader: string; block: string; time: Date; token_amount: string }[]>`
      select trader, block::text, time, token_amount::text from swaps
      where token = ${token} and side = 'buy' and time <= ${t.created_at}::timestamptz + interval '60 seconds'
      order by time, block, log_index limit 200`,
    sql<{ address: string; created_at: Date; ath_market_cap_usd: string | null; market_cap_usd: string | null; status: string }[]>`
      select address, created_at, ath_market_cap_usd::text, market_cap_usd::text, status from tokens
      where deployer = ${t.deployer} and address <> ${token} order by created_at desc limit 500`,
    // No airdrop data on Solana: organic holders are just holders.
    sql<{ organic: number }[]>`
      select o.holders as organic from tokens o left join signals s on s.token = o.address
      where lower(o.symbol) = lower(${t.symbol}) and o.address <> ${token} and not coalesce((s.data->>'spam')::bool, false)
      order by o.holders desc limit 1`,
    sql<{ organic: number; created_at: Date }[]>`
      select o.holders as organic, o.created_at from tokens o left join signals s on s.token = o.address
      where lower(o.symbol) = lower(${t.symbol}) and o.address <> ${token} and o.created_at < ${t.created_at}
        and not coalesce((s.data->>'spam')::bool, false)
      order by o.holders desc limit 1`,
    // The honeypot check only needs to know whether any of the first trades was a sell.
    sql<{ buys: number; sells: number }[]>`
      select count(*) filter (where side = 'buy')::int as buys, count(*) filter (where side = 'sell')::int as sells
      from (select side from swaps where token = ${token} order by time limit 2000) s`,
    sql<{ n: number }[]>`
      select count(distinct deployer)::int as n from tokens
      where lower(symbol) = lower(${t.symbol}) and lower(name) = lower(${t.name}) and address <> ${token}
        and deployer <> ${t.deployer} and created_at >= ${t.created_at}::timestamptz - interval '24 hours'
        and created_at < ${t.created_at}::timestamptz`,
    sql<{ side: 'buy' | 'sell'; time: Date; token_amount: string }[]>`
      select side, time, token_amount::text from swaps where trader = ${t.deployer} and token = ${token} order by time limit 500`,
  ]);

  return {
    address: t.address,
    symbol: t.symbol,
    totalSupply: BigInt(t.total_supply),
    deployer: t.deployer,
    createdAt,
    createdBlock: BigInt(t.created_block),
    holders: holders.map((h) => ({ wallet: h.wallet, amount: BigInt(h.amount) })),
    burnt: 0n,
    holderCount: count?.n ?? holders.length,
    earlyBuys: earlyBuys.map((b) => ({ trader: b.trader, block: BigInt(b.block), time: Math.floor(b.time.getTime() / 1000), tokenAmount: BigInt(b.token_amount) })),
    launchIndexed: t.launch_indexed,
    wallets: {},
    airdropped: [],
    devTokens: devTokens.map((d) => ({
      address: d.address,
      createdAt: Math.floor(d.created_at.getTime() / 1000),
      athMarketCapUsd: d.ath_market_cap_usd ? Number(d.ath_market_cap_usd) : null,
      marketCapUsd: d.market_cap_usd ? Number(d.market_cap_usd) : null,
      migrated: d.status === 'migrated',
    })),
    twinOrganicHolders: twin?.organic ?? 0,
    earlierTwin: earlier ? { organicHolders: earlier.organic, createdAt: Math.floor(earlier.created_at.getTime() / 1000) } : null,
    launchpad: t.launchpad,
    now,
    tradeCounts: counts ?? { buys: 0, sells: 0 },
    sameNameDeployers24h: farm?.n ?? 0,
    devMoves: devSwaps.map((d) => ({ kind: d.side, time: Math.floor(d.time.getTime() / 1000), amount: BigInt(d.token_amount) })),
    bundleBlocks: 0n,
  };
}

/** Compute and store one token's signals, its dev record and its (trade-based) holder count. */
export async function refreshSolanaSignals(sql: Sql, token: string): Promise<TokenSignals | null> {
  const snapshot = await solanaSnapshot(sql, token);
  if (!snapshot) return null;
  const signals = computeSignals(snapshot);
  await sql`
    insert into signals (token, data, risk_level, verdict)
    values (${token}, ${sql.json(signals as never)}, ${signals.risk}, ${signals.verdict})
    on conflict (token) do update set data = excluded.data, risk_level = excluded.risk_level, verdict = excluded.verdict, updated_at = now()`;
  await sql`
    insert into deployer_stats (deployer, cluster, launches, launches_7d, rugs, migrated, best_peak_mcap_usd)
    values (${snapshot.deployer}, null, ${signals.dev.launches + 1}, ${signals.dev.launches7d + 1}, ${signals.dev.rugs},
            ${signals.dev.migrated}, ${signals.dev.bestAthMarketCapUsd})
    on conflict (deployer) do update set launches = excluded.launches, launches_7d = excluded.launches_7d, rugs = excluded.rugs,
      migrated = excluded.migrated, best_peak_mcap_usd = excluded.best_peak_mcap_usd, updated_at = now()`;
  await sql`update tokens set holders = ${snapshot.holderCount} where address = ${token} and holders <> ${snapshot.holderCount}`;
  return signals;
}

/**
 * Which tokens to refresh after a batch: those it traded or launched, each at most once per `minGapMs`, the
 * busiest first, at most `max` per call. State lives in the caller (the poller), so it resets on restart.
 */
export class SignalsThrottle {
  private last = new Map<string, number>();
  constructor(
    private minGapMs = 3 * 60_000,
    private max = 10,
  ) {}

  pick(touched: Map<string, { trades: number }>, now = Date.now()): string[] {
    const due = [...touched].filter(([t]) => !this.last.has(t) || now - this.last.get(t)! >= this.minGapMs).sort((a, b) => b[1].trades - a[1].trades).slice(0, this.max).map(([t]) => t);
    for (const t of due) this.last.set(t, now);
    if (this.last.size > 100_000) {
      for (const [t, at] of this.last) if (now - at >= this.minGapMs) this.last.delete(t);
    }
    return due;
  }
}
