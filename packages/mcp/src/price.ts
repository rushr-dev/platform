import { formatEther, parseEther } from 'viem';
import { TRADE_ADDRESSES } from '@rushr/trade/addresses';
import type { Api } from './api.ts';
import type { ChainName } from './config.ts';
import { GuardError } from './guards.ts';

const WETH = TRADE_ADDRESSES.weth.toLowerCase();
const USDG = TRADE_ADDRESSES.usdg.toLowerCase();

/**
 * USD per ETH from two independent sources, or a refusal (as in Talos). Primary: Rushr's
 * `GET /transparency` (`treasury.ethUsd`). Cross-check: DexScreener's deepest WETH/USDG pair on
 * Robinhood Chain. They must agree within 10% and sit in $500-20,000. Cached for 5 minutes.
 */
export function createEthUsd(api: Api, f: typeof fetch = fetch) {
  let cache: { at: number; usd: number } | null = null;
  return async function ethUsd(): Promise<number> {
    if (cache && Date.now() - cache.at < 5 * 60_000) return cache.usd;
    const rushr = await api<{ treasury?: { ethUsd?: number } }>('GET', '/transparency', { auth: false })
      .then((j) => j.treasury?.ethUsd ?? null)
      .catch(() => null);
    const dex = await f(`https://api.dexscreener.com/latest/dex/tokens/${WETH}`)
      .then((r) => r.json() as Promise<{ pairs?: { chainId: string; baseToken: { address: string }; quoteToken: { address: string }; priceUsd?: string; liquidity?: { usd?: number } }[] }>)
      .then((j) => {
        const pairs = (j.pairs ?? []).filter((p) => p.chainId === 'robinhood' && p.baseToken.address.toLowerCase() === WETH && p.quoteToken.address.toLowerCase() === USDG && Number(p.priceUsd) > 0);
        pairs.sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0));
        return pairs[0] ? Number(pairs[0].priceUsd) : null;
      })
      .catch(() => null);
    return (cache = { at: Date.now(), usd: checkEthUsd(rushr, dex) }).usd;
  };
}

/** The sanity rules on their own, for tests. */
export function checkEthUsd(rushr: number | null, dex: number | null): number {
  if (rushr === null || dex === null) throw new GuardError('refused_price_unavailable', `can't price ETH: Rushr ${rushr ?? 'unavailable'}, DexScreener ${dex ?? 'unavailable'}; refusing to size a trade`);
  if (Math.abs(rushr - dex) / dex > 0.1) throw new GuardError('refused_price_disagreement', `ETH/USD sources disagree: Rushr $${rushr.toFixed(2)} vs DexScreener $${dex.toFixed(2)} (over 10%)`);
  if (!(rushr > 500 && rushr < 20_000)) throw new GuardError('refused_price_out_of_band', `ETH/USD ${rushr} is outside $500-20,000`);
  return rushr;
}

/**
 * USD per HYPE (Elysium's native token) from the Elysium Rushr API's `GET /chain` (`native.usd`, priced from the
 * busiest native-HYPE/USDC pools on Elysium). One source, so the band is the check: $1-10,000 or a refusal.
 * Cached for 5 minutes.
 */
export function createHypeUsd(elysiumApi: Api) {
  let cache: { at: number; usd: number } | null = null;
  return async function hypeUsd(): Promise<number> {
    if (cache && Date.now() - cache.at < 5 * 60_000) return cache.usd;
    const usd = await elysiumApi<{ native?: { usd?: number | null } }>('GET', '/chain', { auth: false })
      .then((j) => j.native?.usd ?? null)
      .catch(() => null);
    return (cache = { at: Date.now(), usd: checkHypeUsd(usd) }).usd;
  };
}

/** The HYPE/USD sanity rules on their own, for tests. */
export function checkHypeUsd(usd: number | null): number {
  if (usd === null || !Number.isFinite(usd)) throw new GuardError('refused_price_unavailable', "can't price HYPE: the Elysium API's /chain gave no native.usd; refusing to size a trade");
  if (!(usd > 1 && usd < 10_000)) throw new GuardError('refused_price_out_of_band', `HYPE/USD ${usd} is outside $1-10,000`);
  return usd;
}

/** USD per unit of a chain's native token: ETH on Robinhood Chain, HYPE on Elysium. */
export type NativeUsd = (chain: ChainName) => Promise<number>;

export function createNativeUsd(sources: Record<ChainName, () => Promise<number>>): NativeUsd {
  return (chain) => sources[chain]();
}

/** Converters between USD and a native amount in base units (18 decimals on both chains), at `nativeUsd`. */
export const usdToWei = (usd: number, ethUsd: number) => parseEther((usd / ethUsd).toFixed(18));
export const weiToUsd = (wei: bigint, ethUsd: number) => Number(formatEther(wei)) * ethUsd;
