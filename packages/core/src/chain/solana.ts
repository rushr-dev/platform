/**
 * Solana: the first non-EVM chain. Like Elysium it runs as its own indexer deployment with its own market-data
 * database (same schema), started with CHAIN_ID = SOLANA.id. Social data (members, calls) stays in the home DB.
 *
 * Solana has no chain id. Rushr uses 792703809, the id Relay (our bridge) uses for Solana mainnet, so a
 * future SOL bridge needs no mapping. It is only an internal key (chain_id columns, CHAIN_ID var, ?chain=).
 *
 * Addresses are base58 and CASE-SENSITIVE: never lowercase them (see chain/address.ts).
 * Program ids and event layouts were checked on mainnet on 2026-12-14 against the programs' on-chain
 * Anchor IDLs (pump 0.1.0, pump_amm 0.1.0).
 */

/** Native SOL is quoted as the wrapped-SOL mint, as every Solana DEX does. */
export const WSOL_MINT = 'So11111111111111111111111111111111111111112';
/** Circle USDC (6 decimals). */
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
/** The all-zero pubkey: pump events use it for "no quote mint", meaning SOL. */
export const SYSTEM_PROGRAM = '11111111111111111111111111111111';

export const SOLANA_PROGRAMS = {
  /** pump.fun bonding curve. */
  pump: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
  /** PumpSwap AMM: where pump.fun coins graduate (CompletePumpAmmMigrationEvent). */
  pumpAmm: 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA',
} as const;

export type SolanaLaunchpadId = 'pump';
export type SolanaDex = 'pump-curve' | 'pumpswap';

export interface SolanaChainConfig {
  kind: 'solana';
  id: number;
  slug: 'solana';
  name: string;
  nativeSymbol: 'SOL';
  nativeDecimals: 9;
  explorer: string;
  /** Mints new launches are priced against (SOL first). */
  priceQuotes: string[];
  stable: { address: string; symbol: string; decimals: number };
  /** SOL/USD outside this range is ignored as a bad print. */
  nativeUsdRange: [number, number];
  programs: typeof SOLANA_PROGRAMS;
  launchpads: { id: SolanaLaunchpadId; name: string; program: string; notes: string }[];
  /** pump.fun curve defaults (6-decimal tokens, 1B supply). Mayhem-mode coins carry their own reserves in CreateEvent. */
  pump: { tokenDecimals: number; initialRealTokenReserves: bigint };
  features: {
    stocks: false;
    trading: boolean;
    ponsTax: false;
    qhooks: false;
    liftfun: false;
    fomo: false;
    x402: false;
  };
}

export const SOLANA: SolanaChainConfig = {
  kind: 'solana',
  id: 792703809,
  slug: 'solana',
  name: 'Solana',
  nativeSymbol: 'SOL',
  nativeDecimals: 9,
  explorer: 'https://solscan.io',
  priceQuotes: [WSOL_MINT, USDC_MINT],
  stable: { address: USDC_MINT, symbol: 'USDC', decimals: 6 },
  nativeUsdRange: [5, 5_000],
  programs: SOLANA_PROGRAMS,
  launchpads: [
    {
      id: 'pump',
      name: 'pump.fun',
      program: SOLANA_PROGRAMS.pump,
      notes:
        'Bonding curve per mint (PDA ["bonding-curve", mint]). CreateEvent carries name/symbol/uri and reserves; ' +
        'TradeEvent every buy/sell with post-trade reserves; CompleteEvent when the curve fills; ' +
        'CompletePumpAmmMigrationEvent names the PumpSwap pool it moved to. Curves may quote a mint other than SOL (quote_mint).',
    },
  ],
  pump: { tokenDecimals: 6, initialRealTokenReserves: 793_100_000_000_000n },
  features: { stocks: false, trading: false, ponsTax: false, qhooks: false, liftfun: false, fomo: false, x402: false },
};
