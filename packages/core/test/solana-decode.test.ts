import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  BorshReader,
  ShortRead,
  SOLANA_PROGRAMS,
  USDC_MINT,
  WSOL_MINT,
  base64ToBytes,
  decodePumpAmmPool,
  decodeSolanaLogs,
  programDataLines,
  pumpBondingCurve,
  type SolanaTxLogs,
} from '../src/index';

/**
 * Real mainnet transactions (14 Dec 2026), captured from logsSubscribe and getTransaction on the public RPC.
 * Expected values were read independently from the raw `Program data:` bytes with the programs' on-chain IDLs.
 */
const fx = JSON.parse(readFileSync(new URL('./fixtures/solana/pump-mainnet.json', import.meta.url), 'utf8')) as Record<string, SolanaTxLogs> & {
  amm: SolanaTxLogs[];
  ammPool: string;
  ammPoolAccount: string;
};
const none = { getPool: () => undefined };

describe('pump.fun bonding curve', () => {
  it('decodes a launch with its dev buy in the same transaction', () => {
    const r = decodeSolanaLogs([fx.create!], none);
    expect(r.launches).toHaveLength(1);
    expect(r.launches[0]).toMatchObject({
      token: '2tBf8X2ji87GGxuddXZKabbaR6FEonXnSuDwTXaDG1XY',
      launchpad: 'pump',
      creator: '766TDMP8XtorMyNWXKNh2ZvPx7EBcghz4XpdevuxEw4J',
      quote: WSOL_MINT,
      pool: '5jY9tarxD4N7KizosyhpX1y3UnKQ2po62GVBo5EBgGhQ',
      block: 481436281n,
      time: 1797257117,
      initialPrice: { quoteRaw: 30_000_000_000n, tokenRaw: 1_073_000_000_000_000n },
      meta: { name: 'REGULAR HUMANS', symbol: 'HUMANS', decimals: 6, totalSupply: 1_000_000_000_000_000n },
      initialRealTokenReserves: 793_100_000_000_000n,
    });
    expect(r.pools).toEqual([expect.objectContaining({ id: '5jY9tarxD4N7KizosyhpX1y3UnKQ2po62GVBo5EBgGhQ', dex: 'pump-curve', launchpad: 'pump' })]);
    // The creator's 9 SOL buy: event #1 in the transaction (the CreateEvent is #0).
    expect(r.swaps).toEqual([
      expect.objectContaining({
        logIndex: 1,
        side: 'buy',
        trader: '766TDMP8XtorMyNWXKNh2ZvPx7EBcghz4XpdevuxEw4J',
        tokenAmount: 247_615_384_594_220n,
        quoteAmount: 9_000_000_000n,
        curve: { virtualQuote: 39_000_000_000n, virtualToken: 825_384_615_405_780n, realToken: 545_484_615_405_780n },
      }),
    ]);
  });

  it('decodes buys and sells, with the bonding curve derived from the mint', () => {
    const [buy] = decodeSolanaLogs([fx.curveBuy!], none).swaps;
    expect(buy).toMatchObject({
      token: 'HQyjJkDBYM65s38YUohYjT6ZbairEDadXy7NhvR1Ykrz',
      trader: 'nnnFV4D5oHRRNjntDpyjrCp27ytxiEDWZGMySEFrKti',
      side: 'buy',
      quote: WSOL_MINT,
      tokenAmount: 5_470_278_850_592n,
      quoteAmount: 581_801_260n,
      block: 481436260n,
      time: 1797257113,
    });
    const [sell] = decodeSolanaLogs([fx.curveSell!], none).swaps;
    expect(sell).toMatchObject({ side: 'sell', token: 'Ge1171BqgHg4rsK3e58toNPw7RYv3odkCkJLQ84wpump', tokenAmount: 31_803_187_066_381n, quoteAmount: 6_253_650n });
    // The create transaction names its curve; the PDA derivation must agree with it.
    expect(pumpBondingCurve('2tBf8X2ji87GGxuddXZKabbaR6FEonXnSuDwTXaDG1XY')).toBe('5jY9tarxD4N7KizosyhpX1y3UnKQ2po62GVBo5EBgGhQ');
  });

  it('credits a pump trade made through another program (CPI) to pump', () => {
    const lines = programDataLines(fx.curveCpi!.logs!);
    expect(lines.some((l) => l.program === SOLANA_PROGRAMS.pump)).toBe(true);
    expect(fx.curveCpi!.logs!.some((l) => l === `Program ${SOLANA_PROGRAMS.pump} invoke [2]`)).toBe(true);
    const [s] = decodeSolanaLogs([fx.curveCpi!], none).swaps;
    expect(s).toMatchObject({ token: 'AzM8nL6g9L4G3YVTkfsabGd8nqbYtVmcuBQnRLtjpump', side: 'buy', tokenAmount: 3_394_470_503_092n, quoteAmount: 197_530_863n });
  });

  it('reads curves quoted in USDC (quote_mint) and mayhem-mode coins', () => {
    const [usdc] = decodeSolanaLogs([fx.curveUsdc!], none).swaps;
    expect(usdc).toMatchObject({ quote: USDC_MINT, side: 'sell', tokenAmount: 1_918_033_216_853n, quoteAmount: 443_244n });
    expect(usdc!.curve!.virtualQuote).toBe(216_385_880n);
    const [mayhem] = decodeSolanaLogs([fx.mayhem!], none).swaps;
    expect(mayhem).toMatchObject({ quote: WSOL_MINT, side: 'sell', tokenAmount: 61_940_568_957_834n, quoteAmount: 106_751_335n });
  });

  it('turns a graduation into a migration to its PumpSwap pool', () => {
    const r = decodeSolanaLogs([fx.migrate!], none);
    expect(r.migrations).toEqual([
      { token: 'CycCrhBaHutMBsKazfGfcGvChMygFr6SqQXFX4fFpump', pool: 'DAaxHhkDjBKUiK3RAGG3sPrTWPASQWWxBCNs1XYtX18H', block: 481433733n, time: 1797256569 },
    ]);
    expect(r.pools).toEqual([
      expect.objectContaining({ id: 'DAaxHhkDjBKUiK3RAGG3sPrTWPASQWWxBCNs1XYtX18H', token: 'CycCrhBaHutMBsKazfGfcGvChMygFr6SqQXFX4fFpump', quote: WSOL_MINT, dex: 'pumpswap', launchpad: 'pump', tokenIsCurrency0: true }),
    ]);
  });

  it('skips failed transactions and unrelated programs', () => {
    const failed = { ...fx.curveBuy!, err: { InstructionError: [0, { Custom: 1 }] } };
    expect(decodeSolanaLogs([failed], none).swaps).toHaveLength(0);
    const foreign: SolanaTxLogs = {
      signature: 'x',
      slot: 1,
      logs: ['Program Foo1111111111111111111111111111111111111 invoke [1]', `Program data: ${fx.curveBuy!.logs!.find((l) => l.startsWith('Program data: '))!.slice(14)}`, 'Program Foo1111111111111111111111111111111111111 success'],
    };
    expect(decodeSolanaLogs([foreign], none).events).toBe(0);
  });
});

describe('PumpSwap', () => {
  const pool = decodePumpAmmPool(fx.ammPool, base64ToBytes(fx.ammPoolAccount), 0n, 0)!;

  it('reads a pool account; a WSOL-base pool has the token on the quote side', () => {
    expect(pool).toMatchObject({ id: fx.ammPool, token: '7Tdc43G7YZMiZPiBH5XSHC4tmBzKzTbyuzUBAq5FUUUG', quote: WSOL_MINT, tokenIsCurrency0: false, dex: 'pumpswap' });
  });

  it('asks for pools it has never seen, then decodes their trades from the token side', () => {
    expect(decodeSolanaLogs(fx.amm, none).unknownPools).toEqual([fx.ammPool]);
    const r = decodeSolanaLogs(fx.amm, { getPool: (id) => (id === pool.id ? pool : undefined) });
    // Two pool-level "Sell" (WSOL in, token out) = token buys; one "BuyExactQuoteIn" (token in, WSOL out) = a token sell.
    expect(r.swaps.map((s) => [s.side, s.tokenAmount, s.quoteAmount])).toEqual([
      ['buy', 127_161_451n, 34_778n],
      ['buy', 149_092_345n, 40_776n],
      ['sell', 1_953_378_323_169n, 531_395_480n],
    ]);
    expect(r.swaps.every((s) => s.token === pool.token && s.quote === WSOL_MINT)).toBe(true);
  });
});

describe('BorshReader', () => {
  it('reads little-endian ints, strings and pubkeys, and stops at a short payload', () => {
    const buf = new Uint8Array([1, 0x34, 0x12, 5, 0, 0, 0, 0x68, 0x65, 0x6c, 0x6c, 0x6f, ...new Array(32).fill(0), 0xff]);
    const r = new BorshReader(buf);
    expect(r.bool()).toBe(true);
    expect(r.u16()).toBe(0x1234);
    expect(r.string()).toBe('hello');
    expect(r.pubkey()).toBe('11111111111111111111111111111111');
    expect(r.optional((x) => x.u64(), -1n)).toBe(-1n);
    expect(r.offset).toBe(44); // the failed optional read didn't move the cursor
    expect(() => r.u64()).toThrow(ShortRead);
  });
});
