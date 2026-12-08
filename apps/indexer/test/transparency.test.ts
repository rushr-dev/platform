import { PLATFORM_BUYBACKS } from '../src/transparency';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

import type { Sql } from 'postgres';
import { RUSHR_TREASURY } from '@rushr/trade';
import { freshDb, pgAvailable } from '../../../packages/agents/test/pg';
import { elysiumTotals, elysiumUsd, feeTotals, formatUnits, transparency } from '../src/transparency';
import { resetPauseCache } from '../src/pause';
import { api } from '../src/api';

const ETH = '0x0000000000000000000000000000000000000000';
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';

describe('formatUnits', () => {
  it('formats raw amounts without float error', () => {
    expect(formatUnits('25457121929952', 18)).toBe('0.000025457121929952');
    expect(formatUnits(1_500_000n, 6)).toBe('1.5');
    expect(formatUnits('0', 6)).toBe('0');
  });
});

describe('feeTotals', () => {
  it('splits by token and by route', () => {
    const t = feeTotals(
      [
        { fee_token: ETH, route: 'curve', trades: 2, raw: '1000000000000000', usd: 1.76 },
        { fee_token: ETH, route: 'uniswap', trades: 1, raw: '500000000000000', usd: 0.88 },
        { fee_token: USDG, route: 'uniswap', trades: 3, raw: '2500000', usd: 2.5 },
      ],
      { trades: 6, traders: 4, volumeUsd: 2056.004 },
    );
    expect(t).toMatchObject({ trades: 6, traders: 4, volumeUsd: 2056, usd: 5.14 });
    expect(t.byToken.map((x) => [x.token, x.amount])).toEqual([['ETH', '0.0015'], ['USDG', '2.5']]);
    expect(t.byRoute.curve).toMatchObject({ trades: 2, usd: 1.76 });
    expect(t.byRoute.uniswap.byToken[1]).toMatchObject({ token: 'USDG', raw: '2500000' });
  });
});

const USDC = '0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65'; // Elysium USDC
const WHYPE = '0xba876237b0f021a6c6d852d6c26e107997cc5e81';

describe('elysiumUsd', () => {
  it('prices HYPE (and WHYPE) at the HYPE price and USDC at face value', () => {
    expect(elysiumUsd('2000000000000000000', ETH, 25)).toBe(50); // 2 HYPE at $25
    expect(elysiumUsd(500_000_000_000_000_000n, WHYPE, 25)).toBe(12.5);
    expect(elysiumUsd('3500000', USDC, 25)).toBe(3.5);
    expect(elysiumUsd('3500000', USDC.toUpperCase().replace('0X', '0x'), null)).toBe(3.5); // USDC needs no price
  });
  it('is null for HYPE while its price is unknown', () => {
    expect(elysiumUsd('1000000000000000000', ETH, null)).toBeNull();
  });
});

describe('elysiumTotals', () => {
  it('labels HYPE / USDC and prices fees and ledger volume', () => {
    const t = elysiumTotals(
      [
        { fee_token: ETH, route: 'uniswap', trades: 3, raw: '30000000000000000' }, // 0.03 HYPE
        { fee_token: USDC, route: 'uniswap', trades: 1, raw: '1000000' }, // 1 USDC
      ],
      [{ quote_asset: 'ETH', raw: '3000000000000000000' }, { quote_asset: 'USDG', raw: '100000000' }], // 3 HYPE + 100 USDC
      { trades: 4, traders: 2 },
      40,
    );
    expect(t).toMatchObject({ trades: 4, traders: 2, usd: 2.2, volumeUsd: 220 });
    expect(t.byToken.map((x) => [x.token, x.address, x.amount, x.usd])).toEqual([['HYPE', ETH, '0.03', 1.2], ['USDC', USDC, '1', 1]]);
    expect(t.byRoute.uniswap.trades).toBe(4);
    expect(t.byRoute.curve).toMatchObject({ trades: 0, usd: 0 });
  });
  it('counts HYPE as 0 USD without a price, USDC still at face value', () => {
    const t = elysiumTotals([{ fee_token: ETH, route: 'uniswap', trades: 1, raw: '10000000000000000' }, { fee_token: USDC, route: 'uniswap', trades: 1, raw: '2000000' }],
      [{ quote_asset: 'ETH', raw: '1000000000000000000' }, { quote_asset: 'USDG', raw: '200000000' }], { trades: 2, traders: 1 }, null);
    expect(t).toMatchObject({ usd: 2, volumeUsd: 200 });
    expect(t.byToken[0]).toMatchObject({ token: 'HYPE', amount: '0.01', usd: 0 });
  });
});

const ok = await pgAvailable();
describe.skipIf(!ok)('GET /transparency (local Postgres)', () => {
  let db: { url: string; sql: Sql; drop: () => Promise<void> };
  const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined, props: {} };
  const row = (id: string, o: Record<string, unknown>) => ({
    id, chain_id: 4663, status: 'confirmed', tx_hash: '0x' + id.padStart(64, '0'), ts: new Date('2026-11-14T10:00:00Z'),
    trader: '0x' + '1'.repeat(40), source_kind: 'web', fee_token: ETH, fee_amount: '1000000000000000', venue: 'uniswap', ...o,
  });

  beforeAll(async () => {
    db = await freshDb('transparency');
    const sql = db.sql;
    await sql`insert into indexer_state (key, value) values ('eth_usd', ${sql.json({ usd: 2000 })})`;
    await sql`insert into seasons (id, name, starts_at, ends_at) values ('s0', 'Season 0', now() - interval '1 day', now() + interval '29 days')`;
    await sql`insert into trades_ledger ${sql([
      row('1', { venue: 'pons-curve', ts: new Date() }),
      row('2', { trader: '0x' + '2'.repeat(40), ts: new Date(Date.now() - 3 * 86_400_000) }),
      row('3', { fee_token: USDG, fee_amount: '2500000', ts: new Date() }),
      row('4', { status: 'submitted', ts: new Date() }),
    ] as never)}`;
    const ely = (id: string, o: Record<string, unknown>) => row(id, { chain_id: 99901, side: 'buy', quote_asset: 'ETH', amount_in: '0', amount_out: '0', cashback_accrual: '0', ...o });
    await sql`insert into trades_ledger ${sql([
      // Elysium (99901): must not leak into the Robinhood Chain totals above. 0.02 HYPE fee on a 2 HYPE buy;
      // 1 USDC fee on a sell that paid out 99 USDC (notional 100).
      ely('e1', { fee_amount: '20000000000000000', side: 'buy', quote_asset: 'ETH', amount_in: '2000000000000000000', amount_out: '5', cashback_accrual: '6000000000000000', ts: new Date() }),
      ely('e2', { trader: '0x' + '3'.repeat(40), fee_token: USDC, fee_amount: '1000000', side: 'sell', quote_asset: 'USDG', amount_in: '7', amount_out: '99000000', cashback_accrual: '300000', ts: new Date(Date.now() - 3 * 86_400_000) }),
      ely('e3', { status: 'submitted', ts: new Date() }),
    ] as never)}`;
    await sql`insert into cashback_payouts ${sql([
      { id: 'p1', batch: 'b1', chain_id: 99901, wallet: '0x' + '1'.repeat(40), fee_token: ETH, amount: '6000000000000000', status: 'paid' },
      { id: 'p2', batch: 'b2', chain_id: 4663, wallet: '0x' + '1'.repeat(40), fee_token: ETH, amount: '1', status: 'pending' },
    ] as never)}`;
    // HYPE/USD from the (stubbed) Elysium API.
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (u: unknown, init?: RequestInit) =>
      String(u) === 'http://elysium-api.test/chain' ? Response.json({ native: { usd: 40 } }) : realFetch(u as string, init)) as typeof fetch;
    restoreFetch = () => (globalThis.fetch = realFetch);
    // Trade 3's own swap, $1,000 (two legs in one tx: the largest counts). Trades 1 and 2 aren't indexed yet.
    await sql`insert into swaps (tx, log_index, token, pool, block, time, trader, side, token_amount, quote, quote_amount, usd)
      values (${'0x' + '3'.padStart(64, '0')}, 0, ${'0x' + 'a'.repeat(40)}, ${'0x' + 'b'.repeat(40)}, 1, now(), ${'0x' + '1'.repeat(40)}, 'buy', 1, ${USDG}, 1000000000, 1000),
             (${'0x' + '3'.padStart(64, '0')}, 1, ${'0x' + 'a'.repeat(40)}, ${'0x' + 'c'.repeat(40)}, 1, now(), ${'0x' + '1'.repeat(40)}, 'buy', 1, ${USDG}, 999000000, 999)`;
  });
  let restoreFetch = () => undefined as unknown;
  afterAll(async () => {
    restoreFetch();
    resetPauseCache();
    await db?.drop();
  });

  it('totals confirmed fees all-time and for the current season, without trader addresses', async () => {
    resetPauseCache();
    const res = await api.request('/transparency', {}, {
      DATABASE_URL: db.url, RPC_URL: 'http://rpc.invalid', PUBLIC_RPC_URL: 'http://127.0.0.1:9',
      ELYSIUM_RPC_URL: 'http://127.0.0.1:9', ELYSIUM_API_URL: 'http://elysium-api.test',
    }, ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('s-maxage=60');
    const body = (await res.json()) as Awaited<ReturnType<typeof transparency>>;
    expect(body.treasury.address).toBe(RUSHR_TREASURY);
    expect(body.treasury.explorer).toBe(`https://robinhoodchain.blockscout.com/address/${RUSHR_TREASURY}`);
    expect(body.feeRate).toMatchObject({ currentBps: 100, standardBps: 100, beta: false, split: { cashbackBps: 3000, buybackBps: 2000, treasuryBps: 5000, referrerBps: 2000 } });
    expect(body.cashback).toEqual({ schedule: 'weekly', byToken: [] }); // Robinhood Chain only: no Elysium accruals
    expect(body.fees.allTime).toMatchObject({ trades: 3, traders: 2, volumeUsd: 1000, usd: 6.5 });
    expect(body.fees.allTime.byRoute.curve.trades).toBe(1);
    expect(body.fees.allTime.byRoute.uniswap.trades).toBe(2);
    expect(body.fees.season).toMatchObject({ id: 's0', trades: 2, traders: 1, usd: 4.5 });
    expect(body.treasury.balances).toBeNull(); // RPC unreachable: null, not an error
    expect(body.buybacks).toEqual(PLATFORM_BUYBACKS);
    expect(body.creatorTax).toMatchObject({ earned: { pending: null }, claimed: { claims: [] }, asOf: null });
    expect(JSON.stringify(body)).not.toContain('1'.repeat(40));

    // Elysium's own section: HYPE at $40 (0.02 HYPE = $0.80) + 1 USDC; volume 2 HYPE ($80) + 100 USDC.
    const e = body.chains.elysium!;
    expect(e).toMatchObject({ chainId: 99901, hypeUsd: 40, explorer: 'https://elysium.kinetiq.xyz/explorer', balances: null });
    expect(e.treasury).toMatchObject({ kind: 'eoa', temporary: true, explorer: `https://elysium.kinetiq.xyz/explorer/address/${e.treasury.address}` });
    expect(e.fees.allTime).toMatchObject({ trades: 2, traders: 2, usd: 1.8, volumeUsd: 180 });
    expect(e.fees.allTime.byToken.map((t) => [t.token, t.amount, t.usd])).toEqual([['HYPE', '0.02', 0.8], ['USDC', '1', 1]]);
    expect(e.fees.season).toMatchObject({ id: 's0', trades: 1, usd: 0.8, volumeUsd: 80 });
    expect(e.cashback.byToken.sort((a, b) => a.feeToken.localeCompare(b.feeToken))).toEqual([
      { feeToken: ETH, accrued: '6000000000000000', paid: '6000000000000000', pending: '0', traders: 1, usd: { accrued: 0.24, paid: 0.24, pending: 0 } },
      { feeToken: USDC, accrued: '300000', paid: '0', pending: '0', traders: 1, usd: { accrued: 0.3, paid: 0, pending: 0 } },
    ]);
  });

  it('serves the last good Elysium treasury reading when its RPC fails', async () => {
    const at = '2026-12-06T00:00:00.000Z';
    await db.sql`insert into indexer_state (key, value) values ('treasury_balances_elysium', ${db.sql.json({ HYPE: { raw: '1', amount: '0.000000000000000001' }, USDC: { raw: '0', amount: '0' }, at })})`;
    const body = await transparency(db.sql, ['http://127.0.0.1:9'], { rpcUrls: ['http://127.0.0.1:9'], apiUrl: 'http://elysium-api.test' });
    expect(body.chains.elysium!.balances).toMatchObject({ HYPE: { raw: '1' }, at });
    // Robinhood Chain's numbers are what they were before Elysium.
    expect(body.fees.allTime).toMatchObject({ trades: 3, traders: 2, volumeUsd: 1000, usd: 6.5 });
  });
});

describe('readElysiumBalances', () => {
  it('reads HYPE and USDC of the Elysium treasury', async () => {
    const { readElysiumBalances } = await import('../src/transparency');
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
      const calls = JSON.parse(String(init?.body)) as { id: number; method: string; params: [{ to?: string }, string] }[];
      return Response.json(calls.map((c) => ({
        jsonrpc: '2.0', id: c.id,
        result: c.method === 'eth_getBalance' ? '0x' + (15n * 10n ** 17n).toString(16) : '0x' + (12_340_000n).toString(16).padStart(64, '0'),
      })));
    }) as typeof fetch;
    try {
      const b = await readElysiumBalances('http://rpc.test');
      expect(b.HYPE.amount).toBe('1.5');
      expect(b.USDC.amount).toBe('12.34');
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe('readBalances', () => {
  it('totals the Safe and the legacy treasury, and lists each account', async () => {
    const { readBalances } = await import('../src/transparency');
    const { LEGACY_TREASURIES } = await import('@rushr/trade');
    const legacy = LEGACY_TREASURIES[0]!.toLowerCase();
    const eth: Record<string, bigint> = { [RUSHR_TREASURY.toLowerCase()]: 10n ** 18n, [legacy]: 650_000_000_000_000n };
    const usdg: Record<string, bigint> = { [RUSHR_TREASURY.toLowerCase()]: 2_500_000n, [legacy]: 0n };
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
      const calls = JSON.parse(String(init?.body)) as { id: number; method: string; params: [unknown, string] }[];
      return Response.json(calls.map((c) => {
        if (c.method === 'eth_getBalance') return { jsonrpc: '2.0', id: c.id, result: '0x' + eth[String(c.params[0]).toLowerCase()]!.toString(16) };
        const who = '0x' + (c.params[0] as { data: string }).data.slice(-40);
        return { jsonrpc: '2.0', id: c.id, result: '0x' + usdg[who]!.toString(16).padStart(64, '0') };
      }));
    }) as typeof fetch;
    try {
      const b = await readBalances('http://rpc.test', RUSHR_TREASURY);
      expect(b.ETH.amount).toBe('1.00065');
      expect(b.USDG.amount).toBe('2.5');
      expect(b.accounts!.map((a) => [a.address.toLowerCase(), a.role, a.ETH.amount])).toEqual([
        [RUSHR_TREASURY.toLowerCase(), 'current', '1'], [legacy, 'legacy', '0.00065'],
      ]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
