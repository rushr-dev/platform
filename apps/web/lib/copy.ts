// Copy trading v1: "Copy" opens the token page with a buy of your default size prefilled, on the right chain. You
// still confirm it in the trade box (same safety checks and limits as any trade): nothing is sent automatically.
import { CHAINS, normAddress, type WebChain } from './chain';

/** The chain a chain id belongs to (Robinhood Chain when unknown). */
export const chainById = (chainId: number | null | undefined): WebChain =>
  Object.values(CHAINS).find((c) => c.id === chainId) ?? CHAINS.robinhood;

/** `?chain=<slug>` for a token link on another chain than Robinhood Chain's, else ''. */
export const chainQuery = (chainId: number | null | undefined) => {
  const c = chainById(chainId);
  return c.slug === 'robinhood' ? '' : `?chain=${c.slug}`;
};

/** `/token/<addr>?buy=<usd>&from=<handle>[&chain=elysium]`. */
export function copyHref(p: { chainId?: number | null; token: string; usd: number; from?: string | null }): string {
  const q = new URLSearchParams({ buy: String(p.usd) });
  if (p.from) q.set('from', p.from);
  const chain = chainById(p.chainId);
  if (chain.slug !== 'robinhood') q.set('chain', chain.slug);
  return `/token/${normAddress(chain, p.token)}?${q.toString()}`;
}

export interface CopyIntent {
  usd: string;
  from: string | null;
}

/** The copy intent in a token page URL (`?buy=<usd>&from=<handle>`), or null. Amounts outside 0-100,000 are ignored. */
export function readCopyIntent(search: string): CopyIntent | null {
  const q = new URLSearchParams(search);
  const usd = Number(q.get('buy'));
  if (!(usd > 0 && usd <= 100_000)) return null;
  const from = q.get('from');
  return { usd: String(usd), from: from && /^[a-z0-9_]{3,20}$/i.test(from) ? from.toLowerCase() : null };
}

/** The same URL without the copy params (so a refresh doesn't reopen the trade). */
export function withoutCopyParams(href: string): string {
  const u = new URL(href);
  u.searchParams.delete('buy');
  u.searchParams.delete('from');
  return u.pathname + (u.search ? u.search : '') + u.hash;
}

/**
 * The copy intent for this token page, read once from the URL (which is then cleaned) and kept for a few seconds, so a
 * page that mounts twice on a full load (hydration, data loading) still sees it. Null when there is none.
 */
let pending: { token: string; intent: CopyIntent; at: number } | null = null;
export function takeCopyIntent(token: string): CopyIntent | null {
  if (typeof window === 'undefined') return null;
  const t = token.toLowerCase();
  const fromUrl = readCopyIntent(window.location.search);
  if (fromUrl && window.location.pathname.toLowerCase().endsWith(t)) {
    pending = { token: t, intent: fromUrl, at: Date.now() };
    window.history.replaceState(window.history.state, '', withoutCopyParams(window.location.href));
  }
  return pending && pending.token === t && Date.now() - pending.at < 15_000 ? pending.intent : null;
}

/** Forget the pending intent (the trade card was closed). */
export const clearCopyIntent = () => {
  pending = null;
};
