import { describe, expect, it } from 'vitest';
import {
  CHAINS,
  DEFAULT_CHAIN_ID,
  ELYSIUM,
  ROBINHOOD,
  ROBINHOOD_CHAIN,
  UNISWAP,
  getChain,
  launchpadForHook,
  launchpadForHookOn,
} from '../src/index';

const isLower = (a: string) => a === a.toLowerCase();
const addressesOf = (c: (typeof CHAINS)[number]): string[] => [
  c.wrappedNative,
  c.stable.address,
  ...c.priceQuotes,
  ...c.uniswap.v4.poolManagers,
  ...c.uniswap.v3Factories,
  ...c.uniswap.v2Factories,
  ...Object.keys(c.pairFactories),
  ...c.launchpads.flatMap((l) => [l.launcher ?? '', ...(l.hooks ?? [])]).filter(Boolean),
  ...c.infraAddresses,
];

describe('chain registry', () => {
  it('defaults to Robinhood Chain', () => {
    expect(DEFAULT_CHAIN_ID).toBe(4663);
    expect(getChain()).toBe(ROBINHOOD);
    expect(getChain('')).toBe(ROBINHOOD);
    expect(getChain(null)).toBe(ROBINHOOD);
  });

  it('finds chains by id, numeric string or slug', () => {
    expect(getChain(99901)).toBe(ELYSIUM);
    expect(getChain('99901')).toBe(ELYSIUM);
    expect(getChain('elysium')).toBe(ELYSIUM);
    expect(getChain('Robinhood')).toBe(ROBINHOOD);
    expect(() => getChain(1338)).toThrow(/Unknown chain/);
  });

  it('keeps the Robinhood config identical to the legacy constants', () => {
    expect(ROBINHOOD.id).toBe(ROBINHOOD_CHAIN.id);
    expect(ROBINHOOD.uniswap.v4.poolManagers[0]).toBe(UNISWAP.v4.poolManager);
  });

  it('stores every address lowercase', () => {
    for (const c of Object.values(CHAINS)) for (const a of addressesOf(c)) expect(isLower(a), `${c.slug} ${a}`).toBe(true);
  });

  it('maps hooks per chain', () => {
    const montraHook = '0x6B1216A40B65C83E9C9E18A562C446697B8CF8EC';
    expect(launchpadForHookOn(ELYSIUM, montraHook as `0x${string}`)).toBe('montra');
    expect(launchpadForHookOn(ROBINHOOD, montraHook as `0x${string}`)).toBeNull();
    // The legacy helper stays Robinhood-only.
    expect(launchpadForHook(montraHook as `0x${string}`)).toBeNull();
  });

  it('keeps Elysium read-only and Robinhood-only features off', () => {
    expect(ELYSIUM.features.trading).toBe(false);
    expect(ELYSIUM.features.stocks).toBe(false);
    expect(ELYSIUM.nativeSymbol).toBe('HYPE');
    expect(ELYSIUM.stable.decimals).toBe(6);
  });
});
