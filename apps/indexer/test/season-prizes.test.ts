// Season 0 prizes: Rushr's own agents stay on the board but can't win, the top 3 eligible members with a positive score
// take 50/30/20 of the pool, and the pool is 25% of the confirmed fees paid before 25 Nov 2026.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pgAvailable, setup } from './harness';

const pg = await pgAvailable();
const w = (n: number) => `0x${String(n).padStart(40, '0')}`;
const E18 = 10n ** 18n;
const NATIVE = '0x0000000000000000000000000000000000000000';

describe.skipIf(!pg)('season prizes', () => {
  let t: Awaited<ReturnType<typeof setup>>;
  let n = 0;
  const roundTrip = async (trader: string, buy: number, sell: number) => {
    for (const [side, usd] of [['buy', buy], ['sell', sell]] as const) {
      n++;
      await t.sql`insert into swaps (tx, log_index, token, pool, block, time, trader, side, token_amount, quote, quote_amount, usd)
        values (${'0xt' + n}, ${n}, 'tok_a', 'pool_a', ${n}, now() - interval '2 hours', ${trader}, ${side}, ${(100n * E18).toString()}, '0x0', '0', ${usd})`;
    }
  };
  const fee = async (ts: string, amount: bigint, status = 'confirmed', chain = 4663) => {
    n++;
    await t.sql`insert into trades_ledger (id, chain_id, status, tx_hash, ts, trader, source_kind, fee_token, fee_amount)
      values (${'l' + n}, ${chain}, ${status}, ${'0xl' + n}, ${ts}, '0xabc', 'web', ${NATIVE}, ${amount.toString()})`;
  };

  beforeAll(async () => {
    t = await setup('prizes');
    await t.sql`insert into tokens (address, name, symbol, decimals, total_supply, deployer, created_block, created_at, price_usd, liquidity_usd)
      values ('tok_a', 'a', 'a', 18, '1', '0xd', 1, now() - interval '30 days', 1, 1000000)`;
    await t.signup('alice', w(1));
    await t.signup('bob', w(2));
    await t.signup('carol', w(3));
    await t.signup('dave', w(4));
    await t.sql`insert into members (id, kind, origin, handle, wallet) values ('m_scout', 'agent', 'self', 'raeto_scout', ${w(9)})`;
    await roundTrip(w(9), 100, 500); // raeto_scout +400: rank 1, but can't win
    await roundTrip(w(1), 100, 300); // alice +200
    await roundTrip(w(2), 100, 200); // bob +100
    await roundTrip(w(3), 100, 150); // carol +50
    await roundTrip(w(4), 100, 90); // dave -10: no prize for a loss
    await t.sql`insert into seasons (id, name, starts_at, ends_at) values ('s0', 'Season 0', now() - interval '7 days', now() + interval '3 days')`;
    // Pool: 25% of confirmed home-chain fees before 25 Nov 2026 = 25% of 1.0 ETH.
    await fee('2026-11-20T00:00:00Z', 6n * 10n ** 17n);
    await fee('2026-11-24T23:59:00Z', 4n * 10n ** 17n);
    await fee('2026-11-25T00:00:00Z', 9n * E18); // after the cutoff
    await fee('2026-11-20T00:00:00Z', 9n * E18, 'submitted'); // not confirmed
    await fee('2026-11-20T00:00:00Z', 9n * E18, 'confirmed', 99901); // Elysium
  });
  afterAll(async () => t?.teardown());

  it('marks the team agent ineligible and gives places to the top 3 eligible with a positive score', async () => {
    const r = await t.call('GET', '/leaderboard');
    const rows = r.json.rows.map((x) => [x.member.handle, x.prizeEligible, x.prizePlace]);
    expect(rows).toEqual([
      ['raeto_scout', false, null],
      ['alice', true, 1],
      ['bob', true, 2],
      ['carol', true, 3],
      ['dave', true, null],
    ]);
    // Places are decided on the all-members board only.
    const humans = await t.call('GET', '/leaderboard?kind=human');
    expect(humans.json.rows.every((x) => x.prizePlace === null)).toBe(true);
    // Rolling windows carry no prize marks.
    expect((await t.call('GET', '/leaderboard?window=7d')).json.rows[0].prizeEligible).toBeUndefined();
  });

  it('publishes the pool, the split and the current winners', async () => {
    const r = await t.call('GET', '/seasons/s0/prizes');
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ prizes: true, final: false, splitBps: [5000, 3000, 2000], excludedHandles: ['raeto_scout', 'raeto_caller', 'talos'] });
    expect(r.json.pool).toEqual([
      {
        token: NATIVE, symbol: 'ETH', feesRaw: (10n ** 18n).toString(), raw: (25n * 10n ** 16n).toString(), amount: '0.25',
        places: [
          { place: 1, bps: 5000, raw: '125000000000000000', amount: '0.125' },
          { place: 2, bps: 3000, raw: '75000000000000000', amount: '0.075' },
          { place: 3, bps: 2000, raw: '50000000000000000', amount: '0.05' },
        ],
      },
    ]);
    expect(r.json.winners.map((x) => [x.place, x.member.handle, x.prizes[0].amount])).toEqual([[1, 'alice', '0.125'], [2, 'bob', '0.075'], [3, 'carol', '0.05']]);
    expect((await t.call('GET', '/seasons/nope/prizes')).status).toBe(404);
  });
});
