/**
 * The chains the terminal shows. One site (app.rushr.trade) serves every chain: the visitor picks one in the
 * trenches' chain menu, which stores it in the `rushr_chain` cookie and reloads. `?chain=elysium` on any terminal
 * link sets the same cookie (middleware.ts), so links can point at a chain.
 *
 * Each chain has its own indexer API. Market data (tokens, trades, candles, holders, search, the live feed) comes
 * from the chosen chain's API; members, wallets, trading, cashback and $RUSHR stay on Robinhood Chain, Rushr's
 * home chain (HOME_API_URL in lib/api.ts).
 *
 * Kept as plain data (no viem) so it stays out of the way of the client bundle; addresses mirror @rushr/core's
 * chain registry.
 */
export type ChainSlug = 'robinhood' | 'elysium';

export interface WebChain {
  /** EVM chain id (4663, 99901). */
  id: number;
  slug: ChainSlug;
  name: string;
  /** Short label for the chain menu. */
  short: string;
  nativeSymbol: string;
  /** address (lowercase) → symbol, for quote labels. */
  quoteLabels: Record<string, string>;
  /** Block explorer base URL (/tx/…, /address/…, /token/…). */
  explorer: string;
  /** DexScreener chain slug, or null where DexScreener doesn't list the chain. */
  dexscreener: string | null;
  /** Read-only: market data only, no trading or calls on this chain yet. */
  readOnly: boolean;
  /** This chain's indexer API. */
  apiUrl: string;
  /** Launchpads the trenches filter offers. */
  launchpads: readonly string[];
  /** Dot colour in the chain menu. */
  color: string;
}

const NATIVE = '0x0000000000000000000000000000000000000000';
export const CHAIN_COOKIE = 'rushr_chain';

export const CHAINS: Record<ChainSlug, WebChain> = {
  robinhood: {
    id: 4663,
    slug: 'robinhood',
    name: 'Robinhood Chain',
    short: 'Robinhood',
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
    apiUrl: process.env.NEXT_PUBLIC_API_URL ?? 'https://api.rushr.trade',
    launchpads: ['uniswap-v4', 'pons', 'pons-v3', 'qhooks'],
    color: '#CCFF00',
  },
  elysium: {
    id: 99901,
    slug: 'elysium',
    name: 'Elysium',
    short: 'Elysium',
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
    // Trading on Elysium turns on with NEXT_PUBLIC_ELYSIUM_TRADING=1 (its ledger, fees and cashback must be live first).
    readOnly: process.env.NEXT_PUBLIC_ELYSIUM_TRADING !== '1',
    apiUrl: process.env.NEXT_PUBLIC_API_URL_ELYSIUM ?? 'https://api-elysium.rushr.trade',
    launchpads: ['montra', 'uniswap-v4'],
    color: '#7DD3C0',
  },
};

export const HOME_CHAIN = CHAINS.robinhood;

/**
 * Chains switched on in this build. Elysium joins with NEXT_PUBLIC_ELYSIUM=1 once its indexer is live; until
 * then the chain menu hides it and a stale cookie or ?chain=elysium falls back to Robinhood Chain.
 */
export const LIVE_CHAINS: WebChain[] = [HOME_CHAIN, ...(process.env.NEXT_PUBLIC_ELYSIUM === '1' ? [CHAINS.elysium] : [])];

/** A cookie or query value → a live chain (anything unknown or switched off is Robinhood Chain). */
export const chainOf = (slug: string | null | undefined): WebChain => LIVE_CHAINS.find((c) => c.slug === slug) ?? HOME_CHAIN;

/**
 * The chain of this page load, for code outside React render (fetches, sockets, module constants). In the
 * browser it's read once from the cookie: switching chains reloads the page. On the server it's always the home
 * chain, so server code passes the request's chain explicitly (chainFromCookies in lib/chain-server.ts), and
 * render code uses useChain() so the server HTML and the browser agree.
 */
export const CHAIN: WebChain =
  typeof document === 'undefined' ? HOME_CHAIN : chainOf(document.cookie.match(/(?:^|;\s*)rushr_chain=([a-z]+)/)?.[1]);

/** Switch chains: remember the choice for a year and reload into the trenches. */
export function switchChain(slug: ChainSlug) {
  document.cookie = `${CHAIN_COOKIE}=${slug}; path=/; max-age=31536000; samesite=lax${location.protocol === 'https:' ? '; secure' : ''}`;
  location.assign('/trenches');
}

export const explorerOf = (c: WebChain) => c.explorer;
export const dexscreenerOf = (c: WebChain, token: string) => (c.dexscreener ? `https://dexscreener.com/${c.dexscreener}/${token}` : null);
