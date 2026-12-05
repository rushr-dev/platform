import { defineChain } from 'viem';
import { ROBINHOOD_CHAIN } from '@rushr/core/chain/robinhood';
import { ELYSIUM } from '@rushr/core/chain/elysium';

/** viem chain definition for Robinhood Chain (multicall3 verified on-chain 2026-11-12). */
export const robinhoodChain = defineChain({
  id: ROBINHOOD_CHAIN.id,
  name: ROBINHOOD_CHAIN.name,
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [ROBINHOOD_CHAIN.publicRpc] } },
  blockExplorers: { default: { name: 'Blockscout', url: ROBINHOOD_CHAIN.explorer } },
  contracts: { multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } },
});

/** viem chain definition for Elysium (multicall3 at the canonical address, checked on-chain 2026-12-05). */
export const elysiumChain = defineChain({
  id: ELYSIUM.id,
  name: ELYSIUM.name,
  nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
  rpcUrls: { default: { http: [ELYSIUM.publicRpc] } },
  blockExplorers: { default: { name: 'Elysium Explorer', url: ELYSIUM.explorer } },
  contracts: { multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } },
});

/** The viem chain for a chain id Rushr trades on. */
export function viemChainOf(chainId: number) {
  if (chainId === elysiumChain.id) return elysiumChain;
  if (chainId === robinhoodChain.id) return robinhoodChain;
  throw new Error(`Rushr doesn't trade on chain ${chainId}`);
}
