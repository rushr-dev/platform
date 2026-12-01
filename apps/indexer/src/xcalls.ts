import type { Sql } from 'postgres';

/**
 * X calls: public X posts that contain a token's contract address, shown on the token page next to Rushr calls.
 *
 * Found with X's recent search (last 7 days), which X bills per post and per user returned. To keep that small:
 * - only posts that contain the contract address (or a link with it) count; a $SYMBOL matches too many tokens;
 * - each search passes the newest post id already stored (since_id), so it only returns, and bills, new posts;
 * - a token is searched at most every OPEN_EVERY when someone opens its page, and every SWEEP_EVERY for trending;
 * - every search is counted in x_spend, and none runs once today's spend reaches X_DAILY_CAP_USD (default $5).
 * Nothing runs without X_BEARER_TOKEN (an app-only bearer token from the X developer console, a wrangler secret).
 */

export const OPEN_EVERY_MIN = 10;
export const SWEEP_EVERY_MIN = 30;
export const SWEEP_TOKENS = 20;
export const DEFAULT_DAILY_CAP_USD = 5;
/** X pay-per-use prices (Nov 2026), in thousandths of a dollar: $0.005 per post read, $0.010 per user read. */
const MILLS_PER_POST = 5;
const MILLS_PER_USER = 10;

const SEARCH_URL = 'https://api.x.com/2/tweets/search/recent';

export interface XEnv {
  X_BEARER_TOKEN?: string;
  X_DAILY_CAP_USD?: string;
}

export const xOn = (env: XEnv) => Boolean(env.X_BEARER_TOKEN);
const capMills = (env: XEnv) => Math.round((Number(env.X_DAILY_CAP_USD) || DEFAULT_DAILY_CAP_USD) * 1000);

interface XUser {
  id: string;
  username: string;
  name?: string;
  profile_image_url?: string;
  verified?: boolean;
  public_metrics?: { followers_count?: number };
}
interface XPost {
  id: string;
  text: string;
  author_id: string;
  created_at: string;
  public_metrics?: { like_count?: number; retweet_count?: number; reply_count?: number };
}
interface SearchBody {
  data?: XPost[];
  includes?: { users?: XUser[] };
  meta?: { newest_id?: string; result_count?: number };
  errors?: unknown;
}

/**
 * Scam bait we never show: fake "allocation" / "claim" / airdrop pages, eligibility checks and "connect your wallet"
 * posts, which usually point to a wallet drainer. Matching is deliberately broad: a real call rarely needs these
 * words, and a wrongly hidden post can be unhidden by an admin (POST /admin/x/posts/:id/unhide).
 * Returns the matched rule, or null when the post looks fine.
 */
const SCAM_RULES: [string, RegExp][] = [
  ['allocation', /\ballocations?\b/i],
  ['claim', /\bclaim(?:s|ed|ing|able)?\b/i],
  ['airdrop', /\bair\s?drops?\b/i],
  ['eligibility', /\beligib(?:le|ility)\b/i],
  ['rewards page', /\brewards?\s+(?:page|portal|dashboard)\b/i],
  ['connect wallet', /\bconnect\s+(?:your\s+)?wallets?\b/i],
  ['giveaway', /\bgive\s?aways?\b/i],
  ['free mint', /\bfree\s+mint\b/i],
  ['wallet check', /\b(?:check|verify)\s+(?:your\s+)?wallets?\b/i],
];

export function scamReason(text: string): string | null {
  for (const [name, re] of SCAM_RULES) if (re.test(text)) return name;
  return null;
}

/** The search query for a token: its address as a word or inside a link (dexscreener, explorer...), no reposts. */
export function queryFor(token: string): string {
  return `(${token} OR url:${token}) -is:retweet`;
}

/** Spend so far today (UTC), in thousandths of a dollar. */
async function spentToday(sql: Sql): Promise<number> {
  const [r] = await sql<{ mills: number }[]>`select mills from x_spend where day = (now() at time zone 'utc')::date`;
  return r?.mills ?? 0;
}

export async function addSpend(sql: Sql, posts: number, users: number) {
  const mills = posts * MILLS_PER_POST + users * MILLS_PER_USER;
  await sql`
    insert into x_spend (day, posts, users, searches, mills) values ((now() at time zone 'utc')::date, ${posts}, ${users}, 1, ${mills})
    on conflict (day) do update set posts = x_spend.posts + excluded.posts, users = x_spend.users + excluded.users,
      searches = x_spend.searches + 1, mills = x_spend.mills + excluded.mills`;
}

/**
 * Claims a token for a search if it wasn't searched in the last `everyMin` minutes. Atomic, so viewers opening the
 * same page at once start one search, not many. Returns the since_id to search from (null = first search).
 */
async function claim(sql: Sql, token: string, everyMin: number): Promise<{ sinceId: string | null } | null> {
  const [r] = await sql<{ since_id: string | null }[]>`
    insert into x_search_state (token, searched_at) values (${token}, now())
    on conflict (token) do update set searched_at = now()
      where x_search_state.searched_at < now() - make_interval(mins => ${everyMin})
    returning since_id`;
  return r ? { sinceId: r.since_id } : null;
}

/**
 * Searches X for new posts about `token` and stores them. Returns how many posts were new, or null when it didn't
 * search (off, searched recently, or today's cap is reached).
 */
export async function searchToken(sql: Sql, env: XEnv, token: string, everyMin: number, fetcher: typeof fetch = fetch): Promise<number | null> {
  if (!env.X_BEARER_TOKEN) return null;
  if ((await spentToday(sql)) >= capMills(env)) return null;
  const claimed = await claim(sql, token, everyMin);
  if (!claimed) return null;

  const params = new URLSearchParams({
    query: queryFor(token),
    // First search: the latest 25 posts of the week. After that, everything newer than the last one (X's max 100).
    max_results: claimed.sinceId ? '100' : '25',
    'tweet.fields': 'created_at,public_metrics,author_id',
    expansions: 'author_id',
    'user.fields': 'username,name,profile_image_url,verified,public_metrics',
  });
  if (claimed.sinceId) params.set('since_id', claimed.sinceId);
  const res = await fetcher(`${SEARCH_URL}?${params}`, { headers: { authorization: `Bearer ${env.X_BEARER_TOKEN}` } });
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 200);
    // 429 = X rate limit; try this token again on its next turn. Anything else is logged for the admin.
    throw new Error(`x search ${res.status}: ${detail}`);
  }
  const body = (await res.json()) as SearchBody;
  const posts = body.data ?? [];
  const users = new Map((body.includes?.users ?? []).map((u) => [u.id, u]));
  await addSpend(sql, posts.length, users.size);

  let added = 0;
  for (const p of posts) {
    const u = users.get(p.author_id);
    if (!u) continue;
    const scam = scamReason(p.text);
    // Price at the post: the 1-minute close at or before it; market cap scaled from today's ratio.
    const rows = await sql`
      with px as (
        select k.close from candles k
        where k.token = ${token} and k.interval = '1m' and k.bucket <= date_trunc('minute', ${p.created_at}::timestamptz)
        order by k.bucket desc limit 1
      )
      insert into x_posts (id, token, author_id, author_username, author_name, author_avatar_url, author_followers, author_verified,
        text, created_at, likes, reposts, replies, price_at_post_usd, mcap_at_post_usd, hidden_at, hidden_reason)
      select ${p.id}, ${token}, ${u.id}, ${u.username}, ${u.name ?? null}, ${u.profile_image_url ?? null},
        ${u.public_metrics?.followers_count ?? null}, ${u.verified ?? false}, ${p.text}, ${p.created_at},
        ${p.public_metrics?.like_count ?? 0}, ${p.public_metrics?.retweet_count ?? 0}, ${p.public_metrics?.reply_count ?? 0},
        (select close from px),
        (select px.close * t.market_cap_usd / nullif(t.price_usd, 0) from px, tokens t where t.address = ${token}),
        ${scam ? new Date() : null}, ${scam ? `filter: ${scam}` : null}
      on conflict (id, token) do update set likes = excluded.likes, reposts = excluded.reposts, replies = excluded.replies,
        author_followers = excluded.author_followers, fetched_at = now()
      returning (xmax = 0) as inserted`;
    if (rows[0]?.inserted) added++;
  }
  const newest = body.meta?.newest_id ?? null;
  await sql`
    update x_search_state set last_found = ${posts.length}, since_id = coalesce(${newest}, since_id) where token = ${token}`;
  return added;
}

/** Cron: trending tokens, at most every SWEEP_EVERY_MIN each. Stops at the daily cap. */
export async function sweepTrending(sql: Sql, env: XEnv, tokens: string[]): Promise<{ searched: number; added: number }> {
  let searched = 0;
  let added = 0;
  for (const token of tokens.slice(0, SWEEP_TOKENS)) {
    const n = await searchToken(sql, env, token, SWEEP_EVERY_MIN).catch((err) => {
      console.error('x sweep', token, String(err).slice(0, 200));
      return null;
    });
    if (n == null) continue;
    searched++;
    added += n;
  }
  return { searched, added };
}

export interface XCallOut {
  id: string;
  url: string;
  createdAt: string;
  author: { id: string; username: string; name: string | null; avatarUrl: string | null; followers: number | null; verified: boolean };
  text: string;
  metrics: { likes: number; reposts: number; replies: number };
  atPost: { priceUsd: number | null; marketCapUsd: number | null };
  result: { priceUsd: number | null; sincePostPct: number | null; peakSincePostPct: number | null };
}

const pct = (now: number | null, base: number | null) => (now != null && base ? (now / base - 1) * 100 : null);

/** A token's X calls, newest first, with the move since each post (same measure as Rushr calls). */
export async function tokenXCalls(sql: Sql, token: string, limit = 50): Promise<XCallOut[]> {
  const rows = await sql<
    {
      id: string; created_at: Date; author_id: string; author_username: string; author_name: string | null; author_avatar_url: string | null;
      author_followers: number | null; author_verified: boolean; text: string; likes: number; reposts: number; replies: number;
      price_at_post: number | null; mcap_at_post: number | null; price_now: number | null; peak: number | null;
    }[]
  >`
    select x.id, x.created_at, x.author_id, x.author_username, x.author_name, x.author_avatar_url, x.author_followers, x.author_verified,
      x.text, x.likes, x.reposts, x.replies, x.price_at_post_usd::float8 as price_at_post, x.mcap_at_post_usd::float8 as mcap_at_post,
      t.price_usd::float8 as price_now,
      (select max(k.high) from candles k where k.token = x.token and k.interval = '1m' and k.bucket >= date_trunc('minute', x.created_at))::float8 as peak
    from x_posts x left join tokens t on t.address = x.token
    where x.token = ${token} and x.hidden_at is null
    order by x.created_at desc
    limit ${limit}`;
  return rows.map((r) => ({
    id: r.id,
    url: `https://x.com/${r.author_username}/status/${r.id}`,
    createdAt: r.created_at.toISOString(),
    author: { id: r.author_id, username: r.author_username, name: r.author_name, avatarUrl: r.author_avatar_url, followers: r.author_followers, verified: r.author_verified },
    text: r.text,
    metrics: { likes: r.likes, reposts: r.reposts, replies: r.replies },
    atPost: { priceUsd: r.price_at_post, marketCapUsd: r.mcap_at_post },
    result: { priceUsd: r.price_now, sincePostPct: pct(r.price_now, r.price_at_post), peakSincePostPct: pct(r.peak, r.price_at_post) },
  }));
}

/** Admin: hide (or unhide) a post on every token it was stored for. Returns how many rows changed. */
export async function setHidden(sql: Sql, id: string, hidden: boolean, reason = 'admin'): Promise<number> {
  const rows = hidden
    ? await sql`update x_posts set hidden_at = now(), hidden_reason = ${reason} where id = ${id} and hidden_at is null returning 1`
    : await sql`update x_posts set hidden_at = null, hidden_reason = null where id = ${id} and hidden_at is not null returning 1`;
  return rows.length;
}

/** Admin: run the scam filter over stored posts that are still shown (after the rules change). */
export async function refilter(sql: Sql): Promise<{ checked: number; hidden: { id: string; token: string; reason: string }[] }> {
  const rows = await sql<{ id: string; token: string; text: string }[]>`select id, token, text from x_posts where hidden_at is null`;
  const hidden: { id: string; token: string; reason: string }[] = [];
  for (const r of rows) {
    const reason = scamReason(r.text);
    if (!reason) continue;
    await sql`update x_posts set hidden_at = now(), hidden_reason = ${`filter: ${reason}`} where id = ${r.id} and token = ${r.token}`;
    hidden.push({ id: r.id, token: r.token, reason });
  }
  return { checked: rows.length, hidden };
}

/** Today's X usage, for /admin. */
export async function xUsage(sql: Sql, env: XEnv) {
  const [r] = await sql<{ posts: number; users: number; searches: number; mills: number }[]>`
    select posts, users, searches, mills from x_spend where day = (now() at time zone 'utc')::date`;
  return { on: xOn(env), capUsd: capMills(env) / 1000, today: { posts: r?.posts ?? 0, users: r?.users ?? 0, searches: r?.searches ?? 0, usd: (r?.mills ?? 0) / 1000 } };
}
