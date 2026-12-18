'use client';

import { useEffect, useMemo, useState } from 'react';
import { erc20Abi, formatUnits, type Address } from 'viem';
import { publicClient, stableOf, useBalances } from './balances';
import { CHAIN, walletChainOf, type WebChain } from './chain';
import { useEthQuote, useWalletPnl, type Position } from './profile';

/**
 * A wallet's holdings on one chain for the wallet views: the native token and stablecoin (ETH and USDG on
 * Robinhood Chain, HYPE and USDC on Elysium) plus every token it holds, valued in $.
 *
 * Stopgap until this reads the API's holdings endpoint (/wallets/:w/holdings): the token list
 * comes from the wallet's positions (that chain's /wallets/:w/pnl), amounts and decimals are read on that same
 * chain's RPC in one multicall, and prices are the positions' `price_usd`. The native price and 24h change come
 * from DexScreener (ETH) or the chain's indexer. Per-token 24h change is null until the API provides it.
 */

export interface Holding {
  /** null for the native token. */
  address: Address | null;
  symbol: string;
  name: string;
  imageUrl: string | null;
  amount: number;
  /** Raw balance and decimals, for exact displays. */
  raw: bigint;
  decimals: number;
  priceUsd: number | null;
  valueUsd: number | null;
  change24hPct: number | null;
  /** The native token and the stablecoin: pinned to the top and never hidden as dust. */
  cash: boolean;
}

export interface Holdings {
  state: 'loading' | 'ready';
  items: Holding[];
  totalUsd: number | null;
  /**
   * $ change over 24h. Null unless the holdings with a known 24h change make up at least 90% of
   * the value (otherwise ETH's move alone would pass for the whole wallet's).
   */
  change24hUsd: number | null;
  change24hPct: number | null;
  refresh: () => void;
}

type Onchain = Record<string, { raw: bigint; decimals: number }>;

/** Balances and decimals for many tokens in one multicall; refreshed every 30s and on `tick`. */
function useTokenBalances(wallet: Address | null, chain: WebChain, tokens: Address[], tick: number) {
  const [data, setData] = useState<Onchain | null>(null);
  const key = tokens.join(',');
  useEffect(() => setData(null), [wallet, chain.slug]);
  useEffect(() => {
    if (!wallet || !tokens.length) return setData(tokens.length ? null : {});
    let live = true;
    const run = async () => {
      try {
        const contracts = tokens.flatMap((t) => [
          { address: t, abi: erc20Abi, functionName: 'balanceOf' as const, args: [wallet] as const },
          { address: t, abi: erc20Abi, functionName: 'decimals' as const },
        ]);
        const res = await publicClient(chain).multicall({ contracts, allowFailure: true });
        const out: Onchain = {};
        tokens.forEach((t, i) => {
          const bal = res[i * 2];
          const dec = res[i * 2 + 1];
          if (bal?.status === 'success') out[t.toLowerCase()] = { raw: bal.result as bigint, decimals: dec?.status === 'success' ? Number(dec.result) : 18 };
        });
        if (live) setData(out);
      } catch {
        // keep the last read
      }
    };
    void run();
    const id = setInterval(run, 30_000);
    return () => {
      live = false;
      clearInterval(id);
    };
    // `key` stands for `tokens`.
  }, [wallet, chain.slug, key, tick]);
  return data;
}

/** Names for the cash rows. */
const CASH: Record<WebChain['slug'], { native: string; stable: string; stableName: string }> = {
  robinhood: { native: 'Ether', stable: 'USDG', stableName: 'Global Dollar' },
  elysium: { native: 'Hype', stable: 'USDC', stableName: 'USD Coin' },
  // Not used yet: members have no Solana wallet until the full Solana release.
  solana: { native: 'Solana', stable: 'USDC', stableName: 'USD Coin' },
};

/** A wallet's holdings on `chain` (default: this page load's chain). Token list and balances both come from that chain. */
export function useWalletHoldings(wallet: Address | null, page: WebChain = CHAIN): Holdings {
  const chain = walletChainOf(page);
  const [tick, setTick] = useState(0);
  const { balances, refresh: refreshCash } = useBalances(wallet, chain);
  const eth = useEthQuote(chain);
  const pnl = useWalletPnl(wallet, chain, tick);
  const stable = stableOf(chain).toLowerCase();
  // Fresh every 15s, and right after this wallet's own trades (the `rushr:trade` event from
  // components/trade/use-quick-trade.ts): on confirmation and a few times after, as the RPC and the indexer catch up.
  useEffect(() => {
    if (!wallet) return;
    const w = wallet.toLowerCase();
    const timers: ReturnType<typeof setTimeout>[] = [];
    const bump = () => {
      setTick((x) => x + 1);
      refreshCash();
    };
    const id = setInterval(bump, 15_000);
    const on = (e: Event) => {
      const d = (e as CustomEvent<{ phase?: string; wallet?: string }>).detail;
      if (d?.wallet?.toLowerCase() !== w || (d.phase !== 'confirmed' && d.phase !== 'failed')) return;
      // Now, then again as the RPC and the indexer catch up.
      bump();
      for (const ms of [1_500, 4_000, 10_000]) timers.push(setTimeout(bump, ms));
    };
    window.addEventListener('rushr:trade', on);
    return () => {
      clearInterval(id);
      timers.forEach(clearTimeout);
      window.removeEventListener('rushr:trade', on);
    };
    // refreshCash is a new function each render; the wallet decides the subscription.
  }, [wallet]);
  const positions: Position[] = pnl.state === 'ready' ? pnl.data.positions : [];
  // Tokens the indexer thinks are held; the chain decides the amount.
  const tokens = useMemo(
    () => positions.filter((p) => p.held_tokens && p.held_tokens !== '0' && p.token.toLowerCase() !== stable).map((p) => p.token as Address),
    [positions, stable],
  );
  const onchain = useTokenBalances(wallet, chain, tokens, tick);

  return useMemo(() => {
    const items: Holding[] = [];
    if (balances) {
      const ethAmt = Number(formatUnits(balances.eth, 18));
      items.push({
        address: null,
        symbol: chain.nativeSymbol,
        name: CASH[chain.slug].native,
        imageUrl: null,
        amount: ethAmt,
        raw: balances.eth,
        decimals: 18,
        priceUsd: eth?.usd ?? null,
        valueUsd: eth ? ethAmt * eth.usd : null,
        change24hPct: eth?.change24h ?? null,
        cash: true,
      });
      const usdgAmt = Number(formatUnits(balances.usdg, 6));
      items.push({
        address: stable as Address,
        symbol: CASH[chain.slug].stable,
        name: CASH[chain.slug].stableName,
        imageUrl: null,
        amount: usdgAmt,
        raw: balances.usdg,
        decimals: 6,
        priceUsd: 1,
        valueUsd: usdgAmt,
        change24hPct: 0,
        cash: true,
      });
    }
    for (const p of positions) {
      const c = onchain?.[p.token.toLowerCase()];
      if (!c || c.raw <= 0n) continue;
      const amount = Number(formatUnits(c.raw, c.decimals));
      items.push({
        address: p.token as Address,
        symbol: p.symbol,
        name: p.name,
        imageUrl: p.image_url,
        amount,
        raw: c.raw,
        decimals: c.decimals,
        priceUsd: p.price_usd,
        valueUsd: p.price_usd != null ? amount * p.price_usd : null,
        change24hPct: null,
        cash: false,
      });
    }
    items.sort((a, b) => Number(b.cash) - Number(a.cash) || (b.valueUsd ?? -1) - (a.valueUsd ?? -1));

    const ready = !!balances && pnl.state !== 'loading' && (tokens.length === 0 || onchain != null);
    const totalUsd = balances ? items.reduce((t, h) => t + (h.valueUsd ?? 0), 0) : null;
    let change: number | null = null;
    let covered = 0;
    for (const h of items) {
      if (h.valueUsd == null || h.change24hPct == null || h.change24hPct <= -100) continue;
      covered += h.valueUsd;
      change = (change ?? 0) + (h.valueUsd * h.change24hPct) / (100 + h.change24hPct);
    }
    if (!totalUsd || covered / totalUsd < 0.9) change = null;
    const before = totalUsd != null && change != null ? totalUsd - change : null;
    return {
      state: ready ? 'ready' : 'loading',
      items,
      totalUsd,
      change24hUsd: change,
      change24hPct: before && before > 0 && change != null ? (change / before) * 100 : null,
      refresh: () => {
        refreshCash();
        setTick((t) => t + 1);
      },
    };
  }, [balances, eth, positions, onchain, pnl.state, tokens.length, refreshCash, chain, stable]);
}
