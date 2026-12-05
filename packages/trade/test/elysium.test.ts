import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decodeAbiParameters, decodeFunctionData, getAddress, zeroAddress, type Address } from 'viem';
import { buildSwap } from '../src/build';
import { DEFAULT_TRADE_CONFIG, ELYSIUM_TREASURY, RUSHR_TREASURY, resolveConfig, setTradeChain, tradeConfigFor, treasuriesOf } from '../src/config';
import { ELYSIUM_TRADE, ROBINHOOD_TRADE, TRADE_ADDRESSES, tradeChainOf } from '../src/addresses';
import { viemChainOf } from '../src/chain';
import { universalRouterAbi } from '../src/universal-router';
import type { Quote, V4Pool } from '../src/types';

/** A Montra pool: native HYPE / token, dynamic fee, tick spacing 200, the Montra hook. */
const TOKEN: Address = '0xa9f15598e82d5ac964896514693e0e17591555fb';
const TRADER: Address = '0x2222222222222222222222222222222222222222';
const MONTRA_HOOK: Address = '0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec';
const montraPool: V4Pool = {
  venue: 'uniswap-v4',
  id: '0x2f425d8992452cad81e18ae36b3335325cd388c6de7a950442f0e5eff6e2550c',
  key: { currency0: zeroAddress, currency1: TOKEN, fee: 0x800000, tickSpacing: 200, hooks: MONTRA_HOOK },
  hookData: '0x',
  token: TOKEN,
  quote: zeroAddress,
  venueFeeBps: 100,
  venueFeeLabel: '1.00% dynamic pool fee',
};

function quote(side: 'buy' | 'sell'): Quote {
  const amountIn = 10n ** 18n;
  const buy = side === 'buy';
  return {
    request: { side, token: TOKEN, quoteAsset: 'ETH', amountIn, trader: TRADER, slippageBps: 100 },
    pool: montraPool,
    amountIn,
    swapAmountIn: buy ? amountIn - 10n ** 16n : amountIn,
    grossOut: 1000n,
    amountOut: buy ? 1000n : 990n,
    minAmountOut: buy ? 990n : 970n,
    minGrossOut: buy ? 990n : 980n,
    slippageBps: 100,
    fee: { side, feeToken: zeroAddress, feeBps: 100, baseFeeBps: 100, feeAmount: buy ? 10n ** 16n : 10n, holderDiscountBps: 0, holderDiscountAmount: 0n, referralDiscountAmount: 0n, referrerAccrual: 0n, cashbackAmount: 0n, venueFeeBps: 100, venueFeeLabel: '' },
    expectedRefund: 0n,
    priceImpactBps: 0,
    gasEstimate: null,
    warnings: [],
  };
}

const decodeTriple = (input: `0x${string}`) => decodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'uint256' }], input);

describe('trade chains', () => {
  it('Robinhood Chain is the default and keeps its addresses', () => {
    expect(TRADE_ADDRESSES).toBe(ROBINHOOD_TRADE);
    expect(DEFAULT_TRADE_CONFIG.feeRecipient).toBe(RUSHR_TREASURY);
    expect(DEFAULT_TRADE_CONFIG.universalRouter).toBe('0x204faca1764b154221e35c0d20abb3c525710498');
  });

  it("Elysium uses Uniswap's official Universal Router v2.1.2, v4 only, and its own treasury", () => {
    const c = tradeChainOf(99901);
    expect(c.universalRouter).toBe('0xa13f7611115752deb2b13813bdde16a5073e4b45');
    expect(c.venues).toEqual(['uniswap-v4']);
    expect(c.nativeSymbol).toBe('HYPE');
    expect(tradeConfigFor(99901).feeRecipient).toBe(ELYSIUM_TREASURY);
    expect(treasuriesOf(99901)).toEqual([ELYSIUM_TREASURY]);
    expect(viemChainOf(99901).id).toBe(99901);
  });

  it('refuses chains Rushr does not trade on', () => {
    expect(() => tradeChainOf(1)).toThrow();
    expect(() => setTradeChain(1)).toThrow();
  });
});

describe('building trades on Elysium', () => {
  beforeAll(() => setTradeChain(99901));
  afterAll(() => setTradeChain(4663));

  it('switches the active addresses and fee config', () => {
    expect(TRADE_ADDRESSES).toBe(ELYSIUM_TRADE);
    expect(DEFAULT_TRADE_CONFIG.feeRecipient).toBe(ELYSIUM_TREASURY);
  });

  it('a buy goes to the Elysium router and pays the HYPE fee to the Elysium treasury first', () => {
    const built = buildSwap(quote('buy'), resolveConfig(), { now: 1_000 });
    expect(built.tx.to.toLowerCase()).toBe(ELYSIUM_TRADE.universalRouter);
    expect(built.tx.value).toBe(10n ** 18n);
    const { args } = decodeFunctionData({ abi: universalRouterAbi, data: built.tx.data });
    const [first] = (args![1] as `0x${string}`[]).map(decodeTriple);
    expect(first![0]).toBe(zeroAddress); // native HYPE
    expect(first![1]).toBe(getAddress(ELYSIUM_TREASURY));
    expect(first![2]).toBe(10n ** 16n);
  });

  it('a sell pays a portion of the HYPE out to the Elysium treasury', () => {
    const built = buildSwap(quote('sell'), resolveConfig(), { now: 1_000 });
    expect(built.tx.to.toLowerCase()).toBe(ELYSIUM_TRADE.universalRouter);
    expect(built.tx.value).toBe(0n);
    const { args } = decodeFunctionData({ abi: universalRouterAbi, data: built.tx.data });
    const recipients = (args![1] as `0x${string}`[]).flatMap((input) => {
      try {
        return [decodeTriple(input)[1]];
      } catch {
        return [];
      }
    });
    expect(recipients).toContain(getAddress(ELYSIUM_TREASURY));
    // Never Robinhood's treasury on Elysium.
    expect(recipients).not.toContain(getAddress(RUSHR_TREASURY));
  });
});
