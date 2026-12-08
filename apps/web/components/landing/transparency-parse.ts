/**
 * The public transparency feed: GET /transparency on the API (apps/indexer/src/transparency.ts), cached
 * ~60s at the edge. Parsed defensively: the page renders whatever is there and shows "—" for the rest,
 * and still renders (address, rates, split) when the feed doesn't answer at all.
 *
 * No imports, so tests can load it without the app's path aliases (transparency-data.ts fetches it).
 */
export interface Totals {
  eth: number | null;
  usdg: number | null;
  usd: number | null;
  trades: number | null;
  traders: number | null;
}

export interface Buyback {
  date: string;
  source: string;
  spent: { token: string; amount: number | null; usd: number | null };
  bought: number | null;
  burned: number | null;
  toRewards: number | null;
  txHashes: string[];
}

/** Cashback in one chain's two fee tokens (whole tokens), with USD at today's price where known. */
export interface CashbackPart {
  native: number | null;
  stable: number | null;
  usd: number | null;
}
export interface Cashback {
  accrued: CashbackPart;
  paid: CashbackPart;
  pending: CashbackPart;
  /** Wallets that earned any (the larger count over the fee tokens: the same wallet can earn both). */
  traders: number | null;
}

/** One chain's fee totals in its native and stable token (HYPE and USDC on Elysium). */
export interface ChainTotals {
  native: number | null;
  stable: number | null;
  usd: number | null;
  volumeUsd: number | null;
  trades: number | null;
  traders: number | null;
}

export interface ElysiumSection {
  /** Block explorer base URL, from the feed (the page falls back to lib/chain.ts). */
  explorer: string | null;
  treasury: { address: string | null; explorer: string | null; temporary: boolean };
  hypeUsd: number | null;
  allTime: ChainTotals;
  season: ChainTotals & { name: string | null };
  cashback: Cashback;
  balances: { hype: number | null; usdc: number | null; usd: number | null; at: string | null };
}

export interface Transparency {
  treasury: { address: string | null; eth: number | null; usdg: number | null; usd: number | null };
  ethUsd: number | null;
  rateBps: number | null;
  beta: boolean;
  allTime: Totals & { uniswap: Totals; curve: Totals };
  season: Totals & { name: string | null; uniswap: Totals; curve: Totals };
  /** Robinhood Chain cashback (ETH, USDG). */
  cashback: Cashback;
  /** Elysium's own section; null until the feed carries it. */
  elysium: ElysiumSection | null;
  buybacks: Buyback[];
  updatedAt: string | null;
}

/** The platform fee treasury, as published in docs/whitepaper.md. Used until the feed answers. */
export const TREASURY = '0x2Ae062C61A757b66D3039154a6e965aa48Cd75F3';
/** The platform fee, in basis points (1%, with 30% back as cashback), as in docs/whitepaper.md. Used until the feed answers. */
export const FEE_RATE_BPS = 100;

/** Fee token 0x0 is the chain's native token (ETH, HYPE); anything else is its stablecoin (USDG, USDC: 6 decimals). */
const NATIVE = '0x0000000000000000000000000000000000000000';

type Raw = Record<string, unknown>;
const obj = (v: unknown): Raw => (v && typeof v === 'object' ? (v as Raw) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

/** Amount of one fee token in a `byToken` list ([{ token: 'ETH', amount: '0.01', usd }]). */
function tokenAmount(list: unknown, token: string): number | null {
  const t = arr(list).map(obj).find((x) => str(x.token)?.toUpperCase() === token);
  return t ? num(t.amount) : null;
}

function totals(v: unknown): Totals {
  const o = obj(v);
  return {
    eth: tokenAmount(o.byToken, 'ETH'),
    usdg: tokenAmount(o.byToken, 'USDG'),
    usd: num(o.usd),
    trades: num(o.trades),
    traders: num(o.traders),
  };
}

function withRoutes(v: unknown) {
  const routes = obj(obj(v).byRoute);
  return { ...totals(v), uniswap: totals(routes.uniswap), curve: totals(routes.curve) };
}

function chainTotals(v: unknown, native: string, stable: string): ChainTotals {
  const o = obj(v);
  return {
    native: tokenAmount(o.byToken, native),
    stable: tokenAmount(o.byToken, stable),
    usd: num(o.usd),
    volumeUsd: num(o.volumeUsd),
    trades: num(o.trades),
    traders: num(o.traders),
  };
}

/** A raw integer string in a token's smallest unit → whole tokens (display precision is plenty here). */
const whole = (raw: unknown, decimals: number): number | null => {
  const n = num(raw);
  return n == null ? null : n / 10 ** decimals;
};

/**
 * A `cashback.byToken` list (raw units per fee token). USD: the feed's own per-entry `usd` when it has one (Elysium),
 * else native × `nativeUsd` + stable at face value; null when a price is missing.
 */
export function parseCashback(v: unknown, nativeUsd: number | null): Cashback {
  const rows = arr(obj(v).byToken).map(obj);
  const native = rows.find((r) => str(r.feeToken)?.toLowerCase() === NATIVE);
  const stable = rows.find((r) => r !== native && str(r.feeToken));
  const part = (k: 'accrued' | 'paid' | 'pending'): CashbackPart => {
    const n = native ? whole(native[k], 18) : 0;
    const s = stable ? whole(stable[k], 6) : 0;
    const given = [native, stable].map((r) => (r ? num(obj(r.usd)[k]) : 0));
    let usd: number | null;
    if (given.every((g) => g != null)) usd = given.reduce<number>((a, g) => a + g!, 0);
    else usd = n == null || s == null || (n > 0 && nativeUsd == null) ? null : n * (nativeUsd ?? 0) + s;
    return { native: n, stable: s, usd };
  };
  const counts = rows.map((r) => num(r.traders)).filter((x): x is number => x != null);
  return { accrued: part('accrued'), paid: part('paid'), pending: part('pending'), traders: counts.length ? Math.max(...counts) : rows.length ? null : 0 };
}

function parseElysium(v: unknown): ElysiumSection | null {
  if (!v || typeof v !== 'object') return null;
  const o = obj(v);
  const t = obj(o.treasury);
  const fees = obj(o.fees);
  const bal = obj(o.balances);
  const hypeUsd = num(o.hypeUsd);
  const hype = num(obj(bal.HYPE).amount);
  const usdc = num(obj(bal.USDC).amount);
  return {
    explorer: str(o.explorer),
    treasury: { address: str(t.address), explorer: str(t.explorer), temporary: t.temporary !== false },
    hypeUsd,
    allTime: chainTotals(fees.allTime, 'HYPE', 'USDC'),
    season: { ...chainTotals(fees.season, 'HYPE', 'USDC'), name: str(obj(fees.season).name) },
    cashback: parseCashback(o.cashback, hypeUsd),
    balances: { hype, usdc, usd: hype != null && usdc != null && hypeUsd != null ? hype * hypeUsd + usdc : null, at: str(bal.at) },
  };
}

/** All-time fees in USD over every chain the feed has; null while Robinhood Chain's is unknown. */
export function combinedFeesUsd(t: Transparency | null): { total: number | null; robinhood: number | null; elysium: number | null } {
  const robinhood = t?.allTime.usd ?? null;
  const elysium = t?.elysium?.allTime.usd ?? null;
  return { total: robinhood == null ? null : robinhood + (elysium ?? 0), robinhood, elysium };
}

export function parseTransparency(v: unknown): Transparency {
  const o = obj(v);
  const t = obj(o.treasury);
  const bal = obj(t.balances);
  const eth = num(obj(bal.ETH).amount);
  const usdg = num(obj(bal.USDG).amount);
  const ethUsd = num(t.ethUsd);
  const fees = obj(o.fees);
  const rate = obj(o.feeRate);
  return {
    treasury: {
      address: str(t.address),
      eth,
      usdg,
      usd: eth != null && usdg != null && ethUsd != null ? eth * ethUsd + usdg : null,
    },
    ethUsd,
    rateBps: num(rate.currentBps),
    beta: rate.beta === true,
    allTime: withRoutes(fees.allTime),
    season: { ...withRoutes(fees.season), name: str(obj(fees.season).name) },
    cashback: parseCashback(o.cashback, ethUsd),
    elysium: parseElysium(obj(o.chains).elysium),
    buybacks: arr(o.buybacks).map((b) => {
      const x = obj(b);
      const spent = obj(x.spent);
      return {
        date: str(x.date) ?? '',
        source: str(x.source) ?? '',
        spent: { token: str(spent.token) ?? '', amount: num(spent.amount), usd: num(spent.usd) },
        bought: num(obj(x.tokenAmount).amount),
        burned: num(obj(x.burned).amount),
        toRewards: num(obj(x.toRewards).amount),
        txHashes: arr(x.txHashes).flatMap((h) => (typeof h === 'string' && h ? [h] : [])),
      };
    }),
    updatedAt: str(o.updatedAt),
  };
}
