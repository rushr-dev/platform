import { describe, expect, it } from 'vitest';
import { CHAINS } from './chain';
import { combinePnl, mergeHistories, walletUrl, type PnlTotals } from './wallet-api';

const W = '0xABCdef0000000000000000000000000000000001';

const summary = (o: Partial<PnlTotals>): PnlTotals => ({
  realized_usd: 0, unrealized_usd: 0, realized_24h_usd: 0, realized_7d_usd: 0, realized_30d_usd: 0, volume_usd: 0,
  trades: 0, tokens_traded: 0, win_rate: null, best_trade_usd: null, last_trade_at: null, ...o,
});

describe('walletUrl: wallet reads go to the chain they happened on', () => {
  it('uses each chain’s own API and a lowercased wallet', () => {
    expect(walletUrl(CHAINS.robinhood, W, '/pnl')).toBe(`${CHAINS.robinhood.apiUrl}/wallets/${W.toLowerCase()}/pnl`);
    expect(walletUrl(CHAINS.elysium, W, '/trades?limit=200')).toBe(`${CHAINS.elysium.apiUrl}/wallets/${W.toLowerCase()}/trades?limit=200`);
    expect(CHAINS.robinhood.apiUrl).not.toBe(CHAINS.elysium.apiUrl);
  });
});

describe('combinePnl: the profile headline over every chain', () => {
  it('adds up the chains and keeps each one’s share', () => {
    const c = combinePnl([
      { chain: 'robinhood', body: { summary: summary({ realized_usd: 100, unrealized_usd: -20, trades: 30, win_rate: 0.5, best_trade_usd: 80, volume_usd: 1000, last_trade_at: '2026-12-01T00:00:00Z' }), positions: [] } },
      { chain: 'elysium', body: { summary: summary({ realized_usd: 40, unrealized_usd: 5, trades: 10, win_rate: 0.9, best_trade_usd: 120, volume_usd: 500, last_trade_at: '2026-12-07T00:00:00Z' }), positions: [] } },
    ])!;
    expect(c.totalUsd).toBe(125);
    expect(c.realizedUsd).toBe(140);
    expect(c.unrealizedUsd).toBe(-15);
    expect(c.chains).toEqual([
      { chain: 'robinhood', realizedUsd: 100, unrealizedUsd: -20, totalUsd: 80, trades: 30 },
      { chain: 'elysium', realizedUsd: 40, unrealizedUsd: 5, totalUsd: 45, trades: 10 },
    ]);
    expect(c.missing).toEqual([]);
    expect(c.summary).toMatchObject({ trades: 40, volume_usd: 1500, best_trade_usd: 120, last_trade_at: '2026-12-07T00:00:00Z' });
    expect(c.summary.win_rate).toBeCloseTo((0.5 * 30 + 0.9 * 10) / 40);
  });

  it('falls back to the chains that answered', () => {
    const c = combinePnl([
      { chain: 'robinhood', body: { summary: summary({ realized_usd: 100, unrealized_usd: 10, trades: 3 }), positions: [] } },
      { chain: 'elysium', body: null },
    ])!;
    expect(c.totalUsd).toBe(110);
    expect(c.chains.map((x) => x.chain)).toEqual(['robinhood']);
    expect(c.missing).toEqual(['elysium']);
  });

  it('counts positions on a chain whose PnL summary isn’t built yet', () => {
    const c = combinePnl([
      { chain: 'robinhood', body: { summary: summary({ realized_usd: 10, unrealized_usd: 0, trades: 1 }), positions: [] } },
      { chain: 'elysium', body: { summary: null, positions: [{ realized_usd: 7, unrealized_usd: 2 }, { realized_usd: -1, unrealized_usd: 0 }] } },
    ])!;
    expect(c.chains[1]).toEqual({ chain: 'elysium', realizedUsd: 6, unrealizedUsd: 2, totalUsd: 8, trades: null });
    expect(c.totalUsd).toBe(18);
    expect(c.summary.trades).toBe(1);
  });

  it('is null when no chain answered', () => {
    expect(combinePnl([{ chain: 'robinhood', body: null }, { chain: 'elysium', body: null }])).toBeNull();
  });
});

describe('mergeHistories: one realized-PnL line over chains', () => {
  it('sums each chain’s running total at every sell', () => {
    const m = mergeHistories([
      { realizedUsd: 30, points: [{ t: 10, pnl: 10 }, { t: 30, pnl: 30 }] },
      { realizedUsd: -5, points: [{ t: 20, pnl: -5 }, { t: 30, pnl: -5 }] },
      null,
    ])!;
    expect(m.realizedUsd).toBe(25);
    expect(m.points).toEqual([{ t: 10, pnl: 10 }, { t: 20, pnl: 5 }, { t: 30, pnl: 25 }]);
    expect(mergeHistories([null, null])).toBeNull();
  });
});
