import type { ChainPoller } from './poller';
import type { LiveFeed } from './feed';
import type { Backfiller } from './backfill';
import type { Gateway } from './gateway';
import type { RpcBudget, TokenHydrator } from './hydrator';
import { getChain, setActiveChain, type ChainConfig } from '@rushr/core';
import { TRADE_CHAINS } from '@rushr/trade/addresses';
import { setTradeChain } from '@rushr/trade/config';

export interface Env {
  CHAIN_ID: string;
  BLOCKSCOUT_API: string;
  RPC_URL: string;
  /**
   * Elysium's RPC, on the home (Robinhood) worker only: its trade ledger verifies Elysium trades (receipts and call
   * traces). Unset: Elysium trades are refused.
   */
  ELYSIUM_RPC_URL?: string;
  /** Elysium's API (default https://api-elysium.rushr.trade): HYPE/USD for cashback totals, Elysium token prices for calls. */
  ELYSIUM_API_URL?: string;
  /** "1": serve POST /leaderboard/aggs (the home board reads this chain's PnL through it). */
  LEADERBOARD_AGGS_ENABLED?: string;
  /** "1": serve POST /wallets/trades (the home worker's following-trades list reads this chain through it). */
  WALLET_TRADES_ENABLED?: string;
  /**
   * '1' on a non-home chain's indexer (Elysium): /v1 serves only the agent trade API (quotes, unsigned builds,
   * token safety) for this chain. Members, keys, social and the ledger stay on the home API; agent keys are
   * checked there (GET /v1/me/identity on HOME_API_URL).
   */
  AGENT_TRADE_ONLY?: string;
  /** The home (Robinhood Chain) API, for agent sign-in in trade-only mode. Default https://api.rushr.trade. */
  HOME_API_URL?: string;
  /** Robinhood Chain RPC on other chains' workers, for $RUSHR holder discounts (default: Robinhood Chain's public RPC). */
  HOME_RPC_URL?: string;
  /** Override for the chain's public RPC (treasury balances on /transparency; tests point it nowhere). */
  PUBLIC_RPC_URL?: string;
  /** Bearer token for /admin/* in production (wrangler secret). */
  ADMIN_TOKEN?: string;
  DATABASE_URL?: string;
  /** First run only: how many blocks before head to start from (default 33000 ≈ 1h). */
  START_BLOCKS_BACK?: string;
  HYPERDRIVE?: Hyperdrive;
  /** '1': stream v3/v2 swaps of tracked pools over the socket (address-filtered). Otherwise polling only (~2-4s). */
  LIVE_PAIRS?: string;
  /**
   * '1': sync lift.fun bonding progress and graduations from its API (crons and /admin/liftfun/*), and
   * show lift.fun tokens in Almost bonded. Off by default: existing lift.fun tokens stay in New/Migrated.
   */
  LIFTFUN_ENABLED?: string;
  /** '0' turns off the QHooks launch sync (qhooks-sync.ts: bonding progress, tagging). On by default. */
  QHOOKS_SYNC?: string;
  /** fomoapi.io key (secret): FOMO theses and big trades for chart markers (fomo.ts). Unset = off. */
  FOMOAPI_KEY?: string;
  /** Minutes between FOMO polls (default 2). */
  FOMO_POLL_MINUTES?: string;
  /** Cap on pools in the pair-swap socket subscription (default 75). */
  PAIR_SUB_MAX?: string;
  /** X app-only bearer token (secret) for X calls (xcalls.ts): recent search of posts with a token's address. Unset = off. */
  X_BEARER_TOKEN?: string;
  /** Most X reads may cost per UTC day, in US dollars (default 5). */
  X_DAILY_CAP_USD?: string;
  /** x402 paid data (x402.ts): Priors facilitator merchant key (secret). Unset = paid routes answer 503. */
  PRIORS_API_KEY?: string;
  /** Where x402 payments go (USDG on Robinhood Chain): the address registered with the facilitator. */
  X402_PAY_TO?: string;
  /** Facilitator base URL (default https://facilitator.priors.trade). */
  X402_FACILITATOR_URL?: string;
  CHAIN_POLLER: DurableObjectNamespace<ChainPoller>;
  LIVE_FEED: DurableObjectNamespace<LiveFeed>;
  BACKFILLER: DurableObjectNamespace<Backfiller>;
  /** Realtime v2 gateways (docs/realtime.md). */
  GATEWAY: DurableObjectNamespace<Gateway>;
  /** Read-through hydration, one per token, and its global rate limit. */
  HYDRATOR: DurableObjectNamespace<TokenHydrator>;
  RPC_BUDGET: DurableObjectNamespace<RpcBudget>;
  ENRICH_QUEUE: Queue<EnrichMessage>;
  /** Token metadata only, so new launches get icons without waiting behind signal recomputes. */
  METADATA_QUEUE: Queue<EnrichMessage>;
}

export type EnrichMessage =
  | { kind: 'wallet-funding'; wallet: string }
  | { kind: 'token-signals'; token: string; /** Recompute even if fresh (admin backfills after a rule change). */ force?: boolean }
  /** Fill a trade-ledger row from the chain (POST /v1/trades). */
  | { kind: 'trade-confirm'; tx: string; attempt?: number }
  | {
      kind: 'token-metadata';
      token: string;
      /** Only check DexScreener (no RPC): used for periodic retries. */
      dexOnly?: boolean;
      /** Follow-up number for launches whose metadata wasn't loadable yet (see METADATA_RETRY_S). */
      attempt?: number;
    };

/**
 * The poller, pinned to Asia-Pacific next to the database (Neon, Singapore). Durable Objects live
 * where they were first created and never move, so this is a new instance; 'main' (created in the
 * US) is the retired one, stopped via /admin/poller-legacy/stop.
 */
export const poller = (env: Env) => env.CHAIN_POLLER.get(env.CHAIN_POLLER.idFromName('main-apac'), { locationHint: 'apac' });

/** Pool-history backfill queue (a Backfiller instance of its own), next to the database. */
export const poolHistory = (env: Env) => env.BACKFILLER.get(env.BACKFILLER.idFromName('pools'), { locationHint: 'apac' });

/** Positions rebuild (a Backfiller instance of its own). */
export const positionsJob = (env: Env) => env.BACKFILLER.get(env.BACKFILLER.idFromName('positions'), { locationHint: 'apac' });

/** Gap backfill after a jump to live (Poller.jump): swaps, launches and transfers of the skipped blocks. */
export const gapJob = (env: Env) => env.BACKFILLER.get(env.BACKFILLER.idFromName('gap'), { locationHint: 'apac' });

/** Full-history holder backfill queue (a Backfiller instance of its own), next to the database. */
export const holderHistory = (env: Env) => env.BACKFILLER.get(env.BACKFILLER.idFromName('holders'), { locationHint: 'apac' });

export function dbUrl(env: Env): string {
  const url = env.HYPERDRIVE?.connectionString ?? env.DATABASE_URL;
  if (!url) throw new Error('No database configured: set HYPERDRIVE binding or DATABASE_URL');
  return url;
}

/**
 * Select this deployment's chain from CHAIN_ID (unset/empty = Robinhood Chain). Called at every entry point
 * (requests, cron, queues, each Durable Object), so chain-aware code (core chain/active.ts) reads the right
 * chain. A worker only ever runs one chain, so this is idempotent.
 */
export function useChain(env: Pick<Env, 'CHAIN_ID'>): ChainConfig {
  const chain = getChain(env.CHAIN_ID || undefined);
  setActiveChain(chain);
  // @rushr/trade follows the same chain (its router, Permit2, treasury): one chain per worker, so no
  // per-request switching. Chains Rushr doesn't trade on keep the default.
  if (TRADE_CHAINS[chain.id]) setTradeChain(chain.id);
  return chain;
}
