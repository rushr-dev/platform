import { afterEach, describe, expect, it, vi } from 'vitest';
import { ELYSIUM_CHAIN_ID, SOLANA_CHAIN_ID, callKey, maxHighSince, remoteCallMarks, remoteToken } from '../src/agents/remote-market';

const elysiumCallMarks = (calls: Parameters<typeof remoteCallMarks>[1], now: number) => remoteCallMarks(ELYSIUM_CHAIN_ID, calls, now);
const ekey = (t: string, d: Date) => callKey(ELYSIUM_CHAIN_ID, t, d);
import { callStats, type CallStatRow } from '../src/agents/call-stats';

// A fixed "now" on a minute boundary; tokens are unique per test because the module caches per token.
const NOW = Date.UTC(2026, 11, 8, 12, 0, 0);
const sec = (ms: number) => Math.floor(ms / 1000);
const H = 3_600_000;

function stubApi(routes: Record<string, unknown>, calls: string[]) {
  vi.stubGlobal('fetch', async (url: string) => {
    const path = new URL(url).pathname + new URL(url).search;
    calls.push(path);
    const hit = Object.entries(routes).find(([k]) => path.startsWith(k));
    if (!hit) return new Response('nope', { status: 404 });
    return new Response(JSON.stringify(hit[1]), { headers: { 'content-type': 'application/json' } });
  });
}

afterEach(() => vi.unstubAllGlobals());

describe('maxHighSince', () => {
  it('takes the highest high from the given time on', () => {
    const s = [{ time: 100, high: 9 }, { time: 160, high: 3 }, { time: 220, high: 5 }];
    expect(maxHighSince(s, 160)).toBe(5);
    expect(maxHighSince(s, 300)).toBeNull();
    expect(maxHighSince(null, 0)).toBeNull();
  });
});

describe('elysiumCallMarks: Elysium call results from its API', () => {
  it('reads each token once and its minute candles once, however many calls point at it', async () => {
    const T = '0x00000000000000000000000000000000000e1001';
    const posted1 = new Date(NOW - 2 * H + 30_000); // 1h59m30s ago
    const posted2 = new Date(NOW - 30 * 60_000); // 30 min ago
    const calls: string[] = [];
    stubApi(
      {
        [`/tokens/${T}/candles`]: {
          candles: [
            { time: sec(NOW - 3 * H), high: 99 }, // before both calls: never counts
            { time: sec(posted1.getTime() - 30_000), high: 4 }, // the minute of call 1 (floored, as on Robinhood Chain)
            { time: sec(NOW - 20 * 60_000), high: 2.5 },
          ],
        },
        [`/tokens/${T}`]: { address: T, symbol: 'ELY', price_usd: '1.5' },
      },
      calls,
    );
    const marks = await elysiumCallMarks([{ token: T, since: posted1 }, { token: T.toUpperCase().replace('0X', '0x'), since: posted2 }], NOW);
    expect(marks.get(ekey(T, posted1))).toEqual({ symbol: 'ELY', now: 1.5, peak: 4 });
    expect(marks.get(ekey(T, posted2))).toEqual({ symbol: 'ELY', now: 1.5, peak: 2.5 });
    expect(calls.filter((c) => c.includes('/candles'))).toEqual([`/tokens/${T}/candles?interval=1m&hours=3`]);
    expect(calls.filter((c) => c === `/tokens/${T}`)).toHaveLength(1);
  });

  it('scores calls older than a week on hourly candles, from the first whole hour after the call', async () => {
    const T = '0x00000000000000000000000000000000000e1002';
    const posted = new Date(NOW - 10 * 24 * H - 20 * 60_000); // 10 days and 20 minutes ago, mid-hour
    const hourStart = Math.floor(posted.getTime() / H) * H;
    const calls: string[] = [];
    stubApi(
      {
        [`/tokens/${T}/candles?interval=1h`]: {
          candles: [
            { time: sec(hourStart), high: 50 }, // the hour the call was posted in may hold a pre-call high: skipped
            { time: sec(hourStart + H), high: 7 },
          ],
        },
        [`/tokens/${T}`]: { address: T, symbol: 'OLD', price_usd: 3 },
      },
      calls,
    );
    const marks = await elysiumCallMarks([{ token: T, since: posted }], NOW);
    expect(marks.get(ekey(T, posted))).toEqual({ symbol: 'OLD', now: 3, peak: 7 });
    expect(calls.some((c) => c.includes('interval=1m'))).toBe(false);
  });

  it('reads as unknown, not zero, when the API fails', async () => {
    const T = '0x00000000000000000000000000000000000e1003';
    stubApi({}, []);
    const posted = new Date(NOW - H);
    const marks = await elysiumCallMarks([{ token: T, since: posted }], NOW);
    expect(marks.get(ekey(T, posted))).toEqual({ symbol: null, now: null, peak: null });
  });
});

describe('Solana calls (remote-market)', () => {
  it('reads Solana tokens from the Solana API with the mint exactly as given, never lowercased', async () => {
    const MINT = '2tBf8X2ji87GGxuddXZKabbaR6FEonXnSuDwTXaDG1XY';
    const calls: string[] = [];
    const posted = new Date(NOW - H);
    stubApi(
      {
        [`/tokens/${MINT}/candles`]: { candles: [{ time: sec(posted.getTime()), high: 0.002 }] },
        [`/tokens/${MINT}`]: { address: MINT, symbol: 'HUMANS', price_usd: 0.001, market_cap_usd: 1_000_000 },
      },
      calls,
    );
    vi.stubGlobal('fetch', (async (url: string) => {
      const u = new URL(url);
      expect(u.host).toBe('api-solana.rushr.trade');
      const path = u.pathname + u.search;
      calls.push(path);
      if (path.startsWith(`/tokens/${MINT}/candles`)) return new Response(JSON.stringify({ candles: [{ time: sec(posted.getTime()), high: 0.002 }] }));
      if (path === `/tokens/${MINT}`) return new Response(JSON.stringify({ address: MINT, symbol: 'HUMANS', price_usd: 0.001, market_cap_usd: 1_000_000 }));
      return new Response('nope', { status: 404 });
    }) as never);
    expect(await remoteToken(SOLANA_CHAIN_ID, MINT)).toMatchObject({ symbol: 'HUMANS', priceUsd: 0.001, marketCapUsd: 1_000_000 });
    const marks = await remoteCallMarks(SOLANA_CHAIN_ID, [{ token: MINT, since: posted }], NOW);
    expect(marks.get(callKey(SOLANA_CHAIN_ID, MINT, posted))).toEqual({ symbol: 'HUMANS', now: 0.001, peak: 0.002 });
    expect(calls.every((c) => c.includes(MINT))).toBe(true);
  });
});

describe('callStats', () => {
  const row = (o: Partial<CallStatRow>): CallStatRow => ({
    id: 'c', chain_id: 4663, stance: 'bullish', token: '0xa', symbol: 'A', created_at: new Date(NOW), base: 1, now: 1, peak: 1, ...o,
  });
  it('scores Robinhood Chain and Elysium calls together', () => {
    const s = callStats([
      row({ id: 'r1', peak: 3, now: 0.5 }), // Robinhood: 3x peak, red now
      row({ id: 'e1', chain_id: 99901, symbol: 'ELY', peak: 1.5, now: 1.2 }), // Elysium: 1.5x, green
      row({ id: 'e2', chain_id: 99901, peak: null, now: null }), // Elysium API had nothing: not scored
      row({ id: 'b1', stance: 'bearish' }),
    ]);
    expect(s).toMatchObject({ calls: 4, bullish: 3, bearish: 1, scored: 2, hit2x: 1, hitRate: 0.5, greenNowRate: 0.5 });
    expect(s.medianPeakPct).toBeCloseTo(125);
    expect(s.best).toMatchObject({ id: 'r1', peakPct: 200 });
  });
});
