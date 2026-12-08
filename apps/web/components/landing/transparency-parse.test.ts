import { describe, expect, it } from 'vitest';
import { combinedFeesUsd, parseCashback, parseTransparency } from './transparency-parse';

const NATIVE = '0x0000000000000000000000000000000000000000';
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
const USDC = '0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65';

const feed = {
  treasury: { address: '0xT', ethUsd: 2000, balances: { ETH: { amount: '1' }, USDG: { amount: '5' } } },
  feeRate: { currentBps: 100, beta: false },
  cashback: {
    schedule: 'weekly',
    byToken: [
      { feeToken: NATIVE, accrued: '3000000000000000', paid: '2000000000000000', pending: '1000000000000000', traders: 4 },
      { feeToken: USDG, accrued: '1500000', paid: '1500000', pending: '0', traders: 2 },
    ],
  },
  fees: {
    allTime: { trades: 10, traders: 3, usd: 12.5, byToken: [{ token: 'ETH', amount: '0.005' }, { token: 'USDG', amount: '2.5' }], byRoute: {} },
    season: null,
  },
  chains: {
    elysium: {
      chainId: 99901,
      explorer: 'https://elysium.kinetiq.xyz/explorer',
      treasury: { address: '0xE', explorer: 'https://elysium.kinetiq.xyz/explorer/address/0xE', kind: 'eoa', temporary: true },
      hypeUsd: 40,
      fees: {
        allTime: { trades: 2, traders: 2, usd: 1.8, volumeUsd: 180, byToken: [{ token: 'HYPE', amount: '0.02', usd: 0.8 }, { token: 'USDC', amount: '1', usd: 1 }] },
        season: { name: 'Season 1', trades: 1, traders: 1, usd: 0.8, volumeUsd: 80, byToken: [{ token: 'HYPE', amount: '0.02' }] },
      },
      cashback: {
        byToken: [
          { feeToken: NATIVE, accrued: '6000000000000000', paid: '6000000000000000', pending: '0', traders: 1, usd: { accrued: 0.24, paid: 0.24, pending: 0 } },
          { feeToken: USDC, accrued: '300000', paid: '0', pending: '0', traders: 1, usd: { accrued: 0.3, paid: 0, pending: 0 } },
        ],
      },
      balances: { HYPE: { amount: '1.5' }, USDC: { amount: '12.34' }, at: '2026-12-08T00:00:00.000Z' },
    },
  },
  buybacks: [],
};

describe('parseTransparency', () => {
  it('reads Robinhood Chain cashback, priced at the feed ETH price', () => {
    const t = parseTransparency(feed);
    expect(t.cashback.paid).toEqual({ native: 0.002, stable: 1.5, usd: 0.002 * 2000 + 1.5 });
    expect(t.cashback.pending).toEqual({ native: 0.001, stable: 0, usd: 2 });
    expect(t.cashback.traders).toBe(4);
  });

  it('reads the Elysium section: HYPE / USDC fees, cashback, treasury', () => {
    const e = parseTransparency(feed).elysium!;
    expect(e.treasury).toEqual({ address: '0xE', explorer: 'https://elysium.kinetiq.xyz/explorer/address/0xE', temporary: true });
    expect(e.allTime).toEqual({ native: 0.02, stable: 1, usd: 1.8, volumeUsd: 180, trades: 2, traders: 2 });
    expect(e.season).toMatchObject({ name: 'Season 1', native: 0.02, stable: null, usd: 0.8 });
    expect(e.cashback.paid).toEqual({ native: 0.006, stable: 0, usd: 0.24 });
    expect(e.balances).toEqual({ hype: 1.5, usdc: 12.34, usd: 1.5 * 40 + 12.34, at: '2026-12-08T00:00:00.000Z' });
  });

  it('adds Elysium to the combined fee total, and survives a feed without it', () => {
    expect(combinedFeesUsd(parseTransparency(feed))).toEqual({ total: 14.3, robinhood: 12.5, elysium: 1.8 });
    const old = parseTransparency({ ...feed, chains: undefined, cashback: undefined });
    expect(old.elysium).toBeNull();
    expect(old.cashback.paid).toEqual({ native: 0, stable: 0, usd: 0 });
    expect(combinedFeesUsd(old)).toEqual({ total: 12.5, robinhood: 12.5, elysium: null });
    expect(combinedFeesUsd(null).total).toBeNull();
  });
});

describe('parseCashback', () => {
  it('leaves USD unknown when HYPE cashback has no price', () => {
    const c = parseCashback({ byToken: [{ feeToken: NATIVE, accrued: '1000000000000000000', paid: '0', pending: '0', traders: 1, usd: { accrued: null, paid: 0, pending: 0 } }] }, null);
    expect(c.accrued).toEqual({ native: 1, stable: 0, usd: null });
    expect(c.paid.usd).toBe(0);
  });
});
