import type { TransactionSql } from 'postgres';
import { applyTrade } from '@rushr/core';

/**
 * The market-data write path shared by every chain's pipeline: swaps, 1m candles and per-wallet positions.
 * Moved out of the EVM Pipeline (pipeline.ts) unchanged so the Solana pipeline (solana/pipeline.ts) writes the
 * same rows with the same SQL. Addresses are written exactly as given: callers normalise them first
 * (lowercase on EVM, untouched base58 on Solana).
 */

/** A decoded trade, from any chain (EVM DecodedSwap and SolanaSwap both fit). */
export interface SwapRecord {
  tx: string;
  logIndex: number;
  block: bigint;
  time: number;
  pool: string;
  token: string;
  quote: string;
  trader: string;
  side: 'buy' | 'sell';
  tokenAmount: bigint;
  quoteAmount: bigint;
}

export type Priced = { s: SwapRecord; usd: string | null };
export type PricedSwap = { s: SwapRecord; priceUsd: string | null; usd: string | null };

/**
 * Apply priced trades to positions (average cost). `from`: only swaps after this block/slot are applied
 * (positions_from; swaps up to it are replayed by the rebuild job exactly once), -1n for all, null for none
 * (before the rebuild has started, positions aren't maintained at all).
 */
export async function applyPositions(tx: TransactionSql, priced: Priced[], from: bigint | null): Promise<void> {
  if (from === null) return;
  const items = priced
    .filter((p) => p.usd != null && p.s.tokenAmount > 0n && p.s.block > from)
    .sort((a, b) => (a.s.block === b.s.block ? a.s.logIndex - b.s.logIndex : a.s.block < b.s.block ? -1 : 1));
  if (!items.length) return;
  const keys = [...new Set(items.map((p) => `${p.s.trader}|${p.s.token}`))].sort();
  const wallets = keys.map((k) => k.split('|')[0]!);
  const tokens = keys.map((k) => k.split('|')[1]!);
  const existing = await tx<
    { wallet: string; token: string; bought_tokens: string; bought_usd: string; sold_tokens: string; sold_usd: string; buys: number; sells: number;
      held_tokens: string; cost_basis_usd: string; realized_usd: string; unbacked_sold_tokens: string; first_trade_at: Date; last_trade_at: Date }[]
  >`select p.* from positions p join unnest(${wallets}::text[], ${tokens}::text[]) k(w, t) on p.wallet = k.w and p.token = k.t
    order by p.wallet, p.token for update of p`;
  type Pos = { bought: bigint; boughtUsd: number; sold: bigint; soldUsd: number; buys: number; sells: number; held: bigint; cost: number;
    realized: number; unbacked: bigint; first: Date; last: Date };
  const pos = new Map<string, Pos>();
  for (const r of existing) {
    pos.set(`${r.wallet}|${r.token}`, {
      bought: BigInt(r.bought_tokens), boughtUsd: Number(r.bought_usd), sold: BigInt(r.sold_tokens), soldUsd: Number(r.sold_usd),
      buys: r.buys, sells: r.sells, held: BigInt(r.held_tokens), cost: Number(r.cost_basis_usd), realized: Number(r.realized_usd),
      unbacked: BigInt(r.unbacked_sold_tokens), first: r.first_trade_at, last: r.last_trade_at,
    });
  }
  const realizedBy: { tx: string; logIndex: number; usd: number }[] = [];
  for (const { s, usd } of items) {
    const k = `${s.trader}|${s.token}`;
    const at = new Date(s.time * 1000);
    const p = pos.get(k) ?? { bought: 0n, boughtUsd: 0, sold: 0n, soldUsd: 0, buys: 0, sells: 0, held: 0n, cost: 0, realized: 0, unbacked: 0n, first: at, last: at };
    const realized = applyTrade(p, s.side, s.tokenAmount, Number(usd));
    if (s.side === 'sell') realizedBy.push({ tx: s.tx, logIndex: s.logIndex, usd: realized });
    if (at < p.first) p.first = at;
    if (at > p.last) p.last = at;
    pos.set(k, p);
  }
  const rows = keys.map((k) => {
    const p = pos.get(k)!;
    const [wallet, token] = k.split('|');
    return {
      wallet: wallet!, token: token!, bought_tokens: p.bought.toString(), bought_usd: String(p.boughtUsd), sold_tokens: p.sold.toString(),
      sold_usd: String(p.soldUsd), buys: p.buys, sells: p.sells, held_tokens: p.held.toString(), cost_basis_usd: String(p.cost),
      realized_usd: String(p.realized), unbacked_sold_tokens: p.unbacked.toString(), first_trade_at: p.first, last_trade_at: p.last,
    };
  });
  for (let i = 0; i < rows.length; i += 500) {
    await tx`insert into positions ${tx(rows.slice(i, i + 500))}
      on conflict (wallet, token) do update set bought_tokens = excluded.bought_tokens, bought_usd = excluded.bought_usd,
        sold_tokens = excluded.sold_tokens, sold_usd = excluded.sold_usd, buys = excluded.buys, sells = excluded.sells,
        held_tokens = excluded.held_tokens, cost_basis_usd = excluded.cost_basis_usd, realized_usd = excluded.realized_usd,
        unbacked_sold_tokens = excluded.unbacked_sold_tokens, first_trade_at = excluded.first_trade_at, last_trade_at = excluded.last_trade_at`;
  }
  if (realizedBy.length) {
    await tx`update swaps s set realized_usd = v.usd
      from unnest(${realizedBy.map((r) => r.tx)}::text[], ${realizedBy.map((r) => r.logIndex)}::int[], ${realizedBy.map((r) => String(r.usd))}::numeric[]) v(tx, li, usd)
      where s.tx = v.tx and s.log_index = v.li`;
  }
}

export async function applyCandles(tx: TransactionSql, priced: PricedSwap[]): Promise<void> {
  const candles = new Map<string, { token: string; bucket: Date; o: number; h: number; l: number; c: number; v: number; n: number }>();
  const ordered = priced
    .filter((p) => p.priceUsd)
    .sort((a, b) => (a.s.block === b.s.block ? a.s.logIndex - b.s.logIndex : a.s.block < b.s.block ? -1 : 1));
  for (const { s, priceUsd, usd } of ordered) {
    const p = Number(priceUsd);
    const bucket = new Date(Math.floor(s.time / 60) * 60_000);
    const key = `${s.token}:${bucket.getTime()}`;
    const c = candles.get(key);
    if (!c) candles.set(key, { token: s.token, bucket, o: p, h: p, l: p, c: p, v: Number(usd), n: 1 });
    else Object.assign(c, { h: Math.max(c.h, p), l: Math.min(c.l, p), c: p, v: c.v + Number(usd), n: c.n + 1 });
  }
  const rows = [...candles.values()]
    .sort((a, b) => (a.token === b.token ? a.bucket.getTime() - b.bucket.getTime() : a.token < b.token ? -1 : 1))
    .map((c) => ({
    token: c.token, interval: '1m', bucket: c.bucket, open: String(c.o), high: String(c.h), low: String(c.l),
    close: String(c.c), volume_usd: String(c.v), trades: c.n,
  }));
  for (let i = 0; i < rows.length; i += 1000) {
    await tx`insert into candles ${tx(rows.slice(i, i + 1000))}
      on conflict (token, interval, bucket) do update set
        high = greatest(candles.high, excluded.high), low = least(candles.low, excluded.low),
        close = excluded.close, volume_usd = candles.volume_usd + excluded.volume_usd, trades = candles.trades + excluded.trades`;
  }
}

/** Insert swaps and update candles for the ones not seen before. Returns their keys. */
export async function insertSwapRows(
  tx: TransactionSql,
  priced: PricedSwap[],
  positionsFrom: () => Promise<bigint | null>,
): Promise<Set<string>> {
  const inserted = new Set<string>();
  const rows = priced.map(({ s, priceUsd, usd }) => ({
    tx: s.tx, log_index: s.logIndex, token: s.token, pool: s.pool, block: s.block.toString(), time: new Date(s.time * 1000),
    trader: s.trader, side: s.side, token_amount: s.tokenAmount.toString(), quote: s.quote,
    quote_amount: s.quoteAmount.toString(), price_usd: priceUsd, usd,
  }));
  for (let i = 0; i < rows.length; i += 1000) {
    const res = await tx<{ tx: string; log_index: number }[]>`
      insert into swaps ${tx(rows.slice(i, i + 1000))} on conflict do nothing returning tx, log_index`;
    for (const row of res) inserted.add(`${row.tx}:${row.log_index}`);
  }
  const fresh = priced.filter(({ s }) => inserted.has(`${s.tx}:${s.logIndex}`));
  await applyCandles(tx, fresh);
  await applyPositions(tx, fresh, await positionsFrom());
  return inserted;
}
