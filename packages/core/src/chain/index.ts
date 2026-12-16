import type { Address } from 'viem';
import type { ChainConfig, LaunchpadId } from './config';
import { ROBINHOOD } from './robinhood';
import { ELYSIUM } from './elysium';
import { SOLANA, type SolanaChainConfig } from './solana';
import type { ChainKind } from './address';

export type { ChainConfig } from './config';
export { setActiveChain, activeChain, chainKit, type ChainKit } from './active';
export { SOLANA, SOLANA_PROGRAMS, WSOL_MINT, USDC_MINT, type SolanaChainConfig, type SolanaLaunchpadId, type SolanaDex } from './solana';
export * from './address';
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

/**
 * `CHAINS` and `getChain` are EVM-only: everything that reads Uniswap, Permit2 or ABI-shaped config keeps using
 * them unchanged. Code that only needs a chain's identity (slug, name, explorer, family) uses the helpers
 * below, which include non-EVM chains (Solana).
 */
export type AnyChain = (ChainConfig & { kind?: 'evm' }) | SolanaChainConfig;

export const ALL_CHAINS: Record<number, AnyChain> = { ...CHAINS, [SOLANA.id]: SOLANA };

/** Like getChain, but also finds non-EVM chains. Throws on an unknown chain. */
export function getAnyChain(idOrSlug?: number | string | null): AnyChain {
  if (idOrSlug == null || idOrSlug === '') return CHAINS[DEFAULT_CHAIN_ID]!;
  const n = typeof idOrSlug === 'number' ? idOrSlug : Number(idOrSlug);
  const byId = Number.isFinite(n) ? ALL_CHAINS[n] : undefined;
  const found = byId ?? Object.values(ALL_CHAINS).find((c) => c.slug === String(idOrSlug).toLowerCase());
  if (!found) throw new Error(`Unknown chain: ${idOrSlug}`);
  return found;
}

export const isSolanaChainId = (id: number | string | null | undefined): boolean => Number(id) === SOLANA.id;

/** The chain family of a chain id (EVM unless it's Solana). */
export function chainKind(id: number | string | null | undefined): ChainKind {
  return isSolanaChainId(id) ? 'solana' : 'evm';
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
