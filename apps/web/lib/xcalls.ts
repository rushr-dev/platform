'use client';

import { useEffect, useState } from 'react';
import { API_URL } from './api';
import { CHAIN, normAddress } from './chain';

/**
 * X calls: public X posts that contain a token's contract address (apps/indexer/src/xcalls.ts). Opening a token
 * page asks the API, which also searches X in the background now and then, so new posts appear on a later poll.
 */
export interface XCall {
  id: string;
  url: string;
  createdAt: string;
  author: { id: string; username: string; name: string | null; avatarUrl: string | null; followers: number | null; verified: boolean };
  text: string;
  metrics: { likes: number; reposts: number; replies: number };
  atPost: { priceUsd: number | null; marketCapUsd: number | null };
  result: { priceUsd: number | null; sincePostPct: number | null; peakSincePostPct: number | null };
}

/** A token's X calls, newest first; polled every minute. Null while loading, [] when none or X is off. */
export function useTokenXCalls(token: string): XCall[] | null {
  const [items, setItems] = useState<XCall[] | null>(null);
  useEffect(() => {
    setItems(null);
    const ctl = new AbortController();
    const run = () =>
      fetch(`${API_URL}/tokens/${normAddress(CHAIN, token)}/x-calls`, { signal: ctl.signal })
        .then((r) => (r.ok ? (r.json() as Promise<{ items: XCall[] }>) : { items: [] }))
        .then((b) => setItems(b.items ?? []))
        .catch(() => (ctl.signal.aborted ? undefined : setItems((x) => x ?? [])));
    void run();
    const id = setInterval(run, 60_000);
    return () => {
      ctl.abort();
      clearInterval(id);
    };
  }, [token]);
  return items;
}
