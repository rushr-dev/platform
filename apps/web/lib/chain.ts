/**
 * The chain this web build serves. One build per chain: app.rushr.trade is Robinhood Chain (default),
 * elysium.rushr.trade is built with NEXT_PUBLIC_CHAIN=elysium and its own NEXT_PUBLIC_API_URL. Kept as plain
 * data (no viem) so it stays out of the way of the client bundle; addresses mirror @rushr/core's chain registry.
 */
export interface WebChain {
  slug: 'robinhood' | 'elysium';
  name: string;
  nativeSymbol: string;
  /** address (lowercase) → symbol, for quote labels. */
  quoteLabels: Record<string, string>;
  /** Block explorer base URL (/tx/…, /address/…, /token/…). */
  explorer: string;
  /** DexScreener chain slug, or null where DexScreener doesn't list the chain. */
  dexscreener: string | null;
  /** Read-only: market data only, no trading, wallet or members on this chain yet. */
  readOnly: boolean;
  /** Where the other chains' terminals live, for the chain switch. */
  appUrl: string;
}

const NATIVE = '0x0000000000000000000000000000000000000000';

export const CHAINS: Record<WebChain['slug'], WebChain> = {
  robinhood: {
    slug: 'robinhood',
    name: 'Robinhood Chain',
    nativeSymbol: 'ETH',
    quoteLabels: {
      [NATIVE]: 'ETH',
      '0x0bd7d308f8e1639fab988df18a8011f41eacad73': 'WETH',
      '0x5fc5360d0400a0fd4f2af552add042d716f1d168': 'USDG',
      '0x4a0e65a3eccec6dbe60ae065f2e7bb85fae35eea': 'SPCX',
      '0x5e81213613b6b86eab4c6c50d718d34359459786': 'TTWO',
      '0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec': 'NVDA',
    },
    explorer: 'https://robinhoodchain.blockscout.com',
    dexscreener: 'robinhood',
    readOnly: false,
    appUrl: 'https://app.rushr.trade',
  },
  elysium: {
    slug: 'elysium',
    name: 'Elysium',
    nativeSymbol: 'HYPE',
    quoteLabels: {
      [NATIVE]: 'HYPE',
      '0xba876237b0f021a6c6d852d6c26e107997cc5e81': 'WHYPE',
      '0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65': 'USDC',
      '0xe45a355d9e9cad2ad85f2d03e3ee3102a036acf0': 'KNTQ',
      '0x063f7cc5339f92a5fd7baf3d22233044fda1f327': 'MONTRA',
    },
    explorer: 'https://elysium.kinetiq.xyz/explorer',
    dexscreener: null,
    readOnly: true,
    appUrl: 'https://elysium.rushr.trade',
  },
};

export const CHAIN: WebChain = CHAINS[process.env.NEXT_PUBLIC_CHAIN === 'elysium' ? 'elysium' : 'robinhood'];
