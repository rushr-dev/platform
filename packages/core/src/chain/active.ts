import type { Address, Hex } from 'viem';
import type { ChainConfig, LaunchpadId } from './config';
import { ROBINHOOD, STOCK_QUOTES } from './robinhood';
import { ELYSIUM_TOPICS } from './elysium';

/**
 * The chain this process works on. Each indexer deployment runs exactly one chain (CHAIN_ID), so it is set
 * once at startup with `setActiveChain(getChain(env.CHAIN_ID))`; everything that used to read Robinhood
 * constants reads `chainKit()` instead. Unset, it is Robinhood Chain, so existing code and tests behave as before.
 */
let active: ChainConfig = ROBINHOOD;

export function setActiveChain(chain: ChainConfig): void {
  active = chain;
}

export function activeChain(): ChainConfig {
  return active;
}

/** Lookups derived from a ChainConfig, built once per chain. */
export interface ChainKit {
  chain: ChainConfig;
  native: Address;
  wrapped: Address;
  stable: Address;
  stableDecimals: number;
  nativeDecimals: number;
  /** Native/USD sanity range for prices read from swaps. */
  nativeUsdRange: [number, number];
  /** Native and its wrapped token: both priced at the native/USD rate. */
  nativeLike: Set<string>;
  /** Native, wrapped native, stable: what a quote-token's own page can trade against. */
  coreQuotes: Set<string>;
  /** Every token new launches are priced against (plus stock numeraires where stocks are on). */
  quoteSet: Set<string>;
  infra: Set<string>;
  burn: Set<string>;
  poolManagers: Set<string>;
  launchers: Map<string, LaunchpadId>;
  launchpadForHook(hook: string): LaunchpadId | null;
  /** Montra events, on chains with a Montra launchpad. */
  montra: { launcher: Address; hook: Address; tokenLaunched: Hex; graduated: Hex } | null;
}

const NATIVE: Address = '0x0000000000000000000000000000000000000000';
const kits = new Map<number, ChainKit>();

export function chainKit(chain: ChainConfig = active): ChainKit {
  const cached = kits.get(chain.id);
  if (cached && cached.chain === chain) return cached;
  const lc = (a: string) => a.toLowerCase();
  const hookToPad = new Map<string, LaunchpadId>();
  for (const lp of chain.launchpads) for (const h of lp.hooks ?? []) hookToPad.set(lc(h), lp.id);
  const montraPad = chain.launchpads.find((l) => l.id === 'montra');
  const kit: ChainKit = {
    chain,
    native: NATIVE,
    wrapped: lc(chain.wrappedNative) as Address,
    stable: lc(chain.stable.address) as Address,
    stableDecimals: chain.stable.decimals,
    nativeDecimals: chain.nativeDecimals,
    nativeUsdRange: chain.nativeUsdRange ?? [100, 100_000],
    nativeLike: new Set([NATIVE, lc(chain.wrappedNative)]),
    coreQuotes: new Set([NATIVE, lc(chain.wrappedNative), lc(chain.stable.address)]),
    quoteSet: new Set([...chain.priceQuotes.map(lc), ...(chain.features.stocks ? Object.values(STOCK_QUOTES).map(lc) : [])]),
    // The chain's own Uniswap plumbing is always infra, so a router can never be credited as a trader even
    // if a chain config forgets to list it (Elysium's Universal Router was missing until 9 Dec 2026).
    infra: new Set(
      [
        ...chain.infraAddresses,
        ...chain.uniswap.v4.poolManagers,
        chain.uniswap.v4.positionManager,
        chain.uniswap.v4.universalRouter,
        chain.uniswap.permit2,
      ].filter((a): a is Address => !!a).map(lc),
    ),
    burn: new Set(chain.burnAddresses.map(lc)),
    poolManagers: new Set(chain.uniswap.v4.poolManagers.map(lc)),
    launchers: new Map(chain.launchpads.filter((l) => l.launcher).map((l) => [lc(l.launcher!), l.id] as const)),
    launchpadForHook: (hook) => hookToPad.get(lc(hook)) ?? null,
    montra:
      montraPad?.launcher && montraPad.hooks?.[0]
        ? { launcher: lc(montraPad.launcher) as Address, hook: lc(montraPad.hooks[0]) as Address, tokenLaunched: ELYSIUM_TOPICS.montraTokenLaunched, graduated: ELYSIUM_TOPICS.montraGraduated }
        : null,
  };
  kits.set(chain.id, kit);
  return kit;
}
