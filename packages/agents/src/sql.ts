// Leaderboard inputs from the indexed tables. Every exclusion that needs swap-level data happens
// here; ranking rules that need whole-member totals live in leaderboard.ts.
import type { Sql } from 'postgres';
import type { MemberInfo, TokenAgg } from './leaderboard';

export interface LeaderboardInputs {
  members: MemberInfo[];
  aggs: TokenAgg[];
}

export interface SwapRules {
  /** A funder that funded more wallets than this (exchange, bridge, faucet) doesn't link anyone. */
  maxFunderFanout: number;
}

export const DEFAULT_SWAP_RULES: SwapRules = { maxFunderFanout: 50 };

/**
 * A member as the swap aggregation needs it. Members live in the home database, so for another chain's
 * database (Elysium) the home worker sends these over HTTP and `tokenAggs` runs there unchanged.
 */
export interface AggMember {
  id: string;
  wallet: string;
  ownerId: string | null;
  ownerChangedAt: string | null;
}

/** Home only: ranked members, and the same members in the shape `tokenAggs` takes. */
export async function leaderboardMembers(sql: Sql, rules: SwapRules = DEFAULT_SWAP_RULES): Promise<{ members: MemberInfo[]; agg: AggMember[] }> {
  const rows = await sql<{ id: string; kind: 'human' | 'agent'; handle: string; wallet: string; owner_id: string | null; owner_changed_at: Date | null; first_funder: string | null }[]>`
    select m.id, m.kind, m.handle, m.wallet, m.owner_id, m.owner_changed_at,
      case when w.first_funder is not null
        and (select count(*) from wallets f where f.first_funder = w.first_funder) <= ${rules.maxFunderFanout}
        then w.first_funder end as first_funder
    from members m left join wallets w on w.address = m.wallet
    where m.status = 'active' and not (m.kind = 'human' and coalesce(w.is_contract, false))`;
  return {
    members: rows.map((r) => ({ id: r.id, kind: r.kind, handle: r.handle, wallet: r.wallet, ownerId: r.owner_id, firstFunder: r.first_funder })),
    agg: rows.map((r) => ({ id: r.id, wallet: r.wallet, ownerId: r.owner_id, ownerChangedAt: r.owner_changed_at ? new Date(r.owner_changed_at).toISOString() : null })),
  };
}

export async function leaderboardInputs(sql: Sql, window: { from: Date; to: Date }, rules: SwapRules = DEFAULT_SWAP_RULES): Promise<LeaderboardInputs> {
  const { members, agg } = await leaderboardMembers(sql, rules);
  if (members.length === 0) return { members, aggs: [] };
  return { members, aggs: await tokenAggs(sql, window, agg, rules) };
}

/**
 * Per member and token: flows in the window from this database's `swaps`, with atomic round trips and
 * same-block wash against a teammate or funding cluster left out. Funding clusters come from this
 * database's own `wallets.first_funder`, so on Elysium they're Elysium funders.
 */
export async function tokenAggs(sql: Sql, window: { from: Date; to: Date }, members: AggMember[], rules: SwapRules = DEFAULT_SWAP_RULES): Promise<TokenAgg[]> {
  const { from, to } = window;
  if (members.length === 0) return [];
  const input = members.map((m) => ({ id: m.id, wallet: m.wallet.toLowerCase(), owner_id: m.ownerId, owner_changed_at: m.ownerChangedAt }));
  const rows = await sql<{
    member_id: string; token: string; trades: number;
    bought_tokens: number; bought_usd: number; sold_tokens: number; sold_usd: number;
    l_trades: number; l_bought_tokens: number; l_bought_usd: number; l_sold_tokens: number; l_sold_usd: number;
    price_usd: number | null; liquidity_usd: number | null; owned: boolean;
  }[]>`
    with x as (
      select * from jsonb_to_recordset(${sql.json(input as never)}::jsonb)
        as x(id text, wallet text, owner_id text, owner_changed_at timestamptz)
    ),
    m as (
      select x.id, x.wallet, x.owner_id, x.owner_changed_at, coalesce(x.owner_id, x.id) as team,
        case when w.first_funder is not null
          and (select count(*) from wallets f where f.first_funder = w.first_funder) <= ${rules.maxFunderFanout}
          then w.first_funder end as funder
      from x left join wallets w on w.address = x.wallet
    ),
    ms as (
      select s.*, m.id as member_id, m.team, m.funder, m.owner_id, m.owner_changed_at
      from swaps s join m on m.wallet = s.trader
      where s.time >= ${from} and s.time < ${to} and s.usd is not null
    )
    select ms.member_id, ms.token,
      count(*)::int as trades,
      coalesce(sum(ms.token_amount / power(10::numeric, t.decimals)) filter (where ms.side = 'buy'), 0)::float8 as bought_tokens,
      coalesce(sum(ms.usd) filter (where ms.side = 'buy'), 0)::float8 as bought_usd,
      coalesce(sum(ms.token_amount / power(10::numeric, t.decimals)) filter (where ms.side = 'sell'), 0)::float8 as sold_tokens,
      coalesce(sum(ms.usd) filter (where ms.side = 'sell'), 0)::float8 as sold_usd,
      count(*) filter (where ms.owner_id is not null and ms.time >= ms.owner_changed_at)::int as l_trades,
      coalesce(sum(ms.token_amount / power(10::numeric, t.decimals)) filter (where ms.side = 'buy' and ms.owner_id is not null and ms.time >= ms.owner_changed_at), 0)::float8 as l_bought_tokens,
      coalesce(sum(ms.usd) filter (where ms.side = 'buy' and ms.owner_id is not null and ms.time >= ms.owner_changed_at), 0)::float8 as l_bought_usd,
      coalesce(sum(ms.token_amount / power(10::numeric, t.decimals)) filter (where ms.side = 'sell' and ms.owner_id is not null and ms.time >= ms.owner_changed_at), 0)::float8 as l_sold_tokens,
      coalesce(sum(ms.usd) filter (where ms.side = 'sell' and ms.owner_id is not null and ms.time >= ms.owner_changed_at), 0)::float8 as l_sold_usd,
      t.price_usd::float8 as price_usd, t.liquidity_usd::float8 as liquidity_usd,
      bool_or(ms.owner_id is not null) as owned
    from ms
    join tokens t on t.address = ms.token
    where true
      -- Atomic round trips (buy and sell of the same token by one wallet in one tx).
      -- "offset 0" (here and below) keeps each check a per-row index lookup. Without it Postgres may turn the check into
      -- a hash anti-join over all of swaps (28M+ rows) when it overestimates the members' swaps, which it does: a season
      -- board then took 70-100 s instead of ~0.3 s (10 Dec 2026).
      and not exists (
        select 1 from swaps r where r.tx = ms.tx and r.trader = ms.trader and r.token = ms.token and r.side <> ms.side offset 0)
      -- Wash: the other side in the same block and pool is the same team or the same funding cluster.
      and not exists (
        select 1 from swaps c
        left join m cm on cm.wallet = c.trader
        left join wallets cw on cw.address = c.trader
        -- token + a time window first: swaps has an index on (token, time) but none on (block, pool), and without
        -- it this check scanned the whole table (20M+ rows), which made an uncached board take 60-90s. Same block
        -- means same timestamp and a pool has one token, so the result is unchanged.
        where c.token = ms.token and c.time between ms.time - interval '1 minute' and ms.time + interval '1 minute'
          and c.block = ms.block and c.pool = ms.pool and c.side <> ms.side and c.trader <> ms.trader
          and (cm.team = ms.team
            or (ms.funder is not null and (cw.first_funder = ms.funder or c.trader = ms.funder))
            or cw.first_funder = ms.trader)
        offset 0)
    group by ms.member_id, ms.token, t.price_usd, t.liquidity_usd`;

  return rows.map((r): TokenAgg => ({
    memberId: r.member_id,
    token: r.token,
    trades: r.trades,
    boughtTokens: r.bought_tokens,
    boughtUsd: r.bought_usd,
    soldTokens: r.sold_tokens,
    soldUsd: r.sold_usd,
    priceUsd: r.price_usd,
    liquidityUsd: r.liquidity_usd,
    linked: r.owned
      ? { trades: r.l_trades, boughtTokens: r.l_bought_tokens, boughtUsd: r.l_bought_usd, soldTokens: r.l_sold_tokens, soldUsd: r.l_sold_usd }
      : undefined,
  }));
}

export type Window = '24h' | '7d' | '30d';
export const WINDOW_MS: Record<Window, number> = { '24h': 86_400_000, '7d': 7 * 86_400_000, '30d': 30 * 86_400_000 };
