import { TRADE_ADDRESSES } from './addresses';
import type { Address, Hex, PublicClient } from 'viem';
import { buildSwap, type BuildOptions } from './build';
import { assertSignable, resolveConfig, type TradeConfig } from './config';
import { assertOneClickAllowed } from './signer';
import { findBestRoute, rankQuotes } from './quote';
import { TradeError } from './errors';
import { readHolderDiscountBps } from './holder';
import { pathCandidates, quotePath } from './pair-route';
import { draftTradeRecord, type TradeRecord } from './referral';
import { simulateSwap, type SwapSimulation } from './simulate';
import type { DiscoverOptions } from './pools';
import { fetchApiPools, hintsFromApiPools, unroutableNote } from './api-pools';
import type { Approval, Pool, Quote, SwapRequest } from './types';

/**
 * Server / agent entry point: plain async functions, no browser globals, no keys. Agents (and the API)
 * get an UNSIGNED transaction plus the approvals it needs and the ledger record to store; signing
 * happens elsewhere, by the wallet that owns the funds.
 */
export interface PrepareOptions extends BuildOptions {
  /** Partial config merged over the defaults (fee rate, treasury, routers). */
  config?: Partial<TradeConfig>;
  discover?: Omit<DiscoverOptions, 'quoteAsset'> & { pools?: Pool[] };
  /** Run eth_simulateV1 on the built tx (approvals included). Default false. */
  simulate?: boolean;
  /** ETH added to the trader's balance inside the simulation only (lets agents dry-run without funds). */
  simulateFundEth?: bigint;
  /** The user's own wallet will sign (with confirmation): refuse unless a real treasury is configured. */
  forSigning?: boolean;
  /** A server-held session signer would sign this (one-click): refuse unless RushrRouter is deployed AND
   *  audited (assertOneClickAllowed). Off in v0. */
  oneClick?: boolean;
  /** Rushr API base for `/tokens/:a/pools` hints (default https://api.rushr.trade); false disables the lookup. */
  apiUrl?: string | false;
  fetch?: typeof fetch;
}

export interface PreparedSwap {
  quote: Quote;
  /** Other quoted routes, best first (excluding `quote`). */
  alternatives: Quote[];
  tx: { chainId: number; to: Address; data: Hex; value: bigint };
  approvals: Approval[];
  commands: string[];
  deadline: bigint;
  /** Ledger row to store when the tx is submitted (fee, referral accrual, source). */
  record: TradeRecord;
  simulation?: SwapSimulation;
  warnings: string[];
}

export async function prepareSwap(client: PublicClient, req: SwapRequest, opts: PrepareOptions = {}): Promise<PreparedSwap> {
  const cfg = resolveConfig(opts.config);
  if (opts.forSigning || opts.oneClick) assertSignable(cfg);
  if (opts.oneClick) assertOneClickAllowed(cfg);
  let discover = opts.discover;
  let note: string | null = null;
  if (!discover?.pools && !discover?.apiPools && opts.apiUrl !== false) {
    const apiPools = await fetchApiPools(req.token, { apiUrl: opts.apiUrl || undefined, fetch: opts.fetch });
    if (apiPools) {
      discover = { ...discover, apiPools };
      note = unroutableNote(hintsFromApiPools(apiPools, req.quoteAsset));
    }
  }
  // The token's real market may be priced in another token (NVDAc against NVDA): quote the multi-hop route
  // ETH -> [USDG] -> pair -> token too, and keep whichever pays more.
  let route = await findBestRoute(client, req, cfg, discover).catch((e: unknown) => {
    if (e instanceof TradeError && e.code === 'NO_ROUTE') return e;
    throw e;
  });
  const pathPools = req.quoteAsset === 'ETH' ? await pathCandidates(client, req.token, discover?.apiPools, !(route instanceof TradeError)).catch(() => []) : [];
  if (pathPools.length) {
    const holderDiscountBps = route instanceof TradeError ? (req.holderDiscountBps ?? (await readHolderDiscountBps(client, req.trader, cfg))) : route.best.request.holderDiscountBps;
    const pq = await quotePath(client, { ...req, holderDiscountBps }, cfg, pathPools, { apiPools: (t) => fetchApiPools(t, { apiUrl: opts.apiUrl || undefined, fetch: opts.fetch }) }).catch(() => null);
    if (pq) route = route instanceof TradeError ? { best: pq, quotes: [pq], failures: [] } : (() => {
      const quotes = rankQuotes([...route.quotes, pq]);
      return { ...route, quotes, best: quotes[0]! };
    })();
  }
  if (route instanceof TradeError) throw route;
  const built = buildSwap(route.best, cfg, opts);
  const simulation = opts.simulate ? await simulateSwap(client, built, cfg, opts.simulateFundEth ? { fundEth: opts.simulateFundEth } : {}) : undefined;
  return {
    quote: route.best,
    alternatives: route.quotes.filter((q) => q !== route.best),
    tx: { chainId: TRADE_ADDRESSES.chainId, ...built.tx },
    approvals: built.approvals,
    commands: built.commands.map((c) => c.label),
    deadline: built.deadline,
    record: draftTradeRecord(route.best, cfg, built.tx.to, opts.now),
    simulation,
    warnings: note ? [...route.best.warnings, note] : route.best.warnings,
  };
}

/** JSON-safe copy (bigint → decimal string) for agent tool results, HTTP responses and logs. */
export function toJsonSafe<T>(value: T): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(toJsonSafe);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toJsonSafe(v)]));
  return value;
}
