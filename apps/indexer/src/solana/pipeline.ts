import type { Sql, TransactionSql } from 'postgres';
import {
  SOLANA,
  USDC_MINT,
  WSOL_MINT,
  classifyLinks,
  decodePumpAmmPool,
  decodeSolanaLogs,
  httpCandidates,
  type SolanaDecodeResult,
  type SolanaLaunch,
  type SolanaPool,
  type SolanaSwap,
  type SolanaTxLogs,
} from '@rushr/core';
import { dbText } from '../text';
import { insertSwapRows } from '../market-write';
import type { SolanaRpc } from './rpc';

/**
 * Solana write path: decoded pump.fun / PumpSwap events → the same market tables as the EVM indexers
 * (tokens, pools, swaps, candles, positions), in the Solana deployment's own database.
 *
 * Phase 1 scope (read-only, follow head): tokens are tracked from their pump.fun CreateEvent, or from a
 * graduation we see. PumpSwap trades of tokens Rushr never saw launch are counted and skipped.
 * Holders and balances aren't indexed yet (no SPL transfer ingestion); they come on demand later.
 */

type TokenMeta = { decimals: number; totalSupply: bigint; initialRealTokenReserves: bigint };
type PoolRef = Pick<SolanaPool, 'token' | 'quote' | 'tokenIsCurrency0'>;

export interface SolanaBatchStats {
  txs: number;
  events: number;
  launches: number;
  swaps: number;
  skippedSwaps: number;
  migrations: number;
  truncated: number;
  ms: number;
  newTokens: string[];
  /** New launches' metadata URIs (icon and socials are fetched after the write). */
  newLaunches: { token: string; uri: string; name: string; symbol: string }[];
  /** Tracked tokens this batch launched or traded: their swaps and USD volume in it (signals order, trending). */
  touched: Map<string, { trades: number; usd: number }>;
}

/** Token stats are refreshed from the batch: price and cap from the last trade, 24h volume from swaps. */
const STATS_LIMIT = 500;
/** Only pools of tokens that traded in the last two weeks are kept in memory (the rest load on demand). */
const ACTIVE_DAYS = 14;

export class SolanaPipeline {
  private tokens = new Map<string, TokenMeta>();
  private pools = new Map<string, PoolRef>();
  /**
   * Pools checked on chain that we don't index: not SOL/USDC pools, or pools of tokens we don't track (older
   * PumpSwap markets trade constantly; without this every batch would re-read their accounts).
   */
  private ignoredPools = new Set<string>();
  private loaded = false;
  solUsd: number | null = null;

  constructor(
    private sql: Sql,
    private rpc: SolanaRpc | null,
  ) {}

  async load(): Promise<void> {
    if (this.loaded) return;
    const tokens = await this.sql<{ address: string; decimals: number; total_supply: string }[]>`
      select address, decimals, total_supply::text from tokens
      where updated_at > now() - make_interval(days => ${ACTIVE_DAYS}) or created_at > now() - make_interval(days => ${ACTIVE_DAYS})`;
    for (const t of tokens) {
      this.tokens.set(t.address, { decimals: t.decimals, totalSupply: BigInt(t.total_supply), initialRealTokenReserves: SOLANA.pump.initialRealTokenReserves });
    }
    const pools = await this.sql<{ id: string; token: string; quote: string; token_is_currency0: boolean }[]>`
      select p.id, p.token, p.quote, p.token_is_currency0 from pools p join tokens t on t.address = p.token
      where t.updated_at > now() - make_interval(days => ${ACTIVE_DAYS}) or t.created_at > now() - make_interval(days => ${ACTIVE_DAYS})`;
    for (const p of pools) this.pools.set(p.id, { token: p.token, quote: p.quote, tokenIsCurrency0: p.token_is_currency0 });
    const [eth] = await this.sql<{ value: { usd: number } }[]>`select value from indexer_state where key = 'eth_usd'`;
    this.solUsd ??= eth?.value.usd ?? null;
    // A fresh Solana database has no history to rebuild: positions are maintained from the first swap.
    await this.sql`insert into indexer_state (key, value) values ('positions_from', ${this.sql.json({ block: '0' })}) on conflict (key) do nothing`;
    this.loaded = true;
  }

  /** Record SOL/USD (Pyth) where the API's /chain and the EVM code read the native price. Ignores bad prints. */
  async setSolUsd(usd: number | null): Promise<void> {
    if (usd == null || usd < SOLANA.nativeUsdRange[0] || usd > SOLANA.nativeUsdRange[1]) return;
    this.solUsd = usd;
    await this.sql`insert into indexer_state (key, value) values ('eth_usd', ${this.sql.json({ usd })})
      on conflict (key) do update set value = excluded.value, updated_at = now()`;
  }

  private quoteUsd(quote: string): { decimals: number; usd: number } | null {
    if (quote === WSOL_MINT) return this.solUsd ? { decimals: SOLANA.nativeDecimals, usd: this.solUsd } : null;
    if (quote === USDC_MINT) return { decimals: 6, usd: 1 };
    return null;
  }

  private price(s: SolanaSwap): { priceUsd: string | null; usd: string | null } {
    const q = this.quoteUsd(s.quote);
    const t = this.tokens.get(s.token);
    if (!q || !t || s.tokenAmount === 0n) return { priceUsd: null, usd: null };
    const quote = Number(s.quoteAmount) / 10 ** q.decimals;
    const tokens = Number(s.tokenAmount) / 10 ** t.decimals;
    const usd = quote * q.usd;
    if (!(tokens > 0) || !Number.isFinite(usd)) return { priceUsd: null, usd: null };
    return { priceUsd: String(usd / tokens), usd: String(usd) };
  }

  /** PumpSwap pools that traded before we saw them created: read their Pool accounts. */
  private async resolvePools(ids: string[], at: { block: bigint; time: number }): Promise<SolanaPool[]> {
    const todo = ids.filter((id) => !this.ignoredPools.has(id));
    if (!todo.length || !this.rpc) return [];
    const datas = await this.rpc.getMultipleAccounts(todo);
    const found: SolanaPool[] = [];
    todo.forEach((id, i) => {
      const d = datas[i];
      const p = d ? decodePumpAmmPool(id, d, at.block, at.time) : null;
      if (p) found.push(p);
      else this.ignoredPools.add(id);
    });
    if (this.ignoredPools.size > 50_000) this.ignoredPools.clear();
    return found;
  }

  /** Decode and write one batch of transactions (live notifications or a gap fill). Idempotent. */
  async process(txs: SolanaTxLogs[]): Promise<SolanaBatchStats> {
    const started = Date.now();
    await this.load();
    const ctx = { getPool: (id: string) => this.pools.get(id) };
    let r: SolanaDecodeResult = decodeSolanaLogs(txs, ctx);
    if (r.unknownPools.length) {
      const first = txs[0];
      const resolved = await this.resolvePools(r.unknownPools, { block: BigInt(first?.slot ?? 0), time: first?.blockTime ?? Math.floor(Date.now() / 1000) });
      // Only pools of tokens we track are worth keeping (the rest are other PumpSwap markets).
      for (const p of resolved) {
        if (this.tokens.has(p.token)) this.pools.set(p.id, p);
        else this.ignoredPools.add(p.id);
      }
      if (resolved.length) r = decodeSolanaLogs(txs, ctx);
    }

    const fresh = r.launches.filter((l) => !this.tokens.has(l.token));
    for (const l of fresh) {
      this.tokens.set(l.token, { decimals: l.meta.decimals, totalSupply: l.meta.totalSupply, initialRealTokenReserves: l.initialRealTokenReserves });
    }
    const migrated = new Set(r.migrations.map((m) => m.token));
    const pools = r.pools.filter((p) => this.tokens.has(p.token) || migrated.has(p.token));
    const swaps = r.swaps.filter((s) => this.tokens.has(s.token));
    const priced = swaps.map((s) => ({ s, ...this.price(s) }));

    let inserted = new Set<string>();
    await this.sql.begin(async (tx) => {
      if (fresh.length) {
        const rows = fresh.map((l) => tokenRow(l));
        await tx`insert into tokens ${tx(rows)} on conflict (address) do nothing`;
        // A market cap from the curve's starting reserves, so a new card isn't blank until its first trade.
        for (const l of fresh) {
          const p = launchPriceUsd(l, this.quoteUsd(l.quote));
          if (!p) continue;
          await tx`update tokens set price_usd = ${p.priceUsd}, market_cap_usd = ${p.marketCapUsd}, price_at = ${new Date(l.time * 1000)}
                   where address = ${l.token} and price_usd is null`;
        }
      }
      if (pools.length) {
        const rows = pools.map((p) => ({
          id: p.id, token: p.token, quote: p.quote, token_is_currency0: p.tokenIsCurrency0, dex: p.dex, venue: p.dex === 'pumpswap' ? 'pumpswap' : null,
          launchpad: p.launchpad, hooks: null, created_block: p.block.toString(), created_at: new Date(p.time * 1000),
        }));
        await tx`insert into pools ${tx(rows)} on conflict (id) do update set
                   created_block = least(pools.created_block, excluded.created_block),
                   created_at = least(pools.created_at, excluded.created_at),
                   launchpad = coalesce(pools.launchpad, excluded.launchpad)`;
      }
      inserted = await insertSwapRows(tx, priced, async () => 0n);
      await this.refreshStats(tx, priced);
      for (const m of r.migrations) {
        const at = new Date(m.time * 1000);
        await tx`update tokens set status = 'migrated', bonding_progress = 1, migrated_at = least(coalesce(migrated_at, ${at}), ${at}),
                 main_pool = ${m.pool}, updated_at = now() where address = ${m.token}`;
      }
      for (const c of r.completed) {
        await tx`update tokens set bonding_progress = 1, updated_at = now() where address = ${c.token} and status <> 'migrated'`;
      }
    });
    for (const p of pools) this.pools.set(p.id, p);
    const touched = new Map<string, { trades: number; usd: number }>(fresh.map((l) => [l.token, { trades: 0, usd: 0 }]));
    for (const { s, usd } of priced) {
      const v = touched.get(s.token) ?? { trades: 0, usd: 0 };
      v.trades++;
      v.usd += usd ? Number(usd) : 0;
      touched.set(s.token, v);
    }
    if (this.tokens.size > 200_000) {
      // Bound memory on a long-lived object; load() refills the active set.
      this.tokens.clear();
      this.pools.clear();
      this.loaded = false;
    }
    return {
      txs: txs.length,
      events: r.events,
      launches: fresh.length,
      swaps: inserted.size,
      skippedSwaps: r.swaps.length - swaps.length,
      migrations: r.migrations.length,
      truncated: r.truncated.length,
      ms: Date.now() - started,
      newTokens: fresh.map((l) => l.token),
      newLaunches: fresh.map((l) => ({ token: l.token, uri: l.meta.uri, name: l.meta.name, symbol: l.meta.symbol })),
      touched,
    };
  }

  /** Price, market cap, ATH, bonding progress (curve trades) and 24h volume of the tokens this batch traded. */
  private async refreshStats(
    tx: TransactionSql,
    priced: { s: SolanaSwap; priceUsd: string | null }[],
  ) {
    const last = new Map<string, { price: string; time: number; progress: number | null }>();
    for (const { s, priceUsd } of priced) {
      if (!priceUsd) continue;
      const meta = this.tokens.get(s.token)!;
      const progress = s.curve && meta.initialRealTokenReserves > 0n
        ? Math.min(1, Math.max(0, 1 - Number(s.curve.realToken) / Number(meta.initialRealTokenReserves)))
        : null;
      last.set(s.token, { price: priceUsd, time: s.time, progress });
    }
    const entries = [...last].sort((a, b) => (a[0] < b[0] ? -1 : 1)).slice(0, STATS_LIMIT);
    if (!entries.length) return;
    await tx`select 1 from tokens where address = any(${entries.map((e) => e[0])}) order by address for update`;
    for (const [token, { price, time, progress }] of entries) {
      const at = new Date(time * 1000);
      // Prices only move forward in time (a gap fill can't overwrite a newer live price); ATH always counts.
      await tx`update tokens t set
          price_usd = case when t.price_at is null or t.price_at <= ${at} then ${price}::numeric else t.price_usd end,
          market_cap_usd = case when t.price_at is null or t.price_at <= ${at}
            then ${price}::numeric * t.total_supply / power(10::numeric, t.decimals) else t.market_cap_usd end,
          price_at = greatest(coalesce(t.price_at, ${at}), ${at}),
          ath_market_cap_usd = greatest(coalesce(t.ath_market_cap_usd, 0), ${price}::numeric * t.total_supply / power(10::numeric, t.decimals)),
          bonding_progress = case when t.status = 'migrated' then t.bonding_progress else coalesce(${progress}::numeric, t.bonding_progress) end,
          updated_at = now()
        where t.address = ${token}`;
    }
    await tx`update tokens t set
        volume_24h_usd = (select coalesce(sum(usd), 0) from swaps s where s.token = t.address and s.time > now() - interval '24 hours')
      where t.address = any(${entries.map((e) => e[0])})`;
  }
}

function tokenRow(l: SolanaLaunch) {
  return {
    address: l.token,
    name: dbText(l.meta.name).slice(0, 200),
    symbol: dbText(l.meta.symbol).slice(0, 64),
    decimals: l.meta.decimals,
    total_supply: l.meta.totalSupply.toString(),
    supply_block: l.block.toString(),
    deployer: l.creator,
    launchpad: l.launchpad,
    created_block: l.block.toString(),
    created_at: new Date(l.time * 1000),
    quote: l.quote,
    main_pool: l.pool,
    launch_indexed: true,
  };
}

/** Starting price and cap from the curve's virtual reserves at launch (before any trade). */
export function launchPriceUsd(l: SolanaLaunch, q: { decimals: number; usd: number } | null): { priceUsd: string; marketCapUsd: string } | null {
  if (!q || !l.initialPrice) return null;
  const perToken = (Number(l.initialPrice.quoteRaw) / 10 ** q.decimals / (Number(l.initialPrice.tokenRaw) / 10 ** l.meta.decimals)) * q.usd;
  const cap = perToken * (Number(l.meta.totalSupply) / 10 ** l.meta.decimals);
  if (!Number.isFinite(cap) || cap <= 0 || cap > 5_000_000) return null;
  return { priceUsd: String(perToken), marketCapUsd: String(cap) };
}

/**
 * Icon, socials and description from a pump.fun metadata URI (usually IPFS JSON). Best effort: tokens whose
 * JSON isn't loadable yet keep metadata_at null and are retried by the caller.
 */
export async function resolveSolanaMetadata(sql: Sql, token: string, uri: string, meta: { name: string; symbol: string }): Promise<boolean> {
  for (const url of httpCandidates(uri).slice(0, 3)) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(4_000) });
      if (!res.ok) continue;
      const doc = (await res.json()) as Record<string, unknown>;
      const links = classifyLinks([], [doc], meta);
      const image = links.image ? (httpCandidates(links.image)[0] ?? links.image) : null;
      await sql`update tokens set image_url = coalesce(${image}, image_url), website = coalesce(${links.website}, website),
          twitter = coalesce(${links.twitter}, twitter), telegram = coalesce(${links.telegram}, telegram),
          description = coalesce(${links.description ? dbText(links.description).slice(0, 2000) : null}, description),
          metadata_at = now(), image_at = case when ${image}::text is not null then coalesce(image_at, now()) else image_at end
        where address = ${token}`;
      return true;
    } catch {
      // Next gateway.
    }
  }
  return false;
}
