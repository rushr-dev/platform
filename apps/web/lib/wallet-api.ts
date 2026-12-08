/**
 * Wallet reads per chain. Each chain's indexer keeps its own swaps, positions and PnL (Robinhood Chain on
 * api.rushr.trade, Elysium on api-elysium.rushr.trade), so a wallet's numbers come from the chain they happened on,
 * and a profile's headline adds them up. Plain functions (no React), shared by the profile hooks (lib/profile.ts)
 * and the server-rendered share cards (lib/card/data.ts).
 */
import type { ChainSlug, WebChain } from './chain';

/** `${chain API}/wallets/<wallet>${path}`; the wallet is lowercased (the API's keys are). */
export const walletUrl = (chain: Pick<WebChain, 'apiUrl'>, wallet: string, path = '') => `${chain.apiUrl}/wallets/${wallet.toLowerCase()}${path}`;

/** The subset of /wallets/:w/pnl's summary that the combined view reads. */
export interface PnlTotals {
  realized_usd: number | null;
  unrealized_usd: number | null;
  realized_24h_usd: number | null;
  realized_7d_usd: number | null;
  realized_30d_usd: number | null;
  volume_usd: number | null;
  trades: number | null;
  tokens_traded: number | null;
  win_rate: number | null;
  best_trade_usd: number | null;
  last_trade_at: string | null;
}

/** One chain's answer: its summary (null before that chain's 5-minute PnL job has run) and positions' totals. */
export interface ChainPnlInput {
  chain: ChainSlug;
  /** null when this chain's API didn't answer. */
  body: { summary: PnlTotals | null; positions: { realized_usd: number; unrealized_usd: number }[] } | null;
}

export interface ChainPnl {
  chain: ChainSlug;
  realizedUsd: number;
  unrealizedUsd: number;
  totalUsd: number;
  trades: number | null;
}

export interface CombinedPnl {
  /** All-time realized + unrealized, summed over the chains that answered. */
  totalUsd: number;
  realizedUsd: number;
  unrealizedUsd: number;
  /** The chains that answered, in the order given. */
  chains: ChainPnl[];
  /** Chains that didn't answer (left out of the totals). */
  missing: ChainSlug[];
  /** A summary in /wallets/:w/pnl's shape over every answering chain (sums; win rate weighted by trades; best trade the max). */
  summary: PnlTotals;
}

const add = (a: number | null, b: number | null) => (a == null ? b : b == null ? a : a + b);

/**
 * Add up a wallet's PnL over chains. A chain that didn't answer is left out (and listed in `missing`); null when
 * none answered. A chain that answered without a summary (its PnL job hasn't run yet) counts its positions instead.
 */
export function combinePnl(inputs: ChainPnlInput[]): CombinedPnl | null {
  const chains: ChainPnl[] = [];
  const missing: ChainSlug[] = [];
  const summary: PnlTotals = {
    realized_usd: null, unrealized_usd: null, realized_24h_usd: null, realized_7d_usd: null, realized_30d_usd: null,
    volume_usd: null, trades: null, tokens_traded: null, win_rate: null, best_trade_usd: null, last_trade_at: null,
  };
  let winWeighted = 0;
  let winTrades = 0;
  for (const { chain, body } of inputs) {
    if (!body) {
      missing.push(chain);
      continue;
    }
    const s = body.summary;
    const realized = s ? (s.realized_usd ?? 0) : body.positions.reduce((t, p) => t + (Number(p.realized_usd) || 0), 0);
    const unrealized = s ? (s.unrealized_usd ?? 0) : body.positions.reduce((t, p) => t + (Number(p.unrealized_usd) || 0), 0);
    chains.push({ chain, realizedUsd: realized, unrealizedUsd: unrealized, totalUsd: realized + unrealized, trades: s?.trades ?? null });
    summary.realized_usd = add(summary.realized_usd, realized);
    summary.unrealized_usd = add(summary.unrealized_usd, unrealized);
    if (!s) continue;
    summary.realized_24h_usd = add(summary.realized_24h_usd, s.realized_24h_usd);
    summary.realized_7d_usd = add(summary.realized_7d_usd, s.realized_7d_usd);
    summary.realized_30d_usd = add(summary.realized_30d_usd, s.realized_30d_usd);
    summary.volume_usd = add(summary.volume_usd, s.volume_usd);
    summary.trades = add(summary.trades, s.trades);
    summary.tokens_traded = add(summary.tokens_traded, s.tokens_traded);
    if (s.best_trade_usd != null && (summary.best_trade_usd == null || s.best_trade_usd > summary.best_trade_usd)) summary.best_trade_usd = s.best_trade_usd;
    if (s.last_trade_at && (!summary.last_trade_at || s.last_trade_at > summary.last_trade_at)) summary.last_trade_at = s.last_trade_at;
    if (s.win_rate != null && s.trades) {
      winWeighted += s.win_rate * s.trades;
      winTrades += s.trades;
    }
  }
  if (!chains.length) return null;
  summary.win_rate = winTrades ? winWeighted / winTrades : null;
  const realizedUsd = summary.realized_usd ?? 0;
  const unrealizedUsd = summary.unrealized_usd ?? 0;
  return { totalUsd: realizedUsd + unrealizedUsd, realizedUsd, unrealizedUsd, chains, missing, summary };
}

/** Cumulative realized PnL in a range (GET /wallets/:w/pnl/history). */
export interface HistoryLike {
  realizedUsd: number;
  points: { t: number; pnl: number }[];
}

/**
 * Several chains' cumulative realized-PnL series as one: at every sell on any chain, the sum of each chain's
 * running total so far. Null when no chain answered.
 */
export function mergeHistories(histories: (HistoryLike | null)[]): HistoryLike | null {
  const got = histories.filter((h): h is HistoryLike => h != null);
  if (!got.length) return null;
  if (got.length === 1) return got[0]!;
  const events = got.flatMap((h, i) => h.points.map((p) => ({ i, t: p.t, pnl: p.pnl }))).sort((a, b) => a.t - b.t);
  const running = got.map(() => 0);
  const points: { t: number; pnl: number }[] = [];
  for (const e of events) {
    running[e.i] = e.pnl;
    const sum = running.reduce((a, b) => a + b, 0);
    if (points.at(-1)?.t === e.t) points[points.length - 1]!.pnl = sum;
    else points.push({ t: e.t, pnl: sum });
  }
  return { realizedUsd: got.reduce((t, h) => t + h.realizedUsd, 0), points };
}
