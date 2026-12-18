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
export type ChainSlug = 'robinhood' | 'elysium' | 'solana';

export interface WebChain {
  /** Chain id: EVM (4663, 99901), or Rushr's internal id for Solana (792703809, Relay's). */
  id: number;
  /**
   * Address family. Solana addresses are base58 and case-sensitive: never lowercase them, and validate with
   * isChainAddress rather than a 0x regex. Solana has no trading yet (no viem chain, no Privy wallet).
   */
  kind: 'evm' | 'solana';
  slug: ChainSlug;
  name: string;
  /** Short label for the chain menu. */
  short: string;
  nativeSymbol: string;
  /** address → symbol, for quote labels (lowercase keys: quoteLabel lowercases before the lookup). */
  quoteLabels: Record<string, string>;
  /** Block explorer base URL (/tx/…, /address/…, /token/…). */
  explorer: string;
  /** DexScreener chain slug, or null where DexScreener doesn't list the chain. */
  dexscreener: string | null;
  /** Read-only: market data only, no trading on this chain yet. */
  readOnly: boolean;
  /** Calls (callouts) can be posted and are shown on this chain's token pages and trenches. */
  calls: boolean;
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
    kind: 'evm',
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
    calls: true,
    apiUrl: process.env.NEXT_PUBLIC_API_URL ?? 'https://api.rushr.trade',
    launchpads: ['uniswap-v4', 'pons', 'pons-v3', 'qhooks'],
    color: '#CCFF00',
  },
  elysium: {
    id: 99901,
    kind: 'evm',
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
    calls: process.env.NEXT_PUBLIC_ELYSIUM_TRADING === '1',
    apiUrl: process.env.NEXT_PUBLIC_API_URL_ELYSIUM ?? 'https://api-elysium.rushr.trade',
    launchpads: ['montra', 'uniswap-v4'],
    color: '#7DD3C0',
  },
  solana: {
    id: 792703809,
    kind: 'solana',
    slug: 'solana',
    name: 'Solana',
    short: 'Solana',
    nativeSymbol: 'SOL',
    quoteLabels: {
      // wSOL and USDC mints (lowercased, see quoteLabels).
      so11111111111111111111111111111111111111112: 'SOL',
      epjfwdd5aufqssqem2qn1xzybapc8g4wegggkzwytdt1v: 'USDC',
    },
    explorer: 'https://solscan.io',
    dexscreener: 'solana',
    // View only: pump.fun data, safety checks and calls. Trading comes with the full Solana release.
    readOnly: true,
    // Calls work without trading: priced from the Solana API by the home worker (agents/remote-market.ts).
    // Off until the home worker runs that code: before it, the calls feed ignores the Solana filter.
    calls: process.env.NEXT_PUBLIC_SOLANA_CALLS === '1',
    apiUrl: process.env.NEXT_PUBLIC_API_URL_SOLANA ?? 'https://api-solana.rushr.trade',
    launchpads: ['pump'],
    color: '#9945FF',
  },
};

export const HOME_CHAIN = CHAINS.robinhood;

/**
 * Chains switched on in this build. Elysium joins with NEXT_PUBLIC_ELYSIUM=1 once its indexer is live; until
 * then the chain menu hides it and a stale cookie or ?chain=elysium falls back to Robinhood Chain.
 */
export const LIVE_CHAINS: WebChain[] = [
  HOME_CHAIN,
  ...(process.env.NEXT_PUBLIC_ELYSIUM === '1' ? [CHAINS.elysium] : []),
  // Solana (pump.fun, view only) joins with NEXT_PUBLIC_SOLANA=1.
  ...(process.env.NEXT_PUBLIC_SOLANA === '1' ? [CHAINS.solana] : []),
];

/** Live chains members trade and hold on with their EVM wallet (profiles, PnL, balances). */
export const EVM_LIVE_CHAINS: WebChain[] = LIVE_CHAINS.filter((c) => c.kind === 'evm');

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

/**
 * The chain a member's wallet lives on for this page: the page's chain when it's an EVM chain, else Robinhood
 * Chain. Members have one EVM wallet; on Solana's view-only pages, balances, PnL and the wallet panel stay on
 * the home chain (Solana wallets come with the full Solana release).
 */
export const walletChainOf = (c: WebChain): WebChain => (c.kind === 'evm' ? c : HOME_CHAIN);
export const WALLET_CHAIN: WebChain = walletChainOf(CHAIN);

/** Switch chains: remember the choice for a year and reload into the trenches. */
export function switchChain(slug: ChainSlug) {
  document.cookie = `${CHAIN_COOKIE}=${slug}; path=/; max-age=31536000; samesite=lax${location.protocol === 'https:' ? '; secure' : ''}`;
  location.assign('/trenches');
}

export const explorerOf = (c: WebChain) => c.explorer;

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
/** Base58, 32 to 44 characters: the shape of a Solana public key (a full check decodes it; the API does). */
const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export const isEvmAddress = (s: string) => EVM_ADDRESS.test(s);
export const isSolanaAddress = (s: string) => SOLANA_ADDRESS.test(s);

/** Whether `s` is an address on chain `c` (trimmed input). */
export const isChainAddress = (c: Pick<WebChain, 'kind'>, s: string) => (c.kind === 'solana' ? isSolanaAddress(s) : isEvmAddress(s));

/** An address as this chain keys it: lowercase on EVM chains, untouched on Solana (base58 is case-sensitive). */
export const normAddress = (c: Pick<WebChain, 'kind'>, s: string) => (c.kind === 'solana' ? s.trim() : s.trim().toLowerCase());

/**
 * An address in any live chain's format, keyed for that chain: 0x addresses lowercased, base58 kept as-is.
 * For code that doesn't know the chain (the topbar search, links pasted from elsewhere).
 */
export const normAnyAddress = (s: string) => (isEvmAddress(s.trim()) ? s.trim().toLowerCase() : s.trim());

/** The chain a pasted address belongs to by its format (0x → the page's EVM chain, base58 → Solana if live). */
export const chainOfAddress = (s: string, fallback: WebChain): WebChain | null => {
  if (isEvmAddress(s)) return fallback.kind === 'evm' ? fallback : HOME_CHAIN;
  if (isSolanaAddress(s)) return LIVE_CHAINS.find((c) => c.kind === 'solana') ?? null;
  return null;
};

/** Explorer link for a token, wallet/account or transaction on chain `c` (Solscan calls wallets /account/). */
export function explorerUrl(c: Pick<WebChain, 'kind' | 'explorer'>, kind: 'token' | 'address' | 'tx', id: string): string {
  const path = kind === 'address' && c.kind === 'solana' ? 'account' : kind;
  return `${c.explorer}/${path}/${id}`;
}
export const dexscreenerOf = (c: WebChain, token: string) => (c.dexscreener ? `https://dexscreener.com/${c.dexscreener}/${token}` : null);
