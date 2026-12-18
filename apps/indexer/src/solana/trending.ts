import type { Sql } from 'postgres';
import { TRENDING_KEY, type TrendingState } from '../trending';

/**
 * Trending on Solana: the tokens with the most USD volume in the last hour, kept in memory by the poller from the
 * batches it writes, and saved under the same indexer_state key the EVM `refreshTrending` uses. The API's
 * /tokens/trending then reads it the same way on both.
 *
 * The EVM version runs one SQL aggregate a minute over the last hour of swaps. At pump.fun's rate that's hundreds
 * of thousands of rows a minute, so Solana counts as it writes instead. After a poller restart the window refills
 * over the following hour. Calls aren't counted here (they live in the home database).
 */
const TOP = 40;
const WINDOW_MIN = 60;

export class TrendWindow {
  /** minute (unix minutes) -> token -> volume and trades in that minute */
  private buckets = new Map<number, Map<string, { usd: number; trades: number }>>();

  add(touched: Map<string, { trades: number; usd: number }>, nowMs = Date.now()): void {
    const minute = Math.floor(nowMs / 60_000);
    let b = this.buckets.get(minute);
    if (!b) this.buckets.set(minute, (b = new Map()));
    for (const [token, v] of touched) {
      if (!v.trades) continue;
      const cur = b.get(token) ?? { usd: 0, trades: 0 };
      cur.usd += v.usd;
      cur.trades += v.trades;
      b.set(token, cur);
    }
    for (const m of this.buckets.keys()) if (m <= minute - WINDOW_MIN) this.buckets.delete(m);
  }

  top(nowMs = Date.now(), n = TOP): TrendingState {
    const since = Math.floor(nowMs / 60_000) - WINDOW_MIN;
    const sum = new Map<string, { usd: number; trades: number }>();
    for (const [m, b] of this.buckets) {
      if (m <= since) continue;
      for (const [token, v] of b) {
        const cur = sum.get(token) ?? { usd: 0, trades: 0 };
        cur.usd += v.usd;
        cur.trades += v.trades;
        sum.set(token, cur);
      }
    }
    const items = [...sum]
      .filter(([, v]) => v.usd > 0)
      .sort((a, b) => b[1].usd - a[1].usd)
      .slice(0, n)
      .map(([token, v]) => ({ token, volume1h: Math.round(v.usd), trades1h: v.trades, calls1h: 0 }));
    return { at: new Date(nowMs).toISOString(), items };
  }

  async save(sql: Sql, nowMs = Date.now()): Promise<number> {
    const state = this.top(nowMs);
    await sql`
      insert into indexer_state (key, value, updated_at) values (${TRENDING_KEY}, ${sql.json(state as never)}, now())
      on conflict (key) do update set value = excluded.value, updated_at = now()`;
    return state.items.length;
  }
}
