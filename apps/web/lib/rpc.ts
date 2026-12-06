'use client';

import { http, type Transport } from 'viem';
import { CHAIN, type ChainSlug } from './chain';

/**
 * Browser RPC transport: our Alchemy proxy (app/api/rpc) only. No fallback to Robinhood Chain's public RPC: it
 * rate-limits under load and failed users' sends (withdrawals included). Same-origin in the browser, so it works on
 * rushr.trade, app.rushr.trade and local previews; outside a browser it uses the app's own proxy URL.
 */
/** Chains the proxy serves: the app's chains, plus Ethereum for the bridge (lib/bridge.ts). */
export type RpcChain = ChainSlug | 'ethereum';

export const rpcProxyUrl = (slug: RpcChain = CHAIN.slug) =>
  `${typeof window === 'undefined' ? 'https://app.rushr.trade' : window.location.origin}/api/rpc${slug === 'robinhood' ? '' : `?chain=${slug}`}`;

const transports = new Map<RpcChain, Transport>();
/** RPC transport for a chain (default: this page load's chain, lib/chain.ts). */
export function rpcTransport(slug: RpcChain = CHAIN.slug): Transport {
  let t = transports.get(slug);
  if (!t) transports.set(slug, (t = http(rpcProxyUrl(slug), { batch: { batchSize: 20 }, timeout: 15_000, retryCount: 2, retryDelay: 400 })));
  return t;
}
