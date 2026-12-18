// What the share cards read: the member by handle (home API), then their position or PnL from each live chain's API.
// A member's PnL card adds up every chain (lib/wallet-api.ts); a chain whose API fails is left out.
import { HOME_API_URL } from '@/lib/api';
import { EVM_LIVE_CHAINS } from '@/lib/chain';
import { combinePnl, mergeHistories, walletUrl, type HistoryLike, type PnlTotals } from '@/lib/wallet-api';
import type { CardMember } from './render';

const get = async <T,>(path: string, base = HOME_API_URL): Promise<T | null> => {
  try {
    const res = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(6_000) });
    return res.ok ? ((await res.json()) as T) : null;
  } catch {
    return null;
  }
};

export async function cardMember(handle: string): Promise<(CardMember & { wallet: string }) | null> {
  const body = await get<{ member?: { handle: string; kind: 'human' | 'agent'; avatarUrl: string | null; wallet: string } }>(`/v1/members/${encodeURIComponent(handle)}`);
  const m = body?.member;
  return m ? { handle: m.handle, kind: m.kind, avatarUrl: m.avatarUrl, wallet: m.wallet.toLowerCase() } : null;
}

export interface CardPosition {
  symbol: string;
  image_url: string | null;
  bought_usd: number;
  sold_usd: number;
  held_tokens: string;
  realized_usd: number;
  unrealized_usd: number;
  total_pnl_usd: number;
  pnl_pct: number | null;
  first_trade_at: string | null;
  last_trade_at: string | null;
}

/** The position on whichever live chain has it (Robinhood Chain first). */
export async function cardPosition(wallet: string, token: string): Promise<CardPosition | null> {
  const all = await Promise.all(EVM_LIVE_CHAINS.map((c) => get<{ position?: CardPosition | null }>('', walletUrl(c, wallet, `/positions/${token}`))));
  return all.map((b) => b?.position ?? null).find((p) => p != null) ?? null;
}

/** The PnL summary over every live chain. */
export async function cardPnl(wallet: string): Promise<PnlTotals | null> {
  const inputs = await Promise.all(
    EVM_LIVE_CHAINS.map(async (c) => {
      const b = await get<{ summary?: PnlTotals | null; positions?: { realized_usd: number; unrealized_usd: number }[] }>('', walletUrl(c, wallet, '/pnl'));
      return { chain: c.slug, body: b && Array.isArray(b.positions) ? { summary: b.summary ?? null, positions: b.positions } : null };
    }),
  );
  return combinePnl(inputs)?.summary ?? null;
}

/** Cumulative realized PnL in a range, every live chain's sells on one line. */
export async function cardHistory(wallet: string, range: string): Promise<HistoryLike | null> {
  const all = await Promise.all(EVM_LIVE_CHAINS.map((c) => get<HistoryLike>('', walletUrl(c, wallet, `/pnl/history?range=${range}`))));
  return mergeHistories(all.map((h) => (h && Array.isArray(h.points) ? h : null)));
}
