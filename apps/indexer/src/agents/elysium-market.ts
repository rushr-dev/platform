// Elysium market data for the home worker's social features. Calls can be on Elysium tokens (callouts.chain_id =
// 99901), but Elysium's tokens, prices and candles live in its own database behind api-elysium.rushr.trade, so this
// worker reads them over HTTP: the token's card at post time, and its price and peak since for call results.
// Cached a few seconds per isolate; any failure reads as "unknown" (null), never as a wrong number.

export const ELYSIUM_CHAIN_ID = 99901;
const ELYSIUM_API = 'https://api-elysium.rushr.trade';
const TTL_MS = 15_000;

export interface ElysiumToken {
  symbol: string | null;
  name: string | null;
  imageUrl: string | null;
  priceUsd: number | null;
  marketCapUsd: number | null;
}

const tokenCache = new Map<string, { at: number; v: Promise<ElysiumToken | null> }>();
const peakCache = new Map<string, { at: number; v: Promise<number | null> }>();

async function getJson<T>(path: string): Promise<T | null> {
  const r = await fetch(`${ELYSIUM_API}${path}`, { signal: AbortSignal.timeout(4_000) }).catch(() => null);
  if (!r) return null;
  if (!r.ok) {
    await r.body?.cancel().catch(() => undefined);
    return null;
  }
  return (await r.json().catch(() => null)) as T | null;
}

/** An Elysium token's card (symbol, image, price and market cap now), or null when Elysium doesn't index it. */
export function elysiumToken(address: string): Promise<ElysiumToken | null> {
  const key = address.toLowerCase();
  const hit = tokenCache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.v;
  const v = getJson<Record<string, unknown>>(`/tokens/${key}`).then((t) => {
    if (!t || typeof t.address !== 'string') return null;
    const num = (x: unknown) => (x == null || x === '' ? null : Number.isFinite(Number(x)) ? Number(x) : null);
    return {
      symbol: typeof t.symbol === 'string' ? t.symbol : null,
      name: typeof t.name === 'string' ? t.name : null,
      imageUrl: typeof t.image_url === 'string' ? t.image_url : null,
      priceUsd: num(t.price_usd),
      marketCapUsd: num(t.market_cap_usd),
    };
  });
  tokenCache.set(key, { at: Date.now(), v });
  if (tokenCache.size > 2_000) tokenCache.delete(tokenCache.keys().next().value!);
  return v;
}

/**
 * The highest 1-minute candle high since `since` (the same peak the home chain's call results use), within the last
 * week (the API's minute-candle window); null when unknown.
 */
export function elysiumPeakSince(address: string, since: Date): Promise<number | null> {
  const key = `${address.toLowerCase()}:${Math.floor(since.getTime() / 60_000)}`;
  const hit = peakCache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS * 4) return hit.v;
  const hours = Math.min(Math.max(Math.ceil((Date.now() - since.getTime()) / 3_600_000) + 1, 1), 24 * 7);
  const from = Math.floor(since.getTime() / 60_000) * 60;
  const v = getJson<{ candles?: { time?: number; t?: number; high?: number | string; h?: number | string }[] }>(
    `/tokens/${address.toLowerCase()}/candles?interval=1m&hours=${hours}`,
  ).then((b) => {
    let peak: number | null = null;
    for (const k of b?.candles ?? []) {
      const t = Number(k.time ?? k.t);
      const h = Number(k.high ?? k.h);
      if (Number.isFinite(t) && t >= from && Number.isFinite(h) && (peak == null || h > peak)) peak = h;
    }
    return peak;
  });
  peakCache.set(key, { at: Date.now(), v });
  if (peakCache.size > 2_000) peakCache.delete(peakCache.keys().next().value!);
  return v;
}

/** One call to score: the token and when it was posted. */
export interface ElysiumCallRef {
  token: string;
  since: Date;
}

/** A scored call's market data: price now and the highest high since the call (null when unknown). */
export interface ElysiumCallMarks {
  symbol: string | null;
  now: number | null;
  peak: number | null;
}

type Candle = { time: number; high: number };
const seriesCache = new Map<string, { at: number; v: Promise<Candle[] | null> }>();
/** The API keeps a week of 1-minute candles; older calls read hourly candles (kept since launch, up to two years). */
const MINUTE_WINDOW_H = 24 * 7;
const HOUR_WINDOW_H = 24 * 730;
const CONCURRENCY = 6;

function candles(token: string, interval: '1m' | '1h', hours: number): Promise<Candle[] | null> {
  const key = `${token}:${interval}:${hours}`;
  const hit = seriesCache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS * 4) return hit.v;
  const v = getJson<{ candles?: { time?: number; t?: number; high?: number | string; h?: number | string }[] }>(
    `/tokens/${token}/candles?interval=${interval}&hours=${hours}`,
  ).then((b) =>
    b?.candles
      ? b.candles.map((k) => ({ time: Number(k.time ?? k.t), high: Number(k.high ?? k.h) })).filter((k) => Number.isFinite(k.time) && Number.isFinite(k.high))
      : null,
  );
  seriesCache.set(key, { at: Date.now(), v });
  if (seriesCache.size > 2_000) seriesCache.delete(seriesCache.keys().next().value!);
  return v;
}

/** Highest high among candles starting at or after `fromSec`; null when there are none. */
export function maxHighSince(series: Candle[] | null, fromSec: number): number | null {
  let peak: number | null = null;
  for (const k of series ?? []) if (k.time >= fromSec && (peak == null || k.high > peak)) peak = k.high;
  return peak;
}

/** Run `fn` over `items`, at most `n` at a time. */
async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]!);
  }));
}

/**
 * Price now and peak since posting for many Elysium calls at once (a member's call record), with one token read and
 * at most two candle reads per distinct token however many calls point at it: 1-minute candles covering the calls
 * from the last week (the same peak the home chain uses), hourly candles for older ones (counted from the first
 * whole hour after the call, so a pre-call high never counts). Cached like the rest of this module; a token the API
 * can't answer for reads as null, never as a wrong number. Keys are `${token}:${since ms}`, see `callKey`.
 */
export async function elysiumCallMarks(calls: ElysiumCallRef[], nowMs = Date.now()): Promise<Map<string, ElysiumCallMarks>> {
  const byToken = new Map<string, ElysiumCallRef[]>();
  for (const c of calls) {
    const t = c.token.toLowerCase();
    byToken.set(t, [...(byToken.get(t) ?? []), c]);
  }
  const out = new Map<string, ElysiumCallMarks>();
  await pool([...byToken], CONCURRENCY, async ([token, refs]) => {
    const recent = refs.filter((r) => nowMs - r.since.getTime() < (MINUTE_WINDOW_H - 1) * 3_600_000);
    const old = refs.filter((r) => !recent.includes(r));
    const hoursFor = (rs: ElysiumCallRef[], cap: number) =>
      Math.min(Math.max(Math.ceil((nowMs - Math.min(...rs.map((r) => r.since.getTime()))) / 3_600_000) + 1, 1), cap);
    const [card, minute, hourly] = await Promise.all([
      elysiumToken(token),
      recent.length ? candles(token, '1m', hoursFor(recent, MINUTE_WINDOW_H)) : null,
      old.length ? candles(token, '1h', hoursFor(old, HOUR_WINDOW_H)) : null,
    ]);
    for (const r of refs) {
      const ms = r.since.getTime();
      const peak = recent.includes(r) ? maxHighSince(minute, Math.floor(ms / 60_000) * 60) : maxHighSince(hourly, Math.ceil(ms / 3_600_000) * 3_600);
      out.set(callKey(token, r.since), { symbol: card?.symbol ?? null, now: card?.priceUsd ?? null, peak });
    }
  });
  return out;
}

export const callKey = (token: string, since: Date) => `${token.toLowerCase()}:${since.getTime()}`;
