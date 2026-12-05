'use client';

import { createContext, useContext } from 'react';
import { HOME_CHAIN, chainOf, type ChainSlug, type WebChain } from './chain';

const Ctx = createContext<WebChain>(HOME_CHAIN);

/** The request's chain (read from the cookie by the server layout), so server HTML and the browser render alike. */
export function ChainProvider({ slug, children }: { slug: ChainSlug; children: React.ReactNode }) {
  return <Ctx.Provider value={chainOf(slug)}>{children}</Ctx.Provider>;
}

/** The chain this page shows. Use it in render; code outside render can read CHAIN from lib/chain.ts. */
export const useChain = () => useContext(Ctx);

/** The page's native gas token symbol for trade amounts ('ETH', 'HYPE'). */
export const useNativeSymbol = () => useContext(Ctx).nativeSymbol;
