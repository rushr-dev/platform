import type { Address } from 'viem';
import { QUOTES, UNISWAP, NATIVE_ETH } from '@rushr/core/chain/robinhood';

/** Venues Rushr can route on a chain. */
export type TradeVenue = 'uniswap-v4' | 'uniswap-v3' | 'uniswap-v2' | 'pons-curve';

/**
 * Trading contracts on one chain. Field names are historical: `eth` is the chain's native gas token (address 0x0),
 * `weth` its wrapped version and `usdg` its main stablecoin; the quote assets 'ETH' and 'USDG' in this package mean
 * "native" and "stable" on whichever chain is active.
 */
export interface TradeChain {
  chainId: number;
  /** Symbol shown to people for the native asset ('ETH', 'HYPE'). */
  nativeSymbol: string;
  eth: Address;
  weth: Address;
  usdg: Address;
  /** The stablecoin's symbol ('USDG', 'USDC'). */
  stableSymbol: string;
  permit2: Address;
  universalRouter: Address;
  universalRouterLegacy: Address;
  v4: { poolManager: Address; positionManager: Address; quoter: Address; stateView: Address };
  v3: { factory: Address; quoterV2: Address };
  v2: { factory: Address; router02: Address };
  pons: { factory: Address };
  /** Venues pool discovery may return on this chain. */
  venues: readonly TradeVenue[];
  explorer: string;
}

const ZERO: Address = '0x0000000000000000000000000000000000000000';

/**
 * Robinhood Chain (4663). Uniswap entries come from Uniswap's official deployment list
 * (developers.uniswap.org/deployments.json, 2026-11-04) and were checked on-chain on 2026-11-12.
 * Both Universal Routers embed only the FIRST v3 and v2 factory below (verified in bytecode), so pools
 * of other factories/forks cannot be routed through them.
 */
export const ROBINHOOD_TRADE: TradeChain = {
  chainId: 4663,
  nativeSymbol: 'ETH',
  eth: NATIVE_ETH,
  weth: QUOTES.WETH,
  usdg: QUOTES.USDG,
  stableSymbol: 'USDG',
  permit2: UNISWAP.permit2,
  /** Universal Router v2.1.2, Uniswap's official deployment for 4663. */
  universalRouter: '0x204faca1764b154221e35c0d20abb3c525710498',
  /** Older Universal Router in the core registry; same factories embedded, busier on-chain. */
  universalRouterLegacy: UNISWAP.v4.universalRouter,
  v4: {
    poolManager: UNISWAP.v4.poolManager,
    positionManager: UNISWAP.v4.positionManager,
    quoter: UNISWAP.v4.quoter,
    stateView: '0xf3334192d15450cdd385c8b70e03f9a6bd9e673b',
  },
  v3: {
    factory: '0x1f7d7550b1b028f7571e69a784071f0205fd2efa',
    quoterV2: '0x33e885ed0ec9bf04ecfb19341582aadcb4c8a9e7',
  },
  v2: {
    factory: '0x8bceaa40b9acdfaedf85adf4ff01f5ad6517937f',
    router02: '0x89e5db8b5aa49aa85ac63f691524311aeb649eba',
  },
  pons: {
    /** PONS launch factory: getLaunchedToken(token) -> (token, curve, creator, ...). */
    factory: '0x7ed598bcef8bd9edd8c97a195c6d13f40801ec7e',
  },
  venues: ['uniswap-v4', 'uniswap-v3', 'uniswap-v2', 'pons-curve'],
  explorer: 'https://robinhoodchain.blockscout.com',
};

/**
 * Elysium (99901), native HYPE. Every address is Uniswap's official, 'labs-supported' Elysium deployment
 * (developers.uniswap.org/deployments.json, checked 2026-12-05). The Universal Router is v2.1.2, the same version
 * as on Robinhood Chain (bytecode identical apart from Elysium's PoolManager, PositionManager and WHYPE).
 * Routing is v4 only for now: every Montra pool is a v4 pool, and v2/v3 routes would depend on which factories
 * this router has compiled in.
 */
export const ELYSIUM_TRADE: TradeChain = {
  chainId: 99901,
  nativeSymbol: 'HYPE',
  eth: NATIVE_ETH,
  weth: '0xba876237b0f021a6c6d852d6c26e107997cc5e81', // WHYPE
  usdg: '0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65', // USDC (6 decimals)
  stableSymbol: 'USDC',
  permit2: '0x000000000022d473030f116ddee9f6b43ac78ba3',
  universalRouter: '0xa13f7611115752deb2b13813bdde16a5073e4b45',
  /** Uniswap's newer UniversalRouter v2.2 on Elysium; not used to build trades. */
  universalRouterLegacy: '0x1b341fdd55d56f8e08409a2c25ddfad93eb03c1a',
  v4: {
    poolManager: '0xe2e105d3f7209a9da11f83ccf3e7398a753823f1',
    positionManager: '0x1d1c51b9d07fd27d36412a2b66cc23d19eb3e518',
    quoter: '0x379f556c5a748bd7cc9baf0f7a344094ac1814f5',
    stateView: '0x27ed73ae0652fdcf71d6793412a7525f32be9dfe',
  },
  v3: {
    factory: '0x1707327f626496a7b5b3872e7e4d2879df7d7a9f',
    quoterV2: '0x204faca1764b154221e35c0d20abb3c525710498',
  },
  v2: {
    factory: '0xbbbcc62853a5fa27b93d6bab3e6f7ce841e25df2',
    router02: '0xe783de89a7f0408687f051e3e6d0beb62719ebad',
  },
  pons: { factory: ZERO },
  venues: ['uniswap-v4'],
  explorer: 'https://elysium.kinetiq.xyz/explorer',
};

export const TRADE_CHAINS: Readonly<Record<number, TradeChain>> = { 4663: ROBINHOOD_TRADE, 99901: ELYSIUM_TRADE };

/** A chain's trading contracts; throws for a chain Rushr doesn't trade on. */
export function tradeChainOf(chainId: number): TradeChain {
  const c = TRADE_CHAINS[chainId];
  if (!c) throw new Error(`Rushr doesn't trade on chain ${chainId}`);
  return c;
}

/**
 * The active chain's trading contracts. A live binding: `setTradeChain` (config.ts) swaps it, and every importer
 * sees the new value. The web app sets it once per page load (switching chains reloads); code that handles several
 * chains at once (the indexer's ledger) passes a chain explicitly with `tradeChainOf` instead.
 */
export let TRADE_ADDRESSES: TradeChain = ROBINHOOD_TRADE;

/** Point TRADE_ADDRESSES at a chain. Use `setTradeChain` from config.ts, which also switches the fee config. */
export function setTradeAddresses(chainId: number): void {
  TRADE_ADDRESSES = tradeChainOf(chainId);
}

export const UR_MSG_SENDER: Address = '0x0000000000000000000000000000000000000001';
export const UR_ADDRESS_THIS: Address = '0x0000000000000000000000000000000000000002';

/** Standard Uniswap v3 fee tiers on this chain's factory. */
export const V3_FEE_TIERS = [100, 500, 3000, 10000] as const;
/** Hookless v4 pools commonly use these (fee, tickSpacing) pairs. */
export const V4_STANDARD_POOLS = [
  { fee: 100, tickSpacing: 1 },
  { fee: 500, tickSpacing: 10 },
  { fee: 3000, tickSpacing: 60 },
  { fee: 10000, tickSpacing: 200 },
] as const;
