// Swaps routed through a chain's Universal Router are credited to the wallet, never the router: the router is
// always infra, even when a chain config forgets to list it (Elysium's was missing until 9 Dec 2026).
import { afterAll, describe, expect, it } from 'vitest';
import { chainKit, getChain, setActiveChain } from '../src';
import { resolveTrader } from '../src/ingest/decode';

const UR = '0xa13f7611115752deb2b13813bdde16a5073e4b45';
const PM = '0xe2e105d3f7209a9da11f83ccf3e7398a753823f1';
const TOKEN = '0x1111111111111111111111111111111111111111';
const WALLET = '0x2222222222222222222222222222222222222222';
const t = (from: string, to: string) => ({ token: TOKEN, from, to, amount: 1n }) as never;

describe('Elysium trader attribution', () => {
  afterAll(() => setActiveChain(getChain(4663)));

  it('treats the Universal Router, PoolManager and Permit2 as infra on every chain', () => {
    for (const id of [4663, 99901]) {
      const c = getChain(id);
      setActiveChain(c);
      expect(chainKit().infra.has(c.uniswap.v4.universalRouter!.toLowerCase())).toBe(true);
      for (const pm of c.uniswap.v4.poolManagers) expect(chainKit().infra.has(pm.toLowerCase())).toBe(true);
      expect(chainKit().infra.has(c.uniswap.permit2.toLowerCase())).toBe(true);
    }
  });

  it('credits a routed buy and sell to the wallet, not the router', () => {
    setActiveChain(getChain(99901));
    // buy: PoolManager -> router -> wallet
    expect(resolveTrader([t(PM, UR), t(UR, WALLET)], TOKEN as never, 'buy', UR as never)).toBe(WALLET);
    // sell: wallet -> router -> PoolManager
    expect(resolveTrader([t(WALLET, UR), t(UR, PM)], TOKEN as never, 'sell', UR as never)).toBe(WALLET);
  });
});
