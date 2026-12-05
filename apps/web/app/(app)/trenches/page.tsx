import type { Metadata } from 'next';
import { appShare } from '@/lib/share';
import { Trenches } from '@/components/terminal/trenches';
import { getColumn, getLatestCalls, getTrending } from '@/lib/api';
import { chainFromCookies } from '@/lib/chain-server';

export const metadata: Metadata = appShare('Trenches', '/trenches', 'Live trenches: new pairs, almost bonded and migrated tokens, each with a safety check.');
export const dynamic = 'force-dynamic';

/** Rows per column in the server HTML: one screen's worth. The browser loads the rest. */
const FIRST_SCREEN = 10;

export default async function TrenchesPage() {
  // Server-render the top of each column so the page is useful before any script runs, but keep
  // the HTML small: every token card is serialized twice (HTML and the RSC payload).
  // The visitor's chain (lib/chain.ts): its API serves the columns. Calls are Robinhood-only for now.
  const chain = await chainFromCookies();
  const api = chain.apiUrl;
  const [fresh, almost, migrated, calls, trending] = await Promise.all([
    getColumn('new', FIRST_SCREEN, 0, '', api),
    getColumn('almost', FIRST_SCREEN, 0, '', api),
    getColumn('migrated', FIRST_SCREEN, 0, '', api),
    chain.readOnly ? [] : getLatestCalls(12, chain.slug),
    getTrending(15, api),
  ]);
  const byAddress = new Map([...fresh, ...almost, ...migrated].map((t) => [t.address, t]));
  return <Trenches initial={[...byAddress.values()]} initialCalls={calls} initialTrending={trending} serverNow={Date.now()} />;
}
