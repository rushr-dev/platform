import type { Address, Hex } from 'viem';

export type LaunchpadId =
  | 'doppler' | 'liftfun' | 'pons' | 'pons-v3' | 'vorta' | 'qhooks' // Robinhood Chain
  | 'montra' // Elysium
  | 'uniswap-v4' | 'uniswap-v3' | 'uniswap-v2';

export interface Launchpad {
  id: LaunchpadId;
  name: string;
  /** Contract users call to launch. */
  launcher?: Address;
  /** Uniswap v4 hook address on launched pools (identifies the launchpad from Initialize alone). */
  hooks?: Address[];
  /** Approx. launches per 12h when recorded, for prioritising. */
  launchesPer12h: number;
  /** How trades are observed. */
  trades: 'v4-swap' | 'pons-curve';
  notes: string;
}

/**
 * Everything the indexer, API and web need to know about one chain.
 *
 * Rushr runs one indexer deployment (and one market-data database) per chain, each started with
 * `CHAIN_ID`. Social data (members, calls, follows) is shared and carries a `chain` column.
 * Add a chain by writing `chain/<name>.ts` with a `ChainConfig` and listing it in `chain/index.ts`.
 * All addresses are lowercase.
 */
export interface ChainConfig {
  id: number;
  /** Short id used in URLs and logs, e.g. 'robinhood', 'elysium'. */
  slug: string;
  name: string;
  /** Gas token symbol, e.g. 'ETH', 'HYPE'. Native is always address 0x0 in v4 pools. */
  nativeSymbol: string;
  nativeDecimals: number;
  publicRpc: string;
  explorer: string;
  /** Measured average block time. */
  blockTimeSeconds: number;
  /** Blocks to wait before treating a block as final. */
  confirmations: number;

  /** Wrapped native token (WETH, WHYPE). */
  wrappedNative: Address;
  /** Main USD stablecoin used for USD prices. */
  stable: { address: Address; symbol: string; decimals: number };
  /** Tokens new launches are priced against (native first). */
  priceQuotes: Address[];
  /** Busiest native/stable v4 pools: their swaps give the on-chain native/USD price. Hookless pools first. */
  nativeUsdReferencePools: Hex[];
  /** Native/USD prices outside this range are ignored as bad prints (default [100, 100_000], fits ETH). */
  nativeUsdRange?: [number, number];

  uniswap: {
    v4: {
      /** Uniswap v4 PoolManagers to index. The first is the canonical one Rushr trades through. */
      poolManagers: Address[];
      positionManager?: Address;
      universalRouter?: Address;
      quoter?: Address;
    };
    v3Factories: Address[];
    v2Factories: Address[];
    permit2: Address;
  };
  /** v2/v3-style factories mapped to the venue name DexScreener uses. Pools of unlisted factories are still indexed as 'other'. */
  pairFactories: Record<Address, { venue: string; kind: 'v3' | 'v2' }>;

  launchpads: Launchpad[];
  /** Platforms that go straight to a v4 pool with their own hook; labels only (hook → platform). */
  v4Platforms: Record<Address, { id: string; name: string }>;
  /** Contracts that move tokens for users; never treated as a trader or holder. */
  infraAddresses: Address[];
  burnAddresses: Address[];

  /** Chain-specific features. Code paths for these only run where they are on. */
  features: {
    /** Robinhood tokenized stocks (TransferWithScaledUI, stock numeraires). */
    stocks: boolean;
    /** Rushr trading (router, fees, cashback) is live on this chain. */
    trading: boolean;
    /** Sync jobs for partner launchpads with their own APIs. */
    ponsTax: boolean;
    qhooks: boolean;
    liftfun: boolean;
    fomo: boolean;
    /** x402 paid data settles on this chain. */
    x402: boolean;
  };
}

export const BURN_ADDRESSES_COMMON: Address[] = [
  '0x0000000000000000000000000000000000000000',
  '0x000000000000000000000000000000000000dead',
];
