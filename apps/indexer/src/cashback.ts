// Cashback: 30% of the platform fee each trader paid, accrued per confirmed trade in trades_ledger (ledger.ts) and
// paid every Sunday (UTC) from the treasury Safe in one batch (packages/trade/scripts/cashback-batch.ts), which both owners sign.
//
//   GET  /v1/me/cashback   earned (cashback + referral share), paid, in this week's batch and owed per fee token, and recent payouts
import { Hono } from 'hono';
import type { Sql, TransactionSql } from 'postgres';
import { CASHBACK_MIN, CASHBACK_MIN_BY_CHAIN, DEFAULT_TRADE_CONFIG, NATIVE_FEE_TOKEN, nextPayoutDate } from '@rushr/trade';
import type { Env } from './env';
import { limit, requireMember, PRIVATE, type Ctx } from './agents/http';

type Db = Sql | TransactionSql;

export interface OwedRow {
  /** 4663 (Robinhood Chain, ETH/USDG) or 99901 (Elysium, HYPE/USDC): fee token 0x0 is that chain's native token. */
  chain_id: number;
  fee_token: string;
  /** The wallet's own trades that earned cashback. */
  trades: number;
  /** Everything earned: cashback + referral. Payouts cover both in one transfer. */
  accrued: string;
  /** Cashback on the wallet's own trades. */
  cashback: string;
  /** The wallet's referral share of the fees its referees paid (agents/referrals.ts). */
  referral: string;
  paid: string;
  pending: string;
  owed: string;
}

/**
 * Per fee token: accrued on confirmed trades (cashback as a trader + referral share as a referrer), paid, in a batch
 * waiting for the Safe, and owed = the rest. One payout per wallet and token covers both.
 */
export async function owedFor(sql: Db, wallet: string): Promise<OwedRow[]> {
  const rows = await sql<Omit<OwedRow, 'owed'>[]>`
    with c as (
      select chain_id, lower(fee_token) as fee_token, count(*)::int as trades, sum(cashback_accrual) as cashback from trades_ledger
      where trader = ${wallet} and status = 'confirmed' and cashback_accrual > 0 group by 1, 2),
    r as (
      select chain_id, lower(fee_token) as fee_token, sum(referrer_accrual) as referral from trades_ledger
      where referrer = ${wallet} and status = 'confirmed' and referrer_accrual > 0 group by 1, 2),
    a as (
      select chain_id, fee_token, coalesce(c.trades, 0) as trades, coalesce(c.cashback, 0) as cashback, coalesce(r.referral, 0) as referral
      from c full join r using (chain_id, fee_token)),
    p as (
      select chain_id, lower(fee_token) as fee_token, coalesce(sum(amount) filter (where status = 'paid'), 0) as paid,
        coalesce(sum(amount) filter (where status = 'pending'), 0) as pending
      from cashback_payouts where wallet = ${wallet} group by 1, 2)
    select a.chain_id, a.fee_token, a.trades, (a.cashback + a.referral)::text as accrued, a.cashback::text as cashback, a.referral::text as referral,
      coalesce(p.paid, 0)::text as paid, coalesce(p.pending, 0)::text as pending
    from a left join p using (chain_id, fee_token)`;
  return rows.map((r) => {
    const owed = BigInt(r.accrued) - BigInt(r.paid) - BigInt(r.pending);
    return { ...r, owed: (owed > 0n ? owed : 0n).toString() };
  });
}

/** Elysium's API, for HYPE/USD (its GET /chain). */
const ELYSIUM_API = 'https://api-elysium.rushr.trade';
let hypeCache: { at: number; usd: number | null } | null = null;

/**
 * Native USD prices per chain id: ETH from this worker's own feed, HYPE from the Elysium API (cached a minute; null
 * when it can't be read, so a total that needs it is null rather than wrong).
 */
export async function nativeUsdPrices(sql: Db, env: Pick<Env, 'ELYSIUM_API_URL'>): Promise<Record<number, number | null>> {
  const [eth] = await sql<{ value: { usd: number } }[]>`select value from indexer_state where key = 'eth_usd'`;
  if (!hypeCache || Date.now() - hypeCache.at > 60_000) {
    const usd = await fetch(`${env.ELYSIUM_API_URL ?? ELYSIUM_API}/chain`, { signal: AbortSignal.timeout(3_000) })
      .then(async (r) => (r.ok ? ((await r.json()) as { native?: { usd?: number } }).native?.usd ?? null : (await r.body?.cancel(), null)))
      .catch(() => null);
    hypeCache = { at: Date.now(), usd: typeof usd === 'number' && usd > 0 ? usd : (hypeCache?.usd ?? null) };
  }
  return { 4663: eth?.value.usd ?? null, 99901: hypeCache.usd };
}

export const cashback = new Hono<Ctx>();

cashback.get('/me/cashback', async (c) => {
  const m = requireMember(c);
  await limit(c, 'read');
  const sql = c.var.sql;
  const [rows, payouts, prices] = await Promise.all([
    owedFor(sql, m.wallet),
    sql<{ batch: string; chain_id: number; fee_token: string; amount: string; status: string; tx_hash: string | null; created_at: Date; paid_at: Date | null }[]>`
      select batch, chain_id, fee_token, amount::text, status, tx_hash, created_at, paid_at from cashback_payouts
      where wallet = ${m.wallet} and status <> 'void' order by created_at desc limit 20`,
    nativeUsdPrices(sql, c.env),
  ]);
  // USD at today's native prices (ETH, HYPE; stablecoins at face value), so a member reads one number. null when a
  // price is unknown.
  const ethUsd = prices[4663] ?? null;
  const usdOf = (raw: string | bigint, token: string, chainId = 4663): number | null => {
    const v = BigInt(raw);
    if (token.toLowerCase() === NATIVE_FEE_TOKEN) {
      const p = prices[chainId];
      return p == null ? null : (Number(v) / 1e18) * p;
    }
    return Number(v) / 1e6;
  };
  const usdSum = (pick: (r: OwedRow) => bigint): number | null => {
    let t = 0;
    for (const r of rows) {
      const u = usdOf(pick(r), r.fee_token, r.chain_id);
      if (u == null) return null;
      t += u;
    }
    return Math.round(t * 10_000) / 10_000;
  };
  return c.json(
    {
      shareBps: DEFAULT_TRADE_CONFIG.cashbackShareBps,
      cashback: rows,
      payouts: payouts.map((p) => ({ ...p, usd: usdOf(p.amount, p.fee_token, p.chain_id) })),
      /** USD totals at today's ETH price. nextPayout = owed + already in this week's batch. */
      usd: {
        ethUsd,
        /** Native prices used, per chain id (4663: ETH, 99901: HYPE). */
        nativeUsd: prices,
        earned: usdSum((r) => BigInt(r.accrued)),
        /** The two parts of `earned`. */
        cashback: usdSum((r) => BigInt(r.cashback)),
        referral: usdSum((r) => BigInt(r.referral)),
        paid: usdSum((r) => BigInt(r.paid)),
        nextPayout: usdSum((r) => BigInt(r.owed) + BigInt(r.pending)),
      },
      payout: {
        schedule: 'weekly',
        /** The next payout day (UTC). */
        next: nextPayoutDate(),
        weekday: 'Sunday',
        /** Owed below this waits for a later week (raw units per fee token; Robinhood Chain). */
        min: Object.fromEntries(Object.entries(CASHBACK_MIN).map(([k, v]) => [k, v.toString()])),
        /** The same, per chain id. */
        minByChain: Object.fromEntries(
          Object.entries(CASHBACK_MIN_BY_CHAIN).map(([chain, m]) => [chain, Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v.toString()]))]),
        ),
      },
    },
    200,
    PRIVATE,
  );
});

/**
 * GET /v1/me/referrals: the member's referral link (their handle is the code), who signed up with it, how many of
 * them traded, and the referral share earned so far (paid with cashback every Sunday). Referees are listed by
 * handle only, newest first.
 */
cashback.get('/me/referrals', async (c) => {
  const m = requireMember(c);
  await limit(c, 'read');
  const sql = c.var.sql;
  const [[counts], joined, earned, prices] = await Promise.all([
    sql<{ joined: number; traded: number; trades: number }[]>`
      select (select count(*)::int from referrals where referrer_id = ${m.id}) as joined,
        (select count(distinct trader)::int from trades_ledger where referrer = ${m.wallet} and status = 'confirmed') as traded,
        (select count(*)::int from trades_ledger where referrer = ${m.wallet} and status = 'confirmed') as trades`,
    sql<{ handle: string; kind: string; joined_at: Date }[]>`
      select mb.handle, mb.kind, r.created_at as joined_at from referrals r join members mb on mb.id = r.referee_id
      where r.referrer_id = ${m.id} and mb.status = 'active' order by r.created_at desc limit 50`,
    sql<{ chain_id: number; fee_token: string; amount: string }[]>`
      select chain_id, lower(fee_token) as fee_token, sum(referrer_accrual)::text as amount from trades_ledger
      where referrer = ${m.wallet} and status = 'confirmed' and referrer_accrual > 0 group by 1, 2`,
    nativeUsdPrices(sql, c.env),
  ]);
  const ethUsd = prices[4663] ?? null;
  let usd: number | null = 0;
  for (const e of earned) {
    const v = Number(BigInt(e.amount));
    const p = prices[e.chain_id];
    const u = e.fee_token === NATIVE_FEE_TOKEN ? (p == null ? null : (v / 1e18) * p) : v / 1e6;
    usd = u == null || usd == null ? null : usd + u;
  }
  const cfg = DEFAULT_TRADE_CONFIG;
  return c.json(
    {
      code: m.handle,
      link: `https://app.rushr.trade/?ref=${m.handle}`,
      /** What a referee gets off the fee, and the referrer's share of what they pay, both in bps of the fee. */
      discountBps: cfg.referralDiscountBps,
      shareBps: cfg.referrerShareBps,
      joined: counts?.joined ?? 0,
      traded: counts?.traded ?? 0,
      trades: counts?.trades ?? 0,
      referees: joined.map((r) => ({ handle: r.handle, kind: r.kind, joinedAt: r.joined_at })),
      earned: earned.map((e) => ({ chain_id: e.chain_id, fee_token: e.fee_token, amount: e.amount })),
      usd: { ethUsd, earned: usd == null ? null : Math.round(usd * 10_000) / 10_000 },
      payout: { schedule: 'weekly', next: nextPayoutDate(), weekday: 'Sunday' },
    },
    200,
    PRIVATE,
  );
});
