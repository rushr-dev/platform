import { SOLANA, SOLANA_PROGRAMS, SYSTEM_PROGRAM, USDC_MINT, WSOL_MINT, type SolanaDex } from '../../chain/solana';
import { BorshReader, base64ToBytes } from './borsh';
import { pumpBondingCurve } from './pda';

/**
 * Decode pump.fun and PumpSwap activity from Solana transaction logs.
 *
 * Both programs are Anchor programs that `emit!` their events as `Program data: <base64>` log lines
 * (8-byte discriminator + Borsh payload). Those lines arrive with `logsSubscribe` and `getTransaction` alike,
 * so the indexer can follow both programs from logs alone, the way it follows EVM chains with eth_getLogs.
 *
 * The output mirrors the EVM decoder's records (Launch, PoolInfo, DecodedSwap, Migration in ingest/decode.ts)
 * with plain-string addresses, so the indexer writes Solana rows with the same code and schema:
 * - `block` is the slot, `tx` the base58 signature;
 * - `logIndex` is the event's position among the transaction's `Program data:` lines, which is stable for a given
 *   transaction, so (tx, logIndex) stays a unique key.
 */

/** One transaction's logs, as logsSubscribe or getTransaction gives them. */
export interface SolanaTxLogs {
  signature: string;
  slot: number | bigint;
  /** Unix seconds; logsSubscribe doesn't give it (null): events carry their own timestamp. */
  blockTime?: number | null;
  logs: string[] | null;
  /** Failed transactions emit no state change: skipped. */
  err?: unknown;
}

export interface SolanaLaunch {
  token: string;
  launchpad: 'pump';
  creator: string;
  quote: string;
  /** The bonding-curve account. */
  pool: string;
  block: bigint;
  time: number;
  tx: string;
  initialPrice: { quoteRaw: bigint; tokenRaw: bigint } | null;
  meta: { name: string; symbol: string; uri: string; decimals: number; totalSupply: bigint };
  /** Tokens the curve sells before it completes (for bonding progress). */
  initialRealTokenReserves: bigint;
}

export interface SolanaPool {
  id: string;
  token: string;
  quote: string;
  /** PumpSwap: true when the token is the pool's base mint. Curves: false. */
  tokenIsCurrency0: boolean;
  dex: SolanaDex;
  launchpad: 'pump' | null;
  block: bigint;
  time: number;
}

export interface SolanaSwap {
  tx: string;
  logIndex: number;
  block: bigint;
  time: number;
  pool: string;
  token: string;
  quote: string;
  trader: string;
  side: 'buy' | 'sell';
  tokenAmount: bigint;
  /** Quote that went into (buy) or came out of (sell) the pool, before Rushr-side fees; excludes pump/LP fees. */
  quoteAmount: bigint;
  /** pump curve trades: reserves after the trade (price and bonding progress without another RPC call). */
  curve?: { virtualQuote: bigint; virtualToken: bigint; realToken: bigint };
}

export interface SolanaMigration {
  token: string;
  /** The PumpSwap pool the curve's liquidity moved to. */
  pool: string;
  block: bigint;
  time: number;
}

export interface SolanaDecodeResult {
  launches: SolanaLaunch[];
  pools: SolanaPool[];
  swaps: SolanaSwap[];
  migrations: SolanaMigration[];
  /** Curves that filled (CompleteEvent); the migration to PumpSwap follows in a later transaction. */
  completed: { token: string; block: bigint; time: number }[];
  /** PumpSwap pools with trades whose creation we never saw: resolve (Pool account), then decode again. */
  unknownPools: string[];
  /** Signatures whose logs were cut off ("Log truncated"): events after the cut are missing. */
  truncated: string[];
  /** `Program data:` events read from the two programs (all kinds, decoded or not). */
  events: number;
}

export interface SolanaDecodeContext {
  /** PumpSwap pools seen before (from the DB or an earlier batch). */
  getPool(id: string): Pick<SolanaPool, 'token' | 'quote' | 'tokenIsCurrency0'> | undefined;
}

/** Anchor event discriminators (sha256("event:<Name>")[0..8]), as in the programs' on-chain IDLs. */
export const PUMP_EVENTS = {
  create: 'G3KpTd7rY3Y=', // CreateEvent         1b72a94ddeeb6376
  trade: 'vdt/007mYe4=', // TradeEvent          bddb7fd34ee661ee
  complete: 'X3JhnNQumAg=', // CompleteEvent       5f72619cd42e9808
  migrate: 'velduVyU6pQ=', // CompletePumpAmmMigrationEvent bde95db95c94ea94
} as const;
export const PUMP_AMM_EVENTS = {
  buy: 'Z/RSHyz1d3c=', // BuyEvent        67f4521f2cf57777
  sell: 'Pi83CqUD3Co=', // SellEvent       3e2f370aa503dc2a
  createPool: 'sTEM0qB2p3Q=', // CreatePoolEvent b1310cd2a076a774
} as const;

/** Mints that count as the quote side of a pool (SOL and USDC). */
const QUOTE_MINTS = new Set([WSOL_MINT, USDC_MINT]);
const quoteOf = (mint: string) => (mint === SYSTEM_PROGRAM ? WSOL_MINT : mint);

/** Discriminator as base64 of the first 8 bytes, comparable with the tables above. */
function disc(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes.subarray(0, 8)));
}

/**
 * Each `Program data:` line with the program that emitted it, from the invoke/success stack in the logs.
 * A pump trade routed through an aggregator or a bot program is still attributed to pump.
 */
export function programDataLines(logs: string[]): { program: string; data: string; ordinal: number }[] {
  const stack: string[] = [];
  const out: { program: string; data: string; ordinal: number }[] = [];
  let ordinal = 0;
  for (const line of logs) {
    if (line.startsWith('Program data: ')) {
      out.push({ program: stack.at(-1) ?? '', data: line.slice(14), ordinal: ordinal++ });
      continue;
    }
    if (!line.startsWith('Program ')) continue;
    const parts = line.split(' ');
    if (parts[2] === 'invoke') stack.push(parts[1]!);
    else if (parts[2] === 'success' || parts[2] === 'failed:' || parts[2]?.startsWith('failed')) stack.pop();
  }
  return out;
}

export function decodeSolanaLogs(txs: SolanaTxLogs[], ctx: SolanaDecodeContext): SolanaDecodeResult {
  const r: SolanaDecodeResult = { launches: [], pools: [], swaps: [], migrations: [], completed: [], unknownPools: [], truncated: [], events: 0 };
  const batchPools = new Map<string, Pick<SolanaPool, 'token' | 'quote' | 'tokenIsCurrency0'>>();
  const unknown = new Set<string>();
  const getPool = (id: string) => batchPools.get(id) ?? ctx.getPool(id);

  for (const t of txs) {
    if (t.err || !t.logs) continue;
    if (t.logs.some((l) => l.startsWith('Log truncated'))) r.truncated.push(t.signature);
    const block = BigInt(t.slot);
    const fallbackTime = t.blockTime ?? 0;
    for (const { program, data, ordinal } of programDataLines(t.logs)) {
      if (program !== SOLANA_PROGRAMS.pump && program !== SOLANA_PROGRAMS.pumpAmm) continue;
      let bytes: Uint8Array;
      try {
        bytes = base64ToBytes(data);
      } catch {
        continue;
      }
      if (bytes.length < 8) continue;
      r.events++;
      const d = disc(bytes);
      const rd = new BorshReader(bytes.subarray(8));
      const base = { tx: t.signature, logIndex: ordinal, block };
      try {
        if (program === SOLANA_PROGRAMS.pump) {
          if (d === PUMP_EVENTS.trade) {
            const s = readPumpTrade(rd, base, fallbackTime);
            if (s) r.swaps.push(s);
          } else if (d === PUMP_EVENTS.create) {
            const l = readPumpCreate(rd, t.signature, block, fallbackTime);
            r.launches.push(l);
            r.pools.push({ id: l.pool, token: l.token, quote: l.quote, tokenIsCurrency0: false, dex: 'pump-curve', launchpad: 'pump', block, time: l.time });
          } else if (d === PUMP_EVENTS.complete) {
            rd.pubkey(); // user
            const token = rd.pubkey();
            rd.pubkey(); // bonding curve
            const time = Number(rd.i64()) || fallbackTime;
            r.completed.push({ token, block, time });
          } else if (d === PUMP_EVENTS.migrate) {
            rd.pubkey(); // user
            const token = rd.pubkey();
            rd.u64(); // mint_amount
            rd.u64(); // sol_amount
            rd.u64(); // pool_migration_fee
            rd.pubkey(); // bonding curve
            const time = Number(rd.i64()) || fallbackTime;
            const pool = rd.pubkey();
            const quote = quoteOf(rd.optional((x) => x.pubkey(), SYSTEM_PROGRAM));
            r.migrations.push({ token, pool, block, time });
            // The same transaction's CreatePoolEvent registered the pool first: it's a pump graduation.
            const created = r.pools.find((p) => p.id === pool);
            if (created) created.launchpad = 'pump';
            else if (!getPool(pool)) {
              const p: SolanaPool = { id: pool, token, quote, tokenIsCurrency0: true, dex: 'pumpswap', launchpad: 'pump', block, time };
              r.pools.push(p);
              batchPools.set(pool, p);
            }
          }
        } else {
          if (d === PUMP_AMM_EVENTS.createPool) {
            const p = readCreatePool(rd, block, fallbackTime);
            if (p) {
              batchPools.set(p.id, p);
              r.pools.push(p);
            }
          } else if (d === PUMP_AMM_EVENTS.buy || d === PUMP_AMM_EVENTS.sell) {
            const s = readAmmTrade(rd, d === PUMP_AMM_EVENTS.buy, base, fallbackTime, getPool, unknown);
            if (s) r.swaps.push(s);
          }
        }
      } catch {
        // A layout we don't know (a newer program version): skip this one event, keep the rest.
      }
    }
  }
  r.unknownPools = [...unknown];
  return r;
}

function readPumpTrade(rd: BorshReader, base: { tx: string; logIndex: number; block: bigint }, fallbackTime: number): SolanaSwap | null {
  const mint = rd.pubkey();
  const solAmount = rd.u64();
  const tokenAmount = rd.u64();
  const isBuy = rd.bool();
  const user = rd.pubkey();
  const time = Number(rd.i64()) || fallbackTime;
  const virtualSol = rd.u64();
  const virtualToken = rd.u64();
  rd.u64(); // real_sol_reserves
  const realToken = rd.u64();
  // Fees, creator, volume tracking and the ix name: skipped to reach the quote fields added later.
  const tail = rd.optional((x) => {
    x.pubkey(); // fee_recipient
    x.u64(); // fee_basis_points
    x.u64(); // fee
    x.pubkey(); // creator
    x.u64(); // creator_fee_basis_points
    x.u64(); // creator_fee
    x.bool(); // track_volume
    x.u64(); // total_unclaimed_tokens
    x.u64(); // total_claimed_tokens
    x.u64(); // current_sol_volume
    x.i64(); // last_update_timestamp
    x.string(); // ix_name
    x.bool(); // mayhem_mode
    x.u64(); // cashback_fee_basis_points
    x.u64(); // cashback
    x.u64(); // buyback_fee_basis_points
    x.u64(); // buyback_fee
    x.vec((y) => (y.pubkey(), y.u16())); // shareholders
    const quoteMint = x.pubkey();
    const quoteAmount = x.u64();
    const virtualQuote = x.u64();
    return { quoteMint, quoteAmount, virtualQuote };
  }, null);
  const quote = quoteOf(tail?.quoteMint ?? SYSTEM_PROGRAM);
  const solQuoted = quote === WSOL_MINT;
  const quoteAmount = solQuoted ? solAmount : tail!.quoteAmount;
  if (tokenAmount === 0n) return null;
  return {
    ...base,
    time,
    pool: pumpBondingCurve(mint),
    token: mint,
    quote,
    trader: user,
    side: isBuy ? 'buy' : 'sell',
    tokenAmount,
    quoteAmount,
    curve: { virtualQuote: solQuoted ? virtualSol : tail!.virtualQuote, virtualToken, realToken },
  };
}

function readPumpCreate(rd: BorshReader, tx: string, block: bigint, fallbackTime: number): SolanaLaunch {
  const name = rd.string();
  const symbol = rd.string();
  const uri = rd.string();
  const mint = rd.pubkey();
  const bondingCurve = rd.pubkey();
  const user = rd.pubkey();
  const creator = rd.pubkey();
  const time = Number(rd.i64()) || fallbackTime;
  const virtualToken = rd.u64();
  const virtualSol = rd.u64();
  const realToken = rd.u64();
  const totalSupply = rd.u64();
  const tail = rd.optional((x) => {
    x.pubkey(); // token_program
    x.bool(); // is_mayhem_mode
    x.bool(); // is_cashback_enabled
    const quoteMint = x.pubkey();
    const virtualQuote = x.u64();
    return { quoteMint, virtualQuote };
  }, null);
  const quote = quoteOf(tail?.quoteMint ?? SYSTEM_PROGRAM);
  const virtualQuote = quote === WSOL_MINT ? virtualSol : (tail?.virtualQuote ?? 0n);
  return {
    token: mint,
    launchpad: 'pump',
    creator: creator === SYSTEM_PROGRAM ? user : creator,
    quote,
    pool: bondingCurve,
    block,
    time,
    tx,
    initialPrice: virtualQuote > 0n && virtualToken > 0n ? { quoteRaw: virtualQuote, tokenRaw: virtualToken } : null,
    meta: { name, symbol, uri, decimals: SOLANA.pump.tokenDecimals, totalSupply },
    initialRealTokenReserves: realToken || SOLANA.pump.initialRealTokenReserves,
  };
}

function readCreatePool(rd: BorshReader, block: bigint, fallbackTime: number): SolanaPool | null {
  const time = Number(rd.i64()) || fallbackTime;
  rd.u16(); // index
  rd.pubkey(); // creator
  const baseMint = rd.pubkey();
  const quoteMint = rd.pubkey();
  rd.u8(); // base decimals
  rd.u8(); // quote decimals
  for (let i = 0; i < 7; i++) rd.u64(); // amounts, liquidity, lp out
  rd.u8(); // bump
  const pool = rd.pubkey();
  return poolFromMints(pool, baseMint, quoteMint, block, time);
}

/** A PumpSwap pool's traded token and quote, from its base and quote mints. Null when neither side is SOL/USDC. */
export function poolFromMints(id: string, baseMint: string, quoteMint: string, block: bigint, time: number): SolanaPool | null {
  const baseIsQuote = QUOTE_MINTS.has(baseMint);
  const quoteIsQuote = QUOTE_MINTS.has(quoteMint);
  if (!baseIsQuote && !quoteIsQuote) return null;
  // SOL/USDC itself: the token is SOL, priced in USDC (not a memecoin, but keeps the reference pools decodable).
  if (baseIsQuote && quoteIsQuote) return { id, token: baseMint, quote: quoteMint, tokenIsCurrency0: true, dex: 'pumpswap', launchpad: null, block, time };
  return quoteIsQuote
    ? { id, token: baseMint, quote: quoteMint, tokenIsCurrency0: true, dex: 'pumpswap', launchpad: null, block, time }
    : { id, token: quoteMint, quote: baseMint, tokenIsCurrency0: false, dex: 'pumpswap', launchpad: null, block, time };
}

function readAmmTrade(
  rd: BorshReader,
  isBuyEvent: boolean,
  base: { tx: string; logIndex: number; block: bigint },
  fallbackTime: number,
  getPool: SolanaDecodeContext['getPool'],
  unknown: Set<string>,
): SolanaSwap | null {
  const time = Number(rd.i64()) || fallbackTime;
  // Buy: base_amount_out, max_quote_amount_in; Sell: base_amount_in, min_quote_amount_out.
  const baseAmount = rd.u64();
  rd.u64();
  for (let i = 0; i < 4; i++) rd.u64(); // user and pool reserves
  // Buy: quote_amount_in (before LP/protocol fees); Sell: quote_amount_out (before fees).
  const quoteAmount = rd.u64();
  for (let i = 0; i < 6; i++) rd.u64(); // fee bps/amounts, quote with fees, user quote amount
  const pool = rd.pubkey();
  const user = rd.pubkey();
  const p = getPool(pool);
  if (!p) {
    unknown.add(pool);
    return null;
  }
  // "Buy" is buying the pool's base mint. When the token sits on the quote side, the user is doing the opposite.
  const buysToken = p.tokenIsCurrency0 ? isBuyEvent : !isBuyEvent;
  const tokenAmount = p.tokenIsCurrency0 ? baseAmount : quoteAmount;
  const quoteSide = p.tokenIsCurrency0 ? quoteAmount : baseAmount;
  if (tokenAmount === 0n) return null;
  return { ...base, time, pool, token: p.token, quote: p.quote, trader: user, side: buysToken ? 'buy' : 'sell', tokenAmount, quoteAmount: quoteSide };
}

/**
 * PumpSwap `Pool` account (Anchor discriminator f19a6d0411b16dbc): bump u8, index u16, creator, base_mint, quote_mint, ...
 * For pools that traded before Rushr saw them created.
 */
export function decodePumpAmmPool(id: string, data: Uint8Array, block: bigint, time: number): SolanaPool | null {
  if (data.length < 8 + 1 + 2 + 96) return null;
  const rd = new BorshReader(data.subarray(8));
  rd.u8();
  rd.u16();
  rd.pubkey(); // creator
  const baseMint = rd.pubkey();
  const quoteMint = rd.pubkey();
  return poolFromMints(id, baseMint, quoteMint, block, time);
}
