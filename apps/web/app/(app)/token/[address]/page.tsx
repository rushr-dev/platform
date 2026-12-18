import type { Metadata } from 'next';
import { appShare } from '@/lib/share';
import { notFound } from 'next/navigation';
import { cache } from 'react';
import { TokenPending } from '@/components/terminal/token-pending';
import { TokenView } from '@/components/terminal/token-view';
import { getCandles, getTokenDetail, getTrades, isPending } from '@/lib/api';
import { fromApi, TRADE_LIMIT } from '@/lib/trades';
import { chainFromCookies } from '@/lib/chain-server';
import { isChainAddress, normAddress } from '@/lib/chain';

export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ address: string }>; searchParams: Promise<{ pnl?: string }> };

/** One detail read per request, shared by the metadata and the page. */
const detailOf = cache(async (address: string) => getTokenDetail(address, (await chainFromCookies()).apiUrl));

export async function generateMetadata({ params, searchParams }: Props): Promise<Metadata> {
  const chain = await chainFromCookies();
  const address = normAddress(chain, decodeURIComponent((await params).address));
  if (!isChainAddress(chain, address)) return { title: 'Token' };
  const t = await detailOf(address);
  if (!t || isPending(t)) return { title: 'Token' };
  // `?pnl=<handle>` on a shared link previews as that member's PnL card for this token.
  const who = (await searchParams).pnl?.toLowerCase();
  const card = who && /^[a-z0-9_]{3,20}$/.test(who) ? { url: `/card/position/${who}/${address}`, alt: `@${who}'s $${t.symbol} PnL on Rushr` } : undefined;
  return appShare(`$${t.symbol}`, `/token/${address}`, `$${t.symbol} (${t.name}) on ${(await chainFromCookies()).name}: live chart, safety check and calls on Rushr.`, {}, card);
}

export default async function TokenPage({ params }: Props) {
  // EVM addresses are lowercased; Solana mints are base58 and case-sensitive, kept as typed (lib/chain.ts).
  const chain = await chainFromCookies();
  const address = normAddress(chain, decodeURIComponent((await params).address));
  if (!isChainAddress(chain, address)) notFound();
  // Start every read at once. Only the header data is awaited; trades and candles stream to the
  // browser as promises and fill in after the page is on screen.
  const api = chain.apiUrl;
  const detailP = detailOf(address);
  const candlesP = getCandles(address, '1m', 24, api);
  const rawTradesP = getTrades(address, TRADE_LIMIT, 0, api);
  const detail = await detailP;
  // Not in the index yet (202: the API is fetching it from chain; 404: maybe not a token): a shell
  // that follows the feed until the token arrives, or says it isn't tracked.
  if (!detail || isPending(detail)) return <TokenPending address={address} serverNow={Date.now()} fetching={detail?.state ?? null} />;
  const tradesP = rawTradesP.then((list) => list.map((t) => fromApi(t, detail.decimals)));
  return <TokenView detail={detail} tradesP={tradesP} candlesP={candlesP} serverNow={Date.now()} />;
}
