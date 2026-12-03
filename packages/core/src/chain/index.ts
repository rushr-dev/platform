import type { Address } from 'viem';
import type { ChainConfig, LaunchpadId } from './config';
import { ROBINHOOD } from './robinhood';
import { ELYSIUM } from './elysium';

export type { ChainConfig } from './config';
export { setActiveChain, activeChain, chainKit, type ChainKit } from './active';
export { ELYSIUM, ELYSIUM_TOKENS, ELYSIUM_TOPICS, ELYSIUM_LAUNCHPADS, HYPE_USD_REFERENCE_POOLS, MONTRA_START_MCAP_NATIVE, MONTRA_GRADUATION_MCAP_NATIVE } from './elysium';

/** Robinhood Chain is the default everywhere a chain isn't given (every existing URL and row). */
export const DEFAULT_CHAIN_ID = 4663;

export const CHAINS: Record<number, ChainConfig> = {
  [ROBINHOOD.id]: ROBINHOOD,
  [ELYSIUM.id]: ELYSIUM,
};

/** The config for a chain id or slug; falls back to Robinhood Chain for undefined/empty input. Throws on an unknown chain. */
export function getChain(idOrSlug?: number | string | null): ChainConfig {
  if (idOrSlug == null || idOrSlug === '') return CHAINS[DEFAULT_CHAIN_ID]!;
  const n = typeof idOrSlug === 'number' ? idOrSlug : Number(idOrSlug);
  const byId = Number.isFinite(n) ? CHAINS[n] : undefined;
  const found = byId ?? Object.values(CHAINS).find((c) => c.slug === String(idOrSlug).toLowerCase());
  if (!found) throw new Error(`Unknown chain: ${idOrSlug}`);
  return found;
}

export function isKnownChain(id: number): boolean {
  return id in CHAINS;
}

/** Launchpad for a v4 hook on a given chain (hooks are per chain: the same address can mean different things). */
export function launchpadForHookOn(chain: ChainConfig, hook: Address): LaunchpadId | null {
  const h = hook.toLowerCase() as Address;
  for (const lp of chain.launchpads) if (lp.hooks?.includes(h)) return lp.id;
  return null;
}
