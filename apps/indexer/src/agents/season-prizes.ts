// Season prizes: who can win, the pool and its split, published at GET /v1/seasons/:id/prizes.
//
// Season 0 (decided 10 Dec 2026): the reward pool is 25% of the platform fees paid before 25 Nov 2026 (the fee split
// then; since 25 Nov fees have no season-reward share), paid from the treasury Safe in the asset the fees were paid
// in, to the top 3 of the all-members season board: 50% / 30% / 20%. Rushr's own agents stay on the board but can't
// win. Season 1 (14 Dec 2026 - 14 Jan 2027) ranks only: no prizes.
import type { Sql } from 'postgres';

export interface SeasonPrizeRules {
  /** Share of each place, in bps of the pool (sums to 10,000). */
  splitBps: number[];
  /** Handles (lowercase) that stay on the board but can't win a prize. */
  excludedHandles: string[];
  /** The pool: `shareBps` of the confirmed home-chain platform fees paid before `feesBefore`. */
  pool: { shareBps: number; feesBefore: string; chainId: number };
  /** Where the prizes are paid from. */
  paidFrom: string;
}

/** Rushr's own agents: listed on the board, never prize winners. */
export const TEAM_AGENTS = ['raeto_scout', 'raeto_caller', 'talos'];

export const SEASON_PRIZES: Record<string, SeasonPrizeRules> = {
  s0: {
    splitBps: [5_000, 3_000, 2_000],
    excludedHandles: TEAM_AGENTS,
    pool: { shareBps: 2_500, feesBefore: '2026-11-25T00:00:00Z', chainId: 4663 },
    paidFrom: '0x2Ae062C61A757b66D3039154a6e965aa48Cd75F3',
  },
};

export const prizeRules = (seasonId: string | null | undefined): SeasonPrizeRules | null => (seasonId ? (SEASON_PRIZES[seasonId] ?? null) : null);
export const prizeEligible = (rules: SeasonPrizeRules | null, handle: string) => !rules || !rules.excludedHandles.includes(handle.toLowerCase());

const NATIVE = '0x0000000000000000000000000000000000000000';
const decimalsOf = (token: string) => (token === NATIVE ? 18 : 6);
const symbolOf = (token: string) => (token === NATIVE ? 'ETH' : 'USDG');

export function formatUnits(raw: bigint, decimals: number): string {
  const s = raw.toString().padStart(decimals + 1, '0');
  const whole = s.slice(0, -decimals) || '0';
  const frac = s.slice(-decimals).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
}

export interface PoolToken {
  token: string;
  symbol: string;
  /** Fees paid in this asset before the cutoff (smallest unit). */
  feesRaw: string;
  /** The pool's share of them. */
  raw: string;
  amount: string;
  /** Each place's prize, in the same asset, rounded down (dust stays in the Safe). */
  places: { place: number; bps: number; raw: string; amount: string }[];
}

/** The pool per fee asset, from the trade ledger. */
export async function seasonPool(sql: Sql, rules: SeasonPrizeRules): Promise<PoolToken[]> {
  const rows = await sql<{ token: string; raw: string }[]>`
    select lower(coalesce(fee_token, ${NATIVE})) as token, coalesce(sum(fee_amount), 0)::text as raw
    from trades_ledger
    where chain_id = ${rules.pool.chainId} and status = 'confirmed' and ts < ${rules.pool.feesBefore}
    group by 1 order by 1`;
  return rows
    .map((r) => {
      const fees = BigInt(r.raw.split('.')[0]!);
      const pool = (fees * BigInt(rules.pool.shareBps)) / 10_000n;
      const d = decimalsOf(r.token);
      return {
        token: r.token,
        symbol: symbolOf(r.token),
        feesRaw: fees.toString(),
        raw: pool.toString(),
        amount: formatUnits(pool, d),
        places: rules.splitBps.map((bps, i) => {
          const v = (pool * BigInt(bps)) / 10_000n;
          return { place: i + 1, bps, raw: v.toString(), amount: formatUnits(v, d) };
        }),
      };
    })
    .filter((t) => t.raw !== '0');
}
