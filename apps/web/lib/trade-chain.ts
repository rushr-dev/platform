'use client';

import { createPublicClient, type PublicClient } from 'viem';
import { robinhoodChain, setRushrChainClient, setTradeChain } from '@rushr/trade';
import { WALLET_CHAIN } from './chain';
import { rpcTransport } from './rpc';

/**
 * Point @rushr/trade at this page load's chain (lib/chain.ts; switching chains reloads the page), once, before any
 * trade code builds a quote. Importing this module does it: lib/balances imports it, and every trade path imports
 * lib/balances. On chains other than Robinhood, $RUSHR holder discounts are read from Robinhood Chain, where $RUSHR
 * lives, through our proxy.
 */
if (typeof window !== 'undefined') {
  // Solana pages trade nothing yet: the trade code stays on the wallet's chain (Robinhood Chain).
  setTradeChain(WALLET_CHAIN.id);
  if (WALLET_CHAIN.slug !== 'robinhood')
    setRushrChainClient(createPublicClient({ chain: robinhoodChain, transport: rpcTransport('robinhood') }) as PublicClient);
}

export const TRADE_CHAIN_ID = WALLET_CHAIN.id;
