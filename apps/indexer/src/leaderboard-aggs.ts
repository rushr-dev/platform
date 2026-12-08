// Leaderboard aggregates for another chain. Members live in the home database, swaps in each chain's own database,
// so the home worker POSTs its member list here (`/leaderboard/aggs` on the Elysium worker) and this runs the same
// swap aggregation as the home board (`tokenAggs` in @rushr/agents/sql) against this worker's database.
//
// The data is public (on-chain swaps of public member wallets), but the query is heavy, so: behind
// LEADERBOARD_AGGS_ENABLED, a member and window cap, and one in-flight/cached result per body for 60s per isolate.
import type { Sql } from 'postgres';
import { tokenAggs, type AggMember } from '@rushr/agents/sql';
import type { TokenAgg } from '@rushr/agents/leaderboard';

export const MAX_AGG_MEMBERS = 5_000;
export const MAX_AGG_WINDOW_MS = 120 * 86_400_000;
const TTL_MS = 60_000;

export interface AggsRequest {
  from: string;
  to: string;
  members: AggMember[];
}

export class AggsError extends Error {
  constructor(message: string) {
    super(message);
  }
}

const ADDR = /^0x[0-9a-f]{40}$/;

/** Validates the body; throws AggsError with a message for a 422. */
export function parseAggsRequest(body: unknown): { from: Date; to: Date; members: AggMember[] } {
  if (!body || typeof body !== 'object') throw new AggsError('Body must be a JSON object.');
  const b = body as Partial<AggsRequest>;
  const from = new Date(String(b.from));
  const to = new Date(String(b.to));
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from) throw new AggsError('from and to must be ISO times with from < to.');
  if (to.getTime() - from.getTime() > MAX_AGG_WINDOW_MS) throw new AggsError('The window is at most 120 days.');
  if (!Array.isArray(b.members)) throw new AggsError('members must be an array.');
  if (b.members.length > MAX_AGG_MEMBERS) throw new AggsError(`At most ${MAX_AGG_MEMBERS} members.`);
  const members: AggMember[] = [];
  for (const m of b.members) {
    const wallet = typeof m?.wallet === 'string' ? m.wallet.toLowerCase() : '';
    if (typeof m?.id !== 'string' || !m.id || m.id.length > 64 || !ADDR.test(wallet)) throw new AggsError('Each member needs an id and a wallet address.');
    const ownerId = typeof m.ownerId === 'string' && m.ownerId ? m.ownerId.slice(0, 64) : null;
    const changed = m.ownerChangedAt ? new Date(m.ownerChangedAt) : null;
    members.push({ id: m.id, wallet, ownerId, ownerChangedAt: changed && !Number.isNaN(changed.getTime()) ? changed.toISOString() : null });
  }
  return { from, to, members };
}

const memo = new Map<string, { at: number; v: Promise<TokenAgg[]> }>();

async function keyOf(req: { from: Date; to: Date; members: AggMember[] }): Promise<string> {
  // Round the window to the minute so a running board (to = now) shares one result per minute.
  const minute = (d: Date) => Math.floor(d.getTime() / 60_000);
  const text = JSON.stringify([minute(req.from), minute(req.to), req.members.map((m) => [m.id, m.wallet, m.ownerId, m.ownerChangedAt])]);
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Cached per body for 60s; concurrent identical requests share one query. */
export async function cachedAggs(sql: Sql, req: { from: Date; to: Date; members: AggMember[] }): Promise<TokenAgg[]> {
  const key = await keyOf(req);
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.v;
  const v = tokenAggs(sql, { from: req.from, to: req.to }, req.members);
  memo.set(key, { at: Date.now(), v });
  v.catch(() => memo.delete(key));
  if (memo.size > 50) memo.delete(memo.keys().next().value!);
  return v;
}

/** Test hook. */
export const resetAggsMemo = () => memo.clear();
