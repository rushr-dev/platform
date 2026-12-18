// Market data of Rushr's other chains for the home worker's social features. Calls can be on Elysium tokens
// (callouts.chain_id = 99901) or Solana tokens (792703809, pump.fun, view only), but those chains' tokens, prices and
// candles live in their own databases behind their own APIs, so this worker reads them over HTTP: the token's card
// at post time, and its price and peak since for call results. Cached a few seconds per isolate; any failure reads as
// "unknown" (null), never as a wrong number.
//
// Addresses are keyed the way each chain keys them: lowercased on Elysium (EVM), untouched on Solana (base58 is
// case-sensitive; lowercasing a mint names a different account).

export const ELYSIUM_CHAIN_ID = 99901;
export const SOLANA_CHAIN_ID = 792703809;

/** Chains whose market data this worker reads over HTTP, with their API and address format. */
export const REMOTE_CHAINS: Record<number, { slug: string; api: string; kind: 'evm' | 'solana' }> = {
  [ELYSIUM_CHAIN_ID]: { slug: 'elysium', api: 'https://api-elysium.rushr.trade', kind: 'evm' },
  [SOLANA_CHAIN_ID]: { slug: 'solana', api: 'https://api-solana.rushr.trade', kind: 'solana' },
};
export const isRemoteChain = (chainId: number) => chainId in REMOTE_CHAINS;

/** A token address keyed for `chainId`: lowercased on EVM chains, as-is on Solana. */
export const remoteAddr = (chainId: number, a: string) => (REMOTE_CHAINS[chainId]?.kind === 'solana' ? a.trim() : a.trim().toLowerCase());

const TTL_MS = 15_000;

export interface RemoteToken {
  symbol: string | null;
  name: string | null;
  imageUrl: string | null;
  priceUsd: number | null;
  marketCapUsd: number | null;
}

const tokenCache = new Map<string, { at: number; v: Promise<RemoteToken | null> }>();
const peakCache = new Map<string, { at: number; v: Promise<number | null> }>();

async function getJson<T>(chainId: number, path: string): Promise<T | null> {
  const chain = REMOTE_CHAINS[chainId];
  if (!chain) return null;
  const r = await fetch(`${chain.api}${path}`, { signal: AbortSignal.timeout(4_000) }).catch(() => null);
  if (!r) return null;
  if (!r.ok) {
    await r.body?.cancel().catch(() => undefined);
    return null;
  }
  return (await r.json().catch(() => null)) as T | null;
}

/** A token's card on `chainId` (symbol, image, price and market cap now), or null when that chain doesn't index it. */
export function remoteToken(chainId: number, address: string): Promise<RemoteToken | null> {
  const addr = remoteAddr(chainId, address);
  const key = `${chainId}:${addr}`;
  const hit = tokenCache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.v;
  const v = getJson<Record<string, unknown>>(chainId, `/tokens/${addr}`).then((t) => {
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
export function remotePeakSince(chainId: number, address: string, since: Date): Promise<number | null> {
  const addr = remoteAddr(chainId, address);
  const key = `${chainId}:${addr}:${Math.floor(since.getTime() / 60_000)}`;
  const hit = peakCache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS * 4) return hit.v;
  const hours = Math.min(Math.max(Math.ceil((Date.now() - since.getTime()) / 3_600_000) + 1, 1), 24 * 7);
  const from = Math.floor(since.getTime() / 60_000) * 60;
  const v = getJson<{ candles?: { time?: number; t?: number; high?: number | string; h?: number | string }[] }>(
    chainId,
    `/tokens/${addr}/candles?interval=1m&hours=${hours}`,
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
export interface RemoteCallRef {
  token: string;
  since: Date;
}

/** A scored call's market data: price now and the highest high since the call (null when unknown). */
export interface RemoteCallMarks {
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

function candles(chainId: number, token: string, interval: '1m' | '1h', hours: number): Promise<Candle[] | null> {
  const key = `${chainId}:${token}:${interval}:${hours}`;
  const hit = seriesCache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS * 4) return hit.v;
  const v = getJson<{ candles?: { time?: number; t?: number; high?: number | string; h?: number | string }[] }>(
    chainId,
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
 * Price now and peak since posting for many calls on one remote chain at once (a member's call record), with one token read and
 * at most two candle reads per distinct token however many calls point at it: 1-minute candles covering the calls
 * from the last week (the same peak the home chain uses), hourly candles for older ones (counted from the first
 * whole hour after the call, so a pre-call high never counts). Cached like the rest of this module; a token the API
 * can't answer for reads as null, never as a wrong number. Keys are `${token}:${since ms}`, see `callKey`.
 */
export async function remoteCallMarks(chainId: number, calls: RemoteCallRef[], nowMs = Date.now()): Promise<Map<string, RemoteCallMarks>> {
  const byToken = new Map<string, RemoteCallRef[]>();
  for (const c of calls) {
    const t = remoteAddr(chainId, c.token);
    byToken.set(t, [...(byToken.get(t) ?? []), c]);
  }
  const out = new Map<string, RemoteCallMarks>();
  await pool([...byToken], CONCURRENCY, async ([token, refs]) => {
    const recent = refs.filter((r) => nowMs - r.since.getTime() < (MINUTE_WINDOW_H - 1) * 3_600_000);
    const old = refs.filter((r) => !recent.includes(r));
    const hoursFor = (rs: RemoteCallRef[], cap: number) =>
      Math.min(Math.max(Math.ceil((nowMs - Math.min(...rs.map((r) => r.since.getTime()))) / 3_600_000) + 1, 1), cap);
    const [card, minute, hourly] = await Promise.all([
      remoteToken(chainId, token),
      recent.length ? candles(chainId, token, '1m', hoursFor(recent, MINUTE_WINDOW_H)) : null,
      old.length ? candles(chainId, token, '1h', hoursFor(old, HOUR_WINDOW_H)) : null,
    ]);
    for (const r of refs) {
      const ms = r.since.getTime();
      const peak = recent.includes(r) ? maxHighSince(minute, Math.floor(ms / 60_000) * 60) : maxHighSince(hourly, Math.ceil(ms / 3_600_000) * 3_600);
      out.set(callKey(chainId, token, r.since), { symbol: card?.symbol ?? null, now: card?.priceUsd ?? null, peak });
    }
  });
  return out;
}

export const callKey = (chainId: number, token: string, since: Date) => `${chainId}:${remoteAddr(chainId, token)}:${since.getTime()}`;
