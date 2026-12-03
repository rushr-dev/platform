import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decodeLogs, subscribedTopics, type PoolInfo, type RawLog } from '../src/ingest/decode';
import { ELYSIUM, ELYSIUM_TOPICS, setActiveChain } from '../src/chain/index';
import { ROBINHOOD } from '../src/chain/robinhood';

/**
 * Real Elysium receipts (3 Dec 2026): a Montra launch (tx 0x15a2b749…) and a swap that graduated a pool
 * (tx 0x623d72a6…). Montra emits TokenLaunched(token, creator, poolId) and Graduated(poolId).
 */
const fx = JSON.parse(readFileSync(new URL('./fixtures/elysium-montra.json', import.meta.url), 'utf8')) as { launch: RawLog[]; graduation: RawLog[] };
const TOKEN = '0xa9f15598e82d5ac964896514693e0e17591555fb';
const CREATOR = '0x0e0844673ee06053659ab7c4f1431403f8f2ce3e';
const POOL = '0x2f425d8992452cad81e18ae36b3335325cd388c6de7a950442f0e5eff6e2550c';
const none = { getPool: () => undefined, isTracked: () => false };

describe('decoding on Elysium', () => {
  beforeAll(() => setActiveChain(ELYSIUM));
  afterAll(() => setActiveChain(ROBINHOOD));

  it('subscribes to the Montra events', () => {
    expect(subscribedTopics()).toEqual(expect.arrayContaining([ELYSIUM_TOPICS.montraTokenLaunched, ELYSIUM_TOPICS.montraGraduated]));
  });

  it('turns a Montra launch into a launch, its HYPE pool and its creator', () => {
    const r = decodeLogs(fx.launch, none);
    const launch = r.launches.find((l) => l.token === TOKEN);
    expect(launch).toMatchObject({ launchpad: 'montra', creator: CREATOR, pool: POOL, quote: '0x0000000000000000000000000000000000000000' });
    const pool = r.pools.find((p) => p.id === POOL);
    expect(pool).toMatchObject({ token: TOKEN, dex: 'uniswap-v4', launchpad: 'montra', tokenIsCurrency0: false, fee: 0x800000, tickSpacing: 200 });
    expect(launch!.initialPrice).toBeTruthy(); // a market cap from the first block
  });

  it("marks a graduation without moving the pool, and still reads that swap", () => {
    const grad = fx.graduation.find((l) => l.topics[0] === ELYSIUM_TOPICS.montraGraduated)!;
    const poolId = grad.topics[1]!.toLowerCase();
    const known: PoolInfo = {
      id: poolId, token: '0x1111111111111111111111111111111111111111', quote: '0x0000000000000000000000000000000000000000',
      tokenIsCurrency0: false, dex: 'uniswap-v4', launchpad: 'montra', hooks: '0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec', block: 1n, time: 1,
    };
    const r = decodeLogs(fx.graduation, { getPool: (id) => (id === poolId ? known : undefined), isTracked: () => true });
    expect(r.migrations).toEqual([expect.objectContaining({ token: known.token, pool: poolId })]);
    expect(r.swaps.some((s) => s.pool === poolId)).toBe(true);
  });
});

describe('the same logs on Robinhood Chain', () => {
  it('are ignored: other PoolManager, no Montra', () => {
    const r = decodeLogs(fx.launch, none);
    expect(r.launches).toEqual([]);
    expect(r.pools).toEqual([]);
    expect(subscribedTopics()).not.toContain(ELYSIUM_TOPICS.montraTokenLaunched);
  });
});
