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
