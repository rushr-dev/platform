// A member's call record (GET /v1/members/:ref/callouts/stats), computed from their calls once each has its price
// at post (`base`), price now and peak since the call, whichever chain it's on.

export interface CallStatRow {
  id: string;
  chain_id: number;
  stance: 'bullish' | 'bearish';
  token: string;
  symbol: string | null;
  created_at: Date;
  /** Price at post. */
  base: number | null;
  now: number | null;
  /** Highest candle high since the call. */
  peak: number | null;
}

/**
 * Bullish calls with a price at post and a known peak are scored by how high they went (the better of the peak and
 * the price now, over the price at post). "Hit" means 2x; "green now" means the price today is above the call's.
 */
export function callStats(rows: CallStatRow[]) {
  const scored = rows
    .filter((r) => r.stance === 'bullish' && r.base && r.peak != null)
    .map((r) => ({ ...r, x: Math.max(r.peak! / r.base!, r.now != null ? r.now / r.base! : 0) }));
  const xs = scored.map((r) => r.x).sort((a, b) => a - b);
  const median = xs.length ? (xs.length % 2 ? xs[(xs.length - 1) / 2]! : (xs[xs.length / 2 - 1]! + xs[xs.length / 2]!) / 2) : null;
  const best = scored.reduce<(typeof scored)[number] | null>((b, r) => (!b || r.x > b.x ? r : b), null);
  const withNow = scored.filter((r) => r.now != null);
  return {
    calls: rows.length,
    bullish: rows.filter((r) => r.stance === 'bullish').length,
    bearish: rows.filter((r) => r.stance === 'bearish').length,
    scored: scored.length,
    hit2x: scored.filter((r) => r.x >= 2).length,
    hitRate: scored.length ? scored.filter((r) => r.x >= 2).length / scored.length : null,
    medianPeakPct: median != null ? (median - 1) * 100 : null,
    greenNowRate: withNow.length ? withNow.filter((r) => r.now! > r.base!).length / withNow.length : null,
    best: best ? { id: best.id, token: best.token, symbol: best.symbol, createdAt: best.created_at, peakPct: (best.x - 1) * 100 } : null,
  };
}
