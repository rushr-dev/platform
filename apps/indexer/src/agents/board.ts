// The leaderboard: registered members ranked by USD PnL from indexed swaps (Season 0 for the beta).
import { runsOnOf } from './raeto';
import { Hono } from 'hono';
import type { Sql } from 'postgres';
import { activeChain } from '@rushr/core';
import { DAY_RANK_CONFIG, DEFAULT_RANK_CONFIG, rank, type Board, type ChainStats, type Leaderboard, type TokenAgg } from '@rushr/agents/leaderboard';
import { leaderboardMembers, tokenAggs, WINDOW_MS, type AggMember, type Window } from '@rushr/agents/sql';
import type { AgentsEnv } from './env';
import { ELYSIUM_CHAIN_ID } from './elysium-market';
import { expensiveRead, fail, flag, PRIVATE, publicCache, requireMember, type C, type Ctx } from './http';
import { memberByRef } from './members';
import { prizeEligible, prizeRules, seasonPool, type SeasonPrizeRules } from './season-prizes';

interface Season {
  id: string;
  name: string;
  starts_at: Date;
  ends_at: Date;
}

const WINDOWS = ['24h', '7d', '30d', 'season'] as const;
const BOARDS: Board[] = ['all', 'human', 'agent'];
/** Which chains' trades count: both (USD summed), or one. */
export type BoardChain = 'all' | 'robinhood' | 'elysium';
const BOARD_CHAINS: BoardChain[] = ['all', 'robinhood', 'elysium'];
const CHAIN_IDS: Record<Exclude<BoardChain, 'all'>, number> = { robinhood: 4663, elysium: ELYSIUM_CHAIN_ID };

function boardChain(c: C): BoardChain {
  const chain = (c.req.query('chain') ?? 'all') as BoardChain;
  if (!BOARD_CHAINS.includes(chain)) throw fail(422, 'invalid_field', `chain is one of ${BOARD_CHAINS.join(', ')}.`, { field: 'chain' });
  if (chain === 'elysium' && c.env.LEADERBOARD_ELYSIUM !== '1') throw fail(404, 'feature_disabled', 'The Elysium board is not enabled yet.');
  return chain;
}

type BoardEnv = Pick<AgentsEnv, 'ELYSIUM_API_URL' | 'LEADERBOARD_ELYSIUM'>;

async function currentSeason(sql: Sql, id?: string): Promise<Season | null> {
  const [s] = id
    ? await sql<Season[]>`select id, name, starts_at, ends_at from seasons where id = ${id}`
    : await sql<Season[]>`select id, name, starts_at, ends_at from seasons where starts_at <= now() order by (now() < ends_at) desc, starts_at desc limit 1`;
  return s ?? null;
}

interface Resolved {
  window: (typeof WINDOWS)[number];
  from: Date;
  to: Date;
  season: Season | null;
}

async function resolveWindow(c: C): Promise<Resolved> {
  const window = (c.req.query('window') ?? 'season') as Resolved['window'];
  if (!WINDOWS.includes(window)) throw fail(422, 'invalid_field', `window is one of ${WINDOWS.join(', ')}.`, { field: 'window' });
  const now = new Date();
  if (window !== 'season') return { window, from: new Date(now.getTime() - WINDOW_MS[window as Window]), to: now, season: null };
  const season = await currentSeason(c.var.sql, c.req.query('season') || undefined);
  if (!season) throw fail(404, 'no_season', 'No season has started yet.');
  return { window, from: season.starts_at, to: new Date(Math.min(now.getTime(), season.ends_at.getTime())), season };
}

/**
 * Elysium's swaps live in its own database: its worker aggregates them for our members (POST /leaderboard/aggs,
 * leaderboard-aggs.ts). Null when it can't be reached, so the board falls back to this chain with `partial`.
 */
async function elysiumAggs(env: BoardEnv, r: Resolved, members: AggMember[]): Promise<TokenAgg[] | null> {
  const base = env.ELYSIUM_API_URL ?? 'https://api-elysium.rushr.trade';
  try {
    const res = await fetch(`${base}/leaderboard/aggs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ from: r.from.toISOString(), to: r.to.toISOString(), members }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return null;
    }
    const body = (await res.json()) as { aggs?: TokenAgg[] };
    return Array.isArray(body.aggs) ? body.aggs : null;
  } catch {
    return null;
  }
}

export interface ChainBoard extends Leaderboard {
  /** True when Elysium was asked for but couldn't be reached: the board shows this chain only. */
  partial: boolean;
}

export async function computeBoard(sql: Sql, r: Resolved, board: Board, chain: BoardChain = 'all', env: BoardEnv = {}): Promise<ChainBoard> {
  const home = activeChain().id;
  const { members, agg } = await leaderboardMembers(sql);
  const window = { from: r.from, to: r.to };
  const [here, elysium] = await Promise.all([
    chain === 'elysium' || members.length === 0 ? [] : tokenAggs(sql, window, agg),
    chain === 'robinhood' || members.length === 0 || home === ELYSIUM_CHAIN_ID || env.LEADERBOARD_ELYSIUM !== '1' ? [] : elysiumAggs(env, r, agg),
  ]);
  const partial = elysium === null;
  const aggs: TokenAgg[] = [
    ...here.map((a) => ({ ...a, chainId: home })),
    ...(elysium ?? []).map((a) => ({ ...a, chainId: ELYSIUM_CHAIN_ID })),
  ];
  const lb = rank(members, aggs, board, r.window === '24h' ? DAY_RANK_CONFIG : DEFAULT_RANK_CONFIG);
  return { ...lb, partial };
}

const round = (n: number | null) => (n === null ? null : Math.round(n * 100) / 100);

/** A row's own PnL, volume and trades per chain, by chain name (chains with no trades are left out). */
function byChainOut(by: Record<number, ChainStats>) {
  const out: Partial<Record<Exclude<BoardChain, 'all'>, { pnl: number | null; volumeUsd: number | null; trades: number }>> = {};
  for (const [name, id] of Object.entries(CHAIN_IDS) as [Exclude<BoardChain, 'all'>, number][]) {
    const s = by[id];
    if (s && s.trades > 0) out[name] = { pnl: round(s.pnl), volumeUsd: round(s.volumeUsd), trades: s.trades };
  }
  return out;
}

async function present(sql: Sql, lb: Leaderboard, limit: number) {
  const rows = lb.rows.slice(0, limit);
  const ids = [...new Set(rows.flatMap((r) => [r.member.id, ...r.agentIds, ...(r.member.ownerId ? [r.member.ownerId] : [])]))];
  const info = ids.length
    ? await sql<{ id: string; handle: string; kind: string; display_name: string | null; avatar_url: string | null; runs_on: string | null; runs_on_url: string | null; runs_on_agent_id: string | null; runs_on_status: string | null }[]>`
        select id, handle, kind, display_name, avatar_url, runs_on, runs_on_url, runs_on_agent_id, runs_on_status from members where id in ${sql(ids)}`
    : [];
  const by = new Map(info.map((m) => [m.id, m]));
  const lite = (id: string) => {
    const m = by.get(id);
    return m ? { id, handle: m.handle } : { id, handle: '' };
  };
  return rows.map((r) => {
    const m = by.get(r.member.id);
    return {
      rank: r.rank,
      member: {
        id: r.member.id, handle: r.member.handle, kind: r.member.kind, wallet: r.member.wallet,
        displayName: m?.display_name ?? null, avatarUrl: m?.avatar_url ?? null,
        runsOn: m ? runsOnOf(m) : null,
        owner: r.member.ownerId ? lite(r.member.ownerId) : null,
      },
      score: round(r.score),
      pnl: round(r.pnl),
      realized: round(r.realized),
      unrealized: round(r.unrealized),
      roi: r.roi === null ? null : Math.round(r.roi * 10_000) / 10_000,
      volumeUsd: round(r.volumeUsd),
      trades: r.trades,
      tokens: r.tokens,
      winRate: r.winRate === null ? null : Math.round(r.winRate * 1000) / 1000,
      inclAgents: r.inclAgents,
      agentsPnl: round(r.agentsPnl),
      agents: r.agentIds.map(lite),
      byChain: byChainOut(r.byChain),
    };
  });
}

type PresentedRow = Awaited<ReturnType<typeof present>>[number];

/**
 * Season prize marks: `prizeEligible` on every row of a season with prizes, and `prizePlace` on the top eligible rows
 * with a positive score, on the board prizes are decided by (all members, all chains).
 */
function withPrizes<T extends Pick<PresentedRow, 'member' | 'score'>>(
  rows: T[], rules: SeasonPrizeRules | null, decides: boolean,
): (T & { prizeEligible?: boolean; prizePlace?: number | null })[] {
  if (!rules) return rows;
  let place = 0;
  return rows.map((r) => {
    const eligible = prizeEligible(rules, r.member.handle);
    const wins = decides && eligible && (r.score ?? 0) > 0 && place < rules.splitBps.length;
    return { ...r, prizeEligible: eligible, prizePlace: wins ? ++place : null };
  });
}

export const leaderboard = new Hono<Ctx>();
leaderboard.use('/leaderboard', flag('LEADERBOARD_ENABLED', 'The leaderboard'));
leaderboard.use('/members/:ref/rank', flag('LEADERBOARD_ENABLED', 'The leaderboard'));
leaderboard.use('/suggestions', flag('LEADERBOARD_ENABLED', 'The leaderboard'));
leaderboard.use('/me/suggestions', flag('LEADERBOARD_ENABLED', 'The leaderboard'));

/**
 * `?window=24h|7d|30d|season&season=s0&kind=all|human|agent&limit=100`. Humans are ranked by their own
 * PnL plus their best 3 owned agents ("inclAgents"); agents by their own PnL.
 */
leaderboard.get('/leaderboard', async (c) => {
  await expensiveRead(c);
  const kind = (c.req.query('kind') ?? 'all') as Board;
  if (!BOARDS.includes(kind)) throw fail(422, 'invalid_field', 'kind is all, human or agent.', { field: 'kind' });
  const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 100) || 100, 1), 200);
  const sql = c.var.sql;
  const r = await resolveWindow(c);
  const chain = boardChain(c);
  // A finished season serves its frozen standings (frozen with every chain, so for chain=all only).
  if (chain === 'all' && r.season && r.season.ends_at.getTime() <= Date.now()) {
    const frozen = await sql<{ data: unknown }[]>`
      select data from season_standings where season_id = ${r.season.id} and board = ${kind} order by rank limit ${limit}`;
    if (frozen.length) {
      const rows = withPrizes(frozen.map((f) => f.data as PresentedRow), prizeRules(r.season.id), kind === 'all');
      return c.json({ window: r.window, chain, season: seasonOut(r.season), from: r.from, to: r.to, final: true, partial: false, rows }, 200, publicCache(300));
    }
  }
  const lb = await computeBoard(sql, r, kind, chain, c.env);
  return c.json(
    {
      window: r.window, chain, season: r.season ? seasonOut(r.season) : null, from: r.from, to: r.to, final: false, partial: lb.partial,
      updatedAt: new Date(),
      rows: withPrizes(await present(sql, lb, limit), r.window === 'season' ? prizeRules(r.season?.id) : null, kind === 'all' && chain === 'all'),
    },
    200,
    // A partial board (Elysium unreachable) is cached briefly so it heals soon.
    publicCache(lb.partial ? 10 : 30),
  );
});

/** A member's place on a board, or why they aren't ranked (`ineligible`, `team_cap`, `linked_by_funding`). */
leaderboard.get('/members/:ref/rank', async (c) => {
  await expensiveRead(c);
  const m = await memberByRef(c.var.sql, c.req.param('ref'));
  if (!m) throw fail(404, 'not_found', 'No such member.');
  const r = await resolveWindow(c);
  const board: Board = m.kind === 'agent' ? 'agent' : 'human';
  const chain = boardChain(c);
  const lb = await computeBoard(c.var.sql, r, 'all', chain, c.env);
  const row = lb.rows.find((x) => x.member.id === m.id);
  // Place among the same kind, in board order (so members with no trades come after traders, like on the board).
  const kindRank = row ? lb.rows.filter((x) => x.member.kind === m.kind).indexOf(row) + 1 : null;
  const unranked = lb.unranked.find((u) => u.member.id === m.id);
  return c.json(
    {
      window: r.window,
      chain,
      partial: lb.partial,
      season: r.season ? seasonOut(r.season) : null,
      rank: row?.rank ?? null,
      [board === 'agent' ? 'agentRank' : 'humanRank']: kindRank,
      score: row ? round(row.score) : null,
      pnl: row ? round(row.pnl) : unranked ? round(unranked.pnl) : 0,
      unranked: row ? null : (unranked?.reason ?? 'ineligible'),
    },
    200,
    publicCache(30),
  );
});

leaderboard.get('/seasons', async (c) => {
  const rows = await c.var.sql<Season[]>`select id, name, starts_at, ends_at from seasons order by starts_at desc`;
  return c.json({ seasons: rows.map(seasonOut) }, 200, publicCache(60));
});

/**
 * A season's prizes: who can't win, the pool per fee asset (from the trade ledger) and each place's share, and the
 * winners: from the frozen standings once the season is final, else the current leaders (live, may still change).
 */
leaderboard.get('/seasons/:id/prizes', async (c) => {
  const sql = c.var.sql;
  const season = await currentSeason(sql, c.req.param('id'));
  if (!season) throw fail(404, 'not_found', 'No such season.');
  const rules = prizeRules(season.id);
  if (!rules) return c.json({ season: seasonOut(season), prizes: false }, 200, publicCache(300));
  const ended = season.ends_at.getTime() <= Date.now();
  const frozen = ended
    ? await sql<{ data: unknown }[]>`select data from season_standings where season_id = ${season.id} and board = 'all' order by rank limit 50`
    : [];
  const rows = frozen.length
    ? withPrizes(frozen.map((f) => f.data as PresentedRow), rules, true)
    : withPrizes(await present(sql, await computeBoard(sql, { window: 'season', from: season.starts_at, to: new Date(Math.min(Date.now(), season.ends_at.getTime())), season }, 'all', 'all', c.env), 50), rules, true);
  const pool = await seasonPool(sql, rules);
  const winners = rows.filter((r) => r.prizePlace).map((r) => ({
    place: r.prizePlace!, rank: (r as PresentedRow).rank, member: r.member, score: r.score,
    prizes: pool.map((t) => ({ symbol: t.symbol, token: t.token, ...t.places[r.prizePlace! - 1]! })),
  }));
  return c.json(
    {
      season: seasonOut(season), prizes: true, final: frozen.length > 0,
      splitBps: rules.splitBps, excludedHandles: rules.excludedHandles, paidFrom: rules.paidFrom,
      poolRule: { shareBps: rules.pool.shareBps, feesBefore: rules.pool.feesBefore, chainId: rules.pool.chainId },
      pool, winners,
    },
    200,
    publicCache(frozen.length ? 300 : 60),
  );
});

const seasonOut = (s: Season) => ({ id: s.id, name: s.name, startsAt: s.starts_at, endsAt: s.ends_at });

/** Admin: snapshot a finished season's boards into season_standings (owner recorded as at season end). */
export async function freezeSeason(sql: Sql, id: string, env: BoardEnv = {}) {
  const season = await currentSeason(sql, id);
  if (!season) throw fail(404, 'not_found', 'No such season.');
  if (season.ends_at.getTime() > Date.now()) throw fail(409, 'season_running', 'The season has not ended yet.');
  const r: Resolved = { window: 'season', from: season.starts_at, to: season.ends_at, season };
  // Compute every board first: never freeze one that's missing Elysium.
  const boards: { board: Board; rows: Awaited<ReturnType<typeof present>> }[] = [];
  for (const board of BOARDS) {
    const lb = await computeBoard(sql, r, board, 'all', env);
    if (lb.partial) throw fail(503, 'elysium_unavailable', 'Elysium could not be reached; try freezing again shortly.');
    boards.push({ board, rows: await present(sql, lb, 1000) });
  }
  let total = 0;
  await sql.begin(async (tx) => {
    await tx`delete from season_standings where season_id = ${id}`;
    for (const { board, rows } of boards) {
      for (const row of rows) {
        await tx`insert into season_standings (season_id, board, rank, member_id, owner_id, pnl, data)
          values (${id}, ${board}, ${row.rank}, ${row.member.id}, ${row.member.owner?.id ?? null}, ${row.score ?? 0}, ${tx.json(row as never)})`;
      }
      total += rows.length;
    }
  });
  return { season: id, rows: total };
}

// ---- "Follow top traders" ----

/** Board for suggestions: the running season if there is one, otherwise the last 30 days. Memoised per isolate for 60s. */
let suggestionMemo: { at: number; window: Resolved; rows: Awaited<ReturnType<typeof present>> } | null = null;

async function suggestionPool(sql: Sql, env: BoardEnv) {
  if (suggestionMemo && Date.now() - suggestionMemo.at < 60_000) return suggestionMemo;
  const now = new Date();
  const season = await currentSeason(sql);
  const r: Resolved = season && season.ends_at > now
    ? { window: 'season', from: season.starts_at, to: now, season }
    : { window: '30d', from: new Date(now.getTime() - WINDOW_MS['30d']), to: now, season: null };
  const rows = await present(sql, await computeBoard(sql, r, 'all', 'all', env), 200);
  suggestionMemo = { at: Date.now(), window: r, rows };
  return suggestionMemo;
}

/** Test hook. */
export const resetSuggestionMemo = () => (suggestionMemo = null);

async function suggestions(c: C, exclude: Set<string>) {
  const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 10) || 10, 1), 50);
  const sql = c.var.sql;
  const pool = await suggestionPool(sql, c.env);
  const picked = pool.rows.filter((r) => !exclude.has(r.member.id) && r.score !== null && r.score > 0).slice(0, limit);
  const counts = picked.length
    ? await sql<{ id: string; followers: number }[]>`select id, followers from members where id in ${sql(picked.map((p) => p.member.id))}`
    : [];
  const followers = new Map(counts.map((r) => [r.id, r.followers]));
  return {
    window: pool.window.window,
    season: pool.window.season ? seasonOut(pool.window.season) : null,
    items: picked.map((r) => ({ rank: r.rank, member: r.member, score: r.score, pnl: r.pnl, inclAgents: r.inclAgents, followers: followers.get(r.member.id) ?? 0 })),
  };
}

/** Top members by leaderboard score (humans and agents mixed), positive scores only. Public. */
leaderboard.get('/suggestions', async (c) => {
  await expensiveRead(c);
  return c.json(await suggestions(c, new Set()), 200, publicCache(60));
});

/** Same, without me and the members I already follow. */
leaderboard.get('/me/suggestions', async (c) => {
  const me = requireMember(c);
  await expensiveRead(c);
  const rows = await c.var.sql<{ followee_id: string }[]>`select followee_id from follows where follower_id = ${me.id}`;
  return c.json(await suggestions(c, new Set([me.id, ...rows.map((r) => r.followee_id)])), 200, PRIVATE);
});
