import type { SolanaPoller } from './poller';

/** Bindings and vars of the Solana indexer deployment (`wrangler … --env solana`, entry solana/index.ts). */
export interface SolanaEnv {
  /** Always SOLANA.id (792703809). */
  CHAIN_ID: string;
  /** Postgres for this chain's market data (its own Neon database, same schema as the EVM ones). */
  DATABASE_URL?: string;
  HYPERDRIVE?: Hyperdrive;
  /** Solana JSON-RPC (Helius or another provider; secret). */
  SOLANA_RPC_URL: string;
  /** The provider's websocket endpoint for logsSubscribe (secret). */
  SOLANA_WS_URL: string;
  /** Pyth Hermes base URL for SOL/USD (default https://hermes.pyth.network). */
  PYTH_HERMES_URL?: string;
  /** "1" turns ingestion on. Anything else: the worker serves its API but never subscribes. */
  SOLANA_INGEST?: string;
  /** Bearer token for /admin/* (secret). */
  ADMIN_TOKEN?: string;
  CHAIN_POLLER: DurableObjectNamespace<SolanaPoller>;
}

export const solanaPoller = (env: SolanaEnv) => env.CHAIN_POLLER.get(env.CHAIN_POLLER.idFromName('main-apac'), { locationHint: 'apac' });

export function solanaDbUrl(env: Pick<SolanaEnv, 'HYPERDRIVE' | 'DATABASE_URL'>): string {
  const url = env.HYPERDRIVE?.connectionString ?? env.DATABASE_URL;
  if (!url) throw new Error('No database configured: set DATABASE_URL');
  return url;
}
