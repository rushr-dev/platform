// Social: follows, callouts (linked to the author's real entry trade), feeds, likes, comments, reports.
import { Hono } from 'hono';
import type { Sql, Fragment } from 'postgres';
import { randomId } from '@rushr/agents/crypto';
import { AUTO_HIDE_REPORTS, SOCIAL_LIMITS } from '@rushr/agents/limits';
import { expensiveRead, fail, isAddr, limit, publicCache, PRIVATE, requireMember, str, type C, type Ctx } from './http';
import { activeChain } from '@rushr/core';
import { walletsTrades, type WalletsTrade } from '../wallet-history';
import { memberByRef } from './members';
import { ELYSIUM_CHAIN_ID, REMOTE_CHAINS, SOLANA_CHAIN_ID, callKey, isRemoteChain, remoteCallMarks, remotePeakSince, remoteToken } from './remote-market';
import { isSolanaAddress } from '@rushr/core';
import { callStats, type CallStatRow } from './call-stats';

const PAGE = 20;
const MAX_PAGE = 50;
/** A buy this long before posting counts as the callout's entry. */
const ENTRY_LOOKBACK = '7 days';
/** A buy this soon after posting also counts ("called it, then bought"). */
const ENTRY_LOOKAHEAD = '1 hour';
const LINK = /(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|io|xyz|gg|app|fun|net|org|me|ly|co|to)\b)/i;
const STANCES = ['bullish', 'bearish'] as const;
const REPORT_REASONS = ['spam', 'scam', 'abuse', 'impersonation', 'other'] as const;

const pageSize = (c: C) => Math.min(Math.max(Number(c.req.query('limit') ?? PAGE) || PAGE, 1), MAX_PAGE);

/** Cursor `<iso time>_<id>` for newest-first lists. */
function cursor(c: C): { t: Date; id: string } | null {
  const raw = c.req.query('before');
  if (!raw) return null;
  const i = raw.indexOf('_'); // ISO times have no underscore; ids do
  const t = new Date(raw.slice(0, i));
  if (i < 1 || Number.isNaN(t.getTime())) throw fail(422, 'invalid_cursor', 'Bad "before" cursor.');
  return { t, id: raw.slice(i + 1) };
}
const nextCursor = (rows: { createdAt: Date; id: string }[], n: number) =>
  rows.length === n ? `${new Date(rows[n - 1]!.createdAt).toISOString()}_${rows[n - 1]!.id}` : null;

function body(c: C, max: number, field = 'body'): string {
  const b = (c.var.body ?? {}) as Record<string, unknown>;
  const text = str(b[field], max, field, { required: true })!;
  if (LINK.test(text)) throw fail(422, 'links_not_allowed', 'Links are not allowed during the beta. Mention tokens with $TICKER.');
  return text;
}

export interface CalloutOut {
  id: string;
  createdAt: Date;
  /** The token's chain: 4663 (Robinhood Chain) or 99901 (Elysium). */
  chainId: number;
  author: { id: string; handle: string; kind: string; displayName: string | null; avatarUrl: string | null; owner: { id: string; handle: string } | null };
  token: { address: string; symbol: string | null; name: string | null; imageUrl: string | null };
  stance: 'bullish' | 'bearish';
  body: string;
  atPost: { priceUsd: number | null; marketCapUsd: number | null };
  /** The author's real buy: the latest within 7 days before posting, else the first within 1 hour after. */
  entry: { tx: string; time: Date; priceUsd: number | null; usd: number | null; when: 'before_post' | 'after_post' } | null;
  result: { priceUsd: number | null; sincePostPct: number | null; sinceEntryPct: number | null; peakSincePostPct: number | null };
  likes: number;
  comments: number;
}

const pct = (now: number | null, then: number | null) => (now !== null && then ? (now / then - 1) * 100 : null);

interface CalloutDbRow {
  id: string;
  chain_id: number;
  created_at: Date;
  stance: 'bullish' | 'bearish';
  body: string;
  likes: number;
  comments: number;
  token: string;
  price_at_post: number | null;
  mcap_at_post: number | null;
  author_id: string;
  handle: string;
  kind: string;
  display_name: string | null;
  avatar_url: string | null;
  owner_id: string | null;
  owner_handle: string | null;
  symbol: string | null;
  name: string | null;
  image_url: string | null;
  price_now: number | null;
  entry_tx: string | null;
  entry_time: Date | null;
  entry_price: number | null;
  entry_usd: number | null;
  entry_when: 'before_post' | 'after_post' | null;
  peak: number | null;
}

interface MemberLiteRow {
  id: string;
  handle: string;
  kind: string;
  display_name: string | null;
  avatar_url: string | null;
  created_at: Date;
}

interface CommentRow {
  id: string;
  body: string;
  created_at: Date;
  author_id: string;
  handle: string;
  kind: string;
  display_name: string | null;
  avatar_url: string | null;
}

/** Callouts with authors, tokens, entries and results. `where` is a fragment starting with `and`. */
export async function calloutRows(sql: Sql, where: Fragment, n: number, before: { t: Date; id: string } | null): Promise<CalloutOut[]> {
  const rows = await sql<CalloutDbRow[]>`
    select c.id, c.chain_id, c.created_at, c.stance, c.body, c.likes, c.comments, c.token,
      c.price_at_post_usd::float8 as price_at_post, c.mcap_at_post_usd::float8 as mcap_at_post,
      m.id as author_id, m.handle, m.kind, m.display_name, m.avatar_url, o.id as owner_id, o.handle as owner_handle,
      t.symbol, t.name, t.image_url, t.price_usd::float8 as price_now,
      coalesce(c.entry_tx, late.tx) as entry_tx, coalesce(c.entry_time, late.time) as entry_time,
      coalesce(c.entry_price_usd, late.price_usd)::float8 as entry_price, coalesce(c.entry_usd, late.usd)::float8 as entry_usd,
      case when c.entry_tx is not null then 'before_post' when late.tx is not null then 'after_post' end as entry_when,
      (select max(k.high) from candles k where k.token = c.token and k.interval = '1m' and k.bucket >= date_trunc('minute', c.created_at))::float8 as peak
    from callouts c
    join members m on m.id = c.author_id and m.status = 'active'
    left join members o on o.id = m.owner_id
    left join tokens t on t.address = c.token
    left join lateral (
      select s.tx, s.time, s.price_usd, s.usd from swaps s
      where c.entry_tx is null and s.trader = m.wallet and s.token = c.token and s.side = 'buy'
        and s.time >= c.created_at and s.time < c.created_at + ${ENTRY_LOOKAHEAD}::interval
      order by s.time asc limit 1
    ) late on true
    where c.deleted_at is null and c.hidden_at is null ${where}
      ${before ? sql`and (c.created_at, c.id) < (${before.t}, ${before.id})` : sql``}
    order by c.created_at desc, c.id desc
    limit ${n}`;
  // Elysium and Solana calls: the token, its price now and its peak since the call come from that chain's API (its
  // own database; remote-market.ts).
  await Promise.all(
    rows.filter((r) => isRemoteChain(r.chain_id)).map(async (r) => {
      const [t, peak] = await Promise.all([remoteToken(r.chain_id, r.token), remotePeakSince(r.chain_id, r.token, r.created_at)]);
      r.symbol = t?.symbol ?? null;
      r.name = t?.name ?? null;
      r.image_url = t?.imageUrl ?? null;
      r.price_now = t?.priceUsd ?? null;
      r.peak = peak;
    }),
  );
  return rows.map((r) => {
    const base = r.price_at_post;
    return {
      id: r.id,
      chainId: r.chain_id,
      createdAt: r.created_at,
      author: {
        id: r.author_id, handle: r.handle, kind: r.kind, displayName: r.display_name, avatarUrl: r.avatar_url,
        owner: r.owner_id ? { id: r.owner_id, handle: r.owner_handle ?? '' } : null,
      },
      token: { address: r.token, symbol: r.symbol, name: r.name, imageUrl: r.image_url },
      stance: r.stance,
      body: r.body,
      atPost: { priceUsd: base, marketCapUsd: r.mcap_at_post },
      entry: r.entry_tx && r.entry_time && r.entry_when ? { tx: r.entry_tx, time: r.entry_time, priceUsd: r.entry_price, usd: r.entry_usd, when: r.entry_when } : null,
      result: {
        priceUsd: r.price_now,
        sincePostPct: pct(r.price_now, base),
        sinceEntryPct: pct(r.price_now, r.entry_price),
        peakSincePostPct: pct(r.peak, base),
      },
      likes: r.likes,
      comments: r.comments,
    };
  });
}

async function calloutOr404(sql: Sql, id: string) {
  const [row] = await sql<{ id: string; author_id: string }[]>`select id, author_id from callouts where id = ${id} and deleted_at is null and hidden_at is null`;
  if (!row) throw fail(404, 'not_found', 'No such callout.');
  return row;
}

async function targetMember(c: C) {
  const m = await memberByRef(c.var.sql, c.req.param('ref') ?? '');
  if (!m) throw fail(404, 'not_found', 'No such member.');
  return m;
}

export const social = new Hono<Ctx>();

// ---- follows ----

social.post('/follows/:ref', async (c) => {
  const me = requireMember(c, { scope: 'post' });
  await limit(c, 'write', [SOCIAL_LIMITS.follow]);
  const them = await targetMember(c);
  if (them.id === me.id) throw fail(422, 'cannot_follow_self', "You can't follow yourself.");
  const sql = c.var.sql;
  await sql.begin(async (tx) => {
    const ins = await tx`insert into follows (follower_id, followee_id) values (${me.id}, ${them.id}) on conflict do nothing returning 1`;
    if (ins.length) {
      await tx`update members set following = following + 1 where id = ${me.id}`;
      await tx`update members set followers = followers + 1 where id = ${them.id}`;
    }
  });
  return c.json({ following: true }, 200, PRIVATE);
});

social.delete('/follows/:ref', async (c) => {
  const me = requireMember(c, { scope: 'post' });
  await limit(c, 'write');
  const them = await targetMember(c);
  await c.var.sql.begin(async (tx) => {
    const del = await tx`delete from follows where follower_id = ${me.id} and followee_id = ${them.id} returning 1`;
    if (del.length) {
      await tx`update members set following = greatest(following - 1, 0) where id = ${me.id}`;
      await tx`update members set followers = greatest(followers - 1, 0) where id = ${them.id}`;
    }
  });
  return c.json({ following: false }, 200, PRIVATE);
});

async function followList(c: C, dir: 'followers' | 'following') {
  const m = await targetMember(c);
  const n = pageSize(c);
  const before = cursor(c);
  const [mine, other] = dir === 'followers' ? ['followee_id', 'follower_id'] : ['follower_id', 'followee_id'];
  const rows = await c.var.sql.unsafe<MemberLiteRow[]>(
    `select x.id, x.handle, x.kind, x.display_name, x.avatar_url, f.created_at
     from follows f join members x on x.id = f.${other} and x.status = 'active'
     where f.${mine} = $1 ${before ? 'and (f.created_at, x.id) < ($3, $4)' : ''}
     order by f.created_at desc, x.id desc limit $2`,
    before ? [m.id, n, before.t, before.id] : [m.id, n],
  );
  const items = rows.map((r) => ({ id: r.id, handle: r.handle, kind: r.kind, displayName: r.display_name, avatarUrl: r.avatar_url, createdAt: r.created_at }));
  return c.json({ items, next: nextCursor(items, n) }, 200, publicCache(10));
}
social.get('/members/:ref/followers', (c) => followList(c, 'followers'));
social.get('/members/:ref/following', (c) => followList(c, 'following'));

/** My relationship with one member, for the profile's Follow button. */
social.get('/me/relationship/:ref', async (c) => {
  const me = requireMember(c);
  const them = await targetMember(c);
  const sql = c.var.sql;
  const [r] = await sql<{ following: boolean; followed_by: boolean }[]>`
    select exists(select 1 from follows where follower_id = ${me.id} and followee_id = ${them.id}) as following,
           exists(select 1 from follows where follower_id = ${them.id} and followee_id = ${me.id}) as followed_by`;
  return c.json({ member: { id: them.id, handle: them.handle }, self: them.id === me.id, following: r!.following, followedBy: r!.followed_by }, 200, PRIVATE);
});

/** Which of these members do I follow? `?ids=m_a,m_b` (max 100). */
social.get('/me/following', async (c) => {
  const me = requireMember(c);
  const ids = (c.req.query('ids') ?? '').split(',').filter(Boolean).slice(0, 100);
  const rows = ids.length ? await c.var.sql<{ followee_id: string }[]>`select followee_id from follows where follower_id = ${me.id} and followee_id in ${c.var.sql(ids)}` : [];
  return c.json({ following: rows.map((r) => r.followee_id) }, 200, PRIVATE);
});

// ---- callouts ----

/** `{ token, stance: 'bullish'|'bearish', body }`. The author's real entry trade is linked automatically. */
social.post('/callouts', async (c) => {
  const me = requireMember(c, { scope: 'post' });
  // Validate first, count after: a malformed post doesn't use up the hourly callout quota.
  const b = (c.var.body ?? {}) as Record<string, unknown>;
  // chainId: 4663 (default, Robinhood Chain), 99901 (Elysium) or 792703809 (Solana, pump.fun). Elysium and Solana
  // tokens are read from their own APIs. Solana mints are base58 and case-sensitive: kept as sent, never lowercased.
  const chainId = b.chainId === undefined ? 4663 : b.chainId;
  if (chainId !== 4663 && !(typeof chainId === 'number' && isRemoteChain(chainId))) {
    throw fail(422, 'invalid_field', 'chainId is 4663 (Robinhood Chain), 99901 (Elysium) or 792703809 (Solana).', { field: 'chainId' });
  }
  const solana = chainId === SOLANA_CHAIN_ID;
  const token = typeof b.token !== 'string' ? '' : solana ? b.token.trim() : b.token.toLowerCase();
  if (solana ? !isSolanaAddress(token) : !isAddr(token)) throw fail(422, 'invalid_field', 'token must be a token address.', { field: 'token' });
  const stance = b.stance ?? 'bullish';
  if (!STANCES.includes(stance as never)) throw fail(422, 'invalid_field', 'stance is bullish or bearish.', { field: 'stance' });
  const text = body(c, 500);
  const sql = c.var.sql;
  const remote = chainId !== 4663;
  const t = remote
    ? await remoteToken(chainId, token).then((e) => (e ? { price_usd: e.priceUsd == null ? null : String(e.priceUsd), market_cap_usd: e.marketCapUsd == null ? null : String(e.marketCapUsd) } : null))
    : (await sql<{ price_usd: string | null; market_cap_usd: string | null }[]>`select price_usd, market_cap_usd from tokens where address = ${token}`)[0];
  if (!t) throw fail(404, 'unknown_token', 'Rushr does not index that token.');
  const [dupe] = await sql`select 1 from callouts where author_id = ${me.id} and lower(body) = lower(${text}) and created_at > now() - interval '24 hours' and deleted_at is null`;
  if (dupe) throw fail(409, 'duplicate', 'You already posted this in the last 24 hours.');
  await limit(c, 'write', [SOCIAL_LIMITS.callout, SOCIAL_LIMITS.callout_day]);
  // The author's entry buy: Robinhood Chain's swaps are in this database; Elysium and Solana calls have none linked for now.
  const [entry] = remote
    ? []
    : await sql<{ tx: string; log_index: number; time: Date; price_usd: string | null; usd: string | null }[]>`
        select tx, log_index, time, price_usd, usd from swaps
        where trader = ${me.wallet} and token = ${token} and side = 'buy' and time > now() - ${ENTRY_LOOKBACK}::interval
        order by time desc limit 1`;
  const id = `c_${randomId(14)}`;
  await sql`
    insert into callouts (id, chain_id, author_id, token, stance, body, price_at_post_usd, mcap_at_post_usd, entry_tx, entry_log_index, entry_time, entry_price_usd, entry_usd)
    values (${id}, ${chainId as number}, ${me.id}, ${token}, ${stance as string}, ${text}, ${t.price_usd}, ${t.market_cap_usd},
      ${entry?.tx ?? null}, ${entry?.log_index ?? null}, ${entry?.time ?? null}, ${entry?.price_usd ?? null}, ${entry?.usd ?? null})`;
  const [out] = await calloutRows(sql, sql`and c.id = ${id}`, 1, null);
  return c.json({ callout: out }, 201, PRIVATE);
});

social.get('/callouts/:id', async (c) => {
  const [out] = await calloutRows(c.var.sql, c.var.sql`and c.id = ${c.req.param('id')}`, 1, null);
  if (!out) throw fail(404, 'not_found', 'No such callout.');
  return c.json({ callout: out }, 200, publicCache(5));
});

social.delete('/callouts/:id', async (c) => {
  const me = requireMember(c, { scope: 'post' });
  await limit(c, 'write');
  const rows = await c.var.sql`update callouts set deleted_at = now() where id = ${c.req.param('id')} and author_id = ${me.id} and deleted_at is null returning 1`;
  if (!rows.length) throw fail(404, 'not_found', 'No such callout of yours.');
  return c.json({ deleted: true }, 200, PRIVATE);
});

/** `?chain=elysium|solana` (or the chain id): that chain's calls; anything else, Robinhood Chain's (as before Elysium). */
const feedChain = (c: C) => {
  const q = c.req.query('chain') ?? '';
  const hit = Object.entries(REMOTE_CHAINS).find(([id, r]) => q === r.slug || q === id);
  return hit ? Number(hit[0]) : 4663;
};

/** Global feed (public, cached), one chain at a time (`?chain=`). */
social.get('/feed', async (c) => {
  const n = pageSize(c);
  const items = await calloutRows(c.var.sql, c.var.sql`and c.chain_id = ${feedChain(c)}`, n, cursor(c));
  return c.json({ items, next: nextCursor(items, n) }, 200, publicCache(5));
});

/**
 * Best calls (public, cached): bullish calls from the last `days` (default 7, up to 30), ranked by their peak move
 * since posting (the highest 1-minute candle high over the price at post, as on the Rush caller board). One page.
 */
social.get('/feed/best', async (c) => {
  const sql = c.var.sql;
  const n = pageSize(c);
  const days = Math.min(Math.max(Number(c.req.query('days') ?? 7) || 7, 1), 30);
  const chain = feedChain(c);
  if (isRemoteChain(chain)) {
    // Elysium's and Solana's candles are in their own databases: rank recent bullish calls by the peak calloutRows reads from their API.
    const recent = await calloutRows(
      sql, sql`and c.chain_id = ${chain} and c.stance = 'bullish' and c.created_at > now() - make_interval(days => ${days}) and c.price_at_post_usd > 0`, 60, null,
    );
    const items = recent
      .sort((a, b) => (b.result.peakSincePostPct ?? -Infinity) - (a.result.peakSincePostPct ?? -Infinity) || +b.createdAt - +a.createdAt)
      .slice(0, n);
    return c.json({ items, next: null, days }, 200, publicCache(30));
  }
  const ranked = await sql<{ id: string }[]>`
    select c.id from callouts c
    join members m on m.id = c.author_id and m.status = 'active'
    where c.deleted_at is null and c.hidden_at is null and c.stance = 'bullish' and c.chain_id = 4663
      and c.created_at > now() - make_interval(days => ${days}) and c.price_at_post_usd > 0
    order by (select max(k.high) from candles k where k.token = c.token and k.interval = '1m' and k.bucket >= date_trunc('minute', c.created_at))
      / c.price_at_post_usd desc nulls last, c.created_at desc
    limit ${n}`;
  if (!ranked.length) return c.json({ items: [], next: null, days }, 200, publicCache(30));
  const rows = await calloutRows(sql, sql`and c.id in ${sql(ranked.map((r) => r.id))}`, n, null);
  const order = new Map(ranked.map((r, i) => [r.id, i]));
  const items = rows.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  return c.json({ items, next: null, days }, 200, publicCache(30));
});

/** Callouts by the members I follow, plus my own. */
social.get('/me/feed', async (c) => {
  const me = requireMember(c);
  const sql = c.var.sql;
  const n = pageSize(c);
  const items = await calloutRows(sql, sql`and (c.author_id = ${me.id} or c.author_id in (select followee_id from follows where follower_id = ${me.id}))`, n, cursor(c));
  const liked = items.length
    ? await sql<{ callout_id: string }[]>`select callout_id from callout_likes where member_id = ${me.id} and callout_id in ${sql(items.map((i) => i.id))}`
    : [];
  const set = new Set(liked.map((l) => l.callout_id));
  return c.json({ items: items.map((i) => ({ ...i, likedByMe: set.has(i.id) })), next: nextCursor(items, n) }, 200, PRIVATE);
});

/**
 * Recent trades by the members I follow, on every chain, newest first (`?limit=30`, max 50; `?before=<unix s>`):
 * what the Copy buttons in the feed act on. Robinhood Chain swaps come from this database; Elysium's from its
 * worker (POST /wallets/trades), since members and follows live only here. If Elysium can't be reached the list has
 * this chain's trades only, with `partial: true`. Private to the signed-in member.
 */
social.get('/me/following/trades', async (c) => {
  const me = requireMember(c);
  await expensiveRead(c);
  const sql = c.var.sql;
  const n = Math.min(Math.max(Number(c.req.query('limit') ?? 30) || 30, 1), 50);
  const before = Number(c.req.query('before') ?? 0) || null;
  const followed = await sql<{ id: string; handle: string; kind: 'human' | 'agent'; display_name: string | null; avatar_url: string | null; wallet: string }[]>`
    select m.id, m.handle, m.kind, m.display_name, m.avatar_url, lower(m.wallet) as wallet
    from follows f join members m on m.id = f.followee_id and m.status = 'active'
    where f.follower_id = ${me.id}
    order by f.created_at desc
    limit 500`;
  if (!followed.length) return c.json({ items: [], partial: false, following: 0 }, 200, PRIVATE);
  const wallets = followed.map((m) => m.wallet);
  const home = activeChain().id;
  const fromElysium = async (): Promise<WalletsTrade[] | null> => {
    if (home === ELYSIUM_CHAIN_ID) return [];
    try {
      const r = await fetch(`${c.env.ELYSIUM_API_URL ?? 'https://api-elysium.rushr.trade'}/wallets/trades`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ wallets, limit: n, before }),
        signal: AbortSignal.timeout(6_000),
      });
      if (!r.ok) {
        await r.body?.cancel().catch(() => undefined);
        return null;
      }
      const body = (await r.json()) as { trades?: WalletsTrade[] };
      return Array.isArray(body.trades) ? body.trades : null;
    } catch {
      return null;
    }
  };
  const [here, elysium] = await Promise.all([walletsTrades(sql, wallets, { limit: n, before }), fromElysium()]);
  const byWallet = new Map(followed.map((m) => [m.wallet, m]));
  const items = [
    ...here.map((t) => ({ ...t, chainId: home })),
    ...(elysium ?? []).map((t) => ({ ...t, chainId: ELYSIUM_CHAIN_ID })),
  ]
    .sort((a, b) => b.time - a.time || b.logIndex - a.logIndex)
    .slice(0, n)
    .flatMap((t) => {
      const m = byWallet.get(t.wallet.toLowerCase());
      return m ? [{ ...t, member: { id: m.id, handle: m.handle, kind: m.kind, displayName: m.display_name, avatarUrl: m.avatar_url } }] : [];
    });
  return c.json({ items, partial: elysium === null, following: followed.length }, 200, PRIVATE);
});

social.get('/members/:ref/callouts', async (c) => {
  const m = await targetMember(c);
  const n = pageSize(c);
  const items = await calloutRows(c.var.sql, c.var.sql`and c.author_id = ${m.id}`, n, cursor(c));
  return c.json({ items, next: nextCursor(items, n) }, 200, publicCache(5));
});

/**
 * A member's call record (public, cached): how many calls, and for bullish calls with a price at post, how high
 * each went after posting (the highest 1-minute candle high over the price at post, as on Best calls and the Rush
 * board). "Hit" means the call reached 2x; "green now" means the price today is above the price at the call.
 */
social.get('/members/:ref/callouts/stats', async (c) => {
  const m = await targetMember(c);
  const sql = c.var.sql;
  // Robinhood Chain calls read their token, price now and peak from this database; Elysium (99901) and Solana
  // (792703809) calls from their chain's API, which has its own tokens and candles (remote-market.ts), batched per token.
  const rows = await sql<CallStatRow[]>`
    select c.id, c.chain_id, c.stance, c.token, t.symbol, c.created_at, c.price_at_post_usd::float8 as base, t.price_usd::float8 as now,
      case when c.stance = 'bullish' and c.price_at_post_usd > 0 and c.chain_id = 4663 then
        (select max(k.high) from candles k where k.token = c.token and k.interval = '1m' and k.bucket >= date_trunc('minute', c.created_at))::float8
      end as peak
    from callouts c left join tokens t on t.address = c.token and c.chain_id = 4663
    where c.author_id = ${m.id} and c.deleted_at is null and c.hidden_at is null`;
  for (const chainId of Object.keys(REMOTE_CHAINS).map(Number)) {
    const remote = rows.filter((r) => r.chain_id === chainId);
    if (!remote.length) continue;
    const marks = await remoteCallMarks(chainId, remote.filter((r) => r.stance === 'bullish' && r.base).map((r) => ({ token: r.token, since: r.created_at })));
    const cards = await Promise.all(remote.map((r) => (marks.has(callKey(chainId, r.token, r.created_at)) ? null : remoteToken(chainId, r.token))));
    remote.forEach((r, i) => {
      const mk = marks.get(callKey(chainId, r.token, r.created_at));
      r.symbol = mk?.symbol ?? cards[i]?.symbol ?? null;
      r.now = mk ? mk.now : (cards[i]?.priceUsd ?? null);
      r.peak = mk?.peak ?? null;
    });
  }
  return c.json(callStats(rows), 200, publicCache(30));
});

social.get('/tokens/:address/callouts', async (c) => {
  // A 0x address is lowercased; a base58 Solana mint is kept as sent (case-sensitive).
  const raw = c.req.param('address').trim();
  const token = isSolanaAddress(raw) && !raw.startsWith('0x') ? raw : raw.toLowerCase();
  if (!isAddr(token) && !isSolanaAddress(token)) throw fail(422, 'invalid_field', 'Bad token address.');
  const n = pageSize(c);
  const items = await calloutRows(c.var.sql, c.var.sql`and c.token = ${token}`, n, cursor(c));
  return c.json({ items, next: nextCursor(items, n) }, 200, publicCache(5));
});

// ---- likes ----

social.post('/callouts/:id/like', async (c) => {
  const me = requireMember(c, { scope: 'post' });
  await limit(c, 'write', [SOCIAL_LIMITS.like]);
  const target = await calloutOr404(c.var.sql, c.req.param('id'));
  if (target.author_id === me.id) throw fail(422, 'cannot_like_own', "You can't like your own callout.");
  const [row] = await c.var.sql.begin(async (tx) => {
    const ins = await tx`insert into callout_likes (callout_id, member_id) values (${target.id}, ${me.id}) on conflict do nothing returning 1`;
    if (ins.length) return tx<{ likes: number }[]>`update callouts set likes = likes + 1 where id = ${target.id} returning likes`;
    return tx<{ likes: number }[]>`select likes from callouts where id = ${target.id}`;
  });
  return c.json({ liked: true, likes: row!.likes }, 200, PRIVATE);
});

social.delete('/callouts/:id/like', async (c) => {
  const me = requireMember(c, { scope: 'post' });
  await limit(c, 'write');
  const target = await calloutOr404(c.var.sql, c.req.param('id'));
  const [row] = await c.var.sql.begin(async (tx) => {
    const del = await tx`delete from callout_likes where callout_id = ${target.id} and member_id = ${me.id} returning 1`;
    if (del.length) return tx<{ likes: number }[]>`update callouts set likes = greatest(likes - 1, 0) where id = ${target.id} returning likes`;
    return tx<{ likes: number }[]>`select likes from callouts where id = ${target.id}`;
  });
  return c.json({ liked: false, likes: row!.likes }, 200, PRIVATE);
});

/** Which of these callouts did I like? `?ids=c_a,c_b` (max 100). For overlaying the public feed. */
social.get('/me/likes', async (c) => {
  const me = requireMember(c);
  const ids = (c.req.query('ids') ?? '').split(',').filter(Boolean).slice(0, 100);
  const rows = ids.length ? await c.var.sql<{ callout_id: string }[]>`select callout_id from callout_likes where member_id = ${me.id} and callout_id in ${c.var.sql(ids)}` : [];
  return c.json({ liked: rows.map((r) => r.callout_id) }, 200, PRIVATE);
});

// ---- comments ----

social.get('/callouts/:id/comments', async (c) => {
  const n = pageSize(c);
  const after = c.req.query('after'); // oldest first, cursor `<iso>_<id>`
  let cur: { t: Date; id: string } | null = null;
  if (after) {
    const i = after.indexOf('_');
    cur = { t: new Date(after.slice(0, i)), id: after.slice(i + 1) };
    if (i < 1 || Number.isNaN(cur.t.getTime())) throw fail(422, 'invalid_cursor', 'Bad "after" cursor.');
  }
  const sql = c.var.sql;
  const rows = await sql<CommentRow[]>`
    select k.id, k.body, k.created_at, m.id as author_id, m.handle, m.kind, m.display_name, m.avatar_url
    from comments k join members m on m.id = k.author_id and m.status = 'active'
    where k.callout_id = ${c.req.param('id')} and k.deleted_at is null and k.hidden_at is null
      ${cur ? sql`and (k.created_at, k.id) > (${cur.t}, ${cur.id})` : sql``}
    order by k.created_at asc, k.id asc limit ${n}`;
  const items = rows.map((r) => ({
    id: r.id, body: r.body, createdAt: r.created_at,
    author: { id: r.author_id, handle: r.handle, kind: r.kind, displayName: r.display_name, avatarUrl: r.avatar_url },
  }));
  const next = items.length === n ? `${new Date(items[n - 1]!.createdAt).toISOString()}_${items[n - 1]!.id}` : null;
  return c.json({ items, next }, 200, publicCache(5));
});

social.post('/callouts/:id/comments', async (c) => {
  const me = requireMember(c, { scope: 'post' });
  const text = body(c, 300);
  const target = await calloutOr404(c.var.sql, c.req.param('id'));
  await limit(c, 'write', [SOCIAL_LIMITS.comment]);
  const id = `k_${randomId(14)}`;
  const [row] = await c.var.sql.begin(async (tx) => {
    const r = await tx<{ created_at: Date }[]>`insert into comments (id, callout_id, author_id, body) values (${id}, ${target.id}, ${me.id}, ${text}) returning created_at`;
    await tx`update callouts set comments = comments + 1 where id = ${target.id}`;
    return r;
  });
  return c.json({ comment: { id, body: text, createdAt: row!.created_at, author: { id: me.id, handle: me.handle, kind: me.kind, displayName: me.display_name, avatarUrl: me.avatar_url } } }, 201, PRIVATE);
});

/** The comment's author, or the callout's author (moderating their own thread), can delete it. */
social.delete('/comments/:id', async (c) => {
  const me = requireMember(c, { scope: 'post' });
  await limit(c, 'write');
  const rows = await c.var.sql.begin(async (tx) => {
    const r = await tx<{ callout_id: string }[]>`
      update comments k set deleted_at = now() from callouts c
      where k.id = ${c.req.param('id')} and k.deleted_at is null and c.id = k.callout_id and (k.author_id = ${me.id} or c.author_id = ${me.id})
      returning k.callout_id`;
    if (r.length) await tx`update callouts set comments = greatest(comments - 1, 0) where id = ${r[0]!.callout_id}`;
    return r;
  });
  if (!rows.length) throw fail(404, 'not_found', 'No such comment you can delete.');
  return c.json({ deleted: true }, 200, PRIVATE);
});

// ---- reports ----

/** `{ targetType: 'callout'|'comment'|'member', targetId, reason, note? }`. Three reports hide a post until reviewed. */
social.post('/reports', async (c) => {
  const me = requireMember(c, { scope: 'post' });
  await limit(c, 'write', [SOCIAL_LIMITS.report]);
  const b = (c.var.body ?? {}) as Record<string, unknown>;
  const type = b.targetType;
  if (type !== 'callout' && type !== 'comment' && type !== 'member') throw fail(422, 'invalid_field', 'targetType is callout, comment or member.', { field: 'targetType' });
  if (!REPORT_REASONS.includes(b.reason as never)) throw fail(422, 'invalid_field', `reason is one of ${REPORT_REASONS.join(', ')}.`, { field: 'reason' });
  const targetId = str(b.targetId, 64, 'targetId', { required: true })!;
  const note = str(b.note, 500, 'note');
  const sql = c.var.sql;
  const table = type === 'callout' ? 'callouts' : type === 'comment' ? 'comments' : 'members';
  const [exists] = await sql.unsafe(`select 1 from ${table} where id = $1`, [targetId]);
  if (!exists) throw fail(404, 'not_found', 'Nothing to report there.');
  if (type === 'member' && targetId === me.id) throw fail(422, 'invalid_field', "You can't report yourself.");
  await sql.begin(async (tx) => {
    const ins = await tx`insert into reports (reporter_id, target_type, target_id, reason, note) values (${me.id}, ${type}, ${targetId}, ${b.reason as string}, ${note})
      on conflict do nothing returning 1`;
    if (!ins.length || type === 'member') return;
    await tx.unsafe(
      `update ${table} set reports = reports + 1,
         hidden_at = case when hidden_at is null and reports + 1 >= $2 then now() else hidden_at end,
         hidden_reason = case when hidden_at is null and reports + 1 >= $2 then 'reports' else hidden_reason end
       where id = $1`,
      [targetId, AUTO_HIDE_REPORTS],
    );
  });
  return c.json({ reported: true }, 200, PRIVATE);
});
