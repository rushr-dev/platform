import type { Sql } from 'postgres';
import type { Address } from 'viem';
import { BURN_ADDRESSES, chainKit, computeSignals, isContractCode, type TokenSignals, type TokenSnapshot } from '@rushr/core';
import type { Rpc } from './rpc';
import { CONTRACT_TAX_TTL_S, readPonsTax, type ContractTax } from './pons-tax';

/** How many wallets per token get a funding lookup (each costs one Alchemy call, cached forever). */
const FUND_TOP_HOLDERS = 20;
const FUND_EARLY_BUYERS = 20;
/** A funder that funded this many known wallets is an exchange/bridge, not a cluster signal. */
const COMMON_FUNDER_MIN = 50;

/** Infra addresses of the active chain (routers, PoolManager): never counted as holders or traders. */
const excludedAddrs = () => [...chainKit().infra];
const BURNS = new Set<string>(BURN_ADDRESSES.map((a) => a.toLowerCase()));
/** Full airdrop scans run at most this often per token (see loadSnapshot). */
const AIRDROP_TTL_S = 600;
/** Top holders checked for contract code (one eth_getCode each, cached in wallets.is_contract). */
const CODE_TOP_HOLDERS = 50;

/** Why a top holder isn't counted as a person in concentration signals. */
export type HolderKind = 'burn' | 'pool' | 'contract';

/** Compute and store a token's signals (topping up wallet funding info first). */
export async function recomputeSignals(sql: Sql, rpc: Rpc, token: string): Promise<TokenSignals | null> {
  const loaded = await loadSnapshot(sql, token, rpc);
  if (!loaded) return null;
  const { snapshot, devFunder } = loaded;
  const signals = computeSignals(snapshot);
  await saveSignals(
    sql, snapshot,
    { ...signals, contractTax: loaded.contractTax, airdroppedWallets: loaded.airdrop.wallets, airdropCheckedAt: loaded.airdrop.checkedAt } as TokenSignals,
    devFunder,
  );
  return signals;
}

/**
 * Build a token's snapshot from Postgres. With `rpc`, missing wallet funding is looked up first;
 * without it (API reads), only cached funding is used.
 */
export async function loadSnapshot(
  sql: Sql,
  token: string,
  rpc: Rpc | null,
): Promise<{
  snapshot: TokenSnapshot; devFunder: string | null; excluded: { wallet: string; amount: bigint; kind: HolderKind }[];
  contractTax: ContractTax | null;
  /** Airdrop scan result to store with the signals (reused until AIRDROP_TTL_S). */
  airdrop: { wallets: string[]; checkedAt: number };
} | null> {
  const [t] = await sql<
    { address: string; symbol: string; name: string; total_supply: string; deployer: string; created_at: Date; created_block: string; main_pool: string | null; launch_indexed: boolean; launchpad: string | null; holders: number }[]
  >`select address, symbol, name, total_supply, deployer, created_at, created_block, main_pool, launch_indexed, launchpad, holders from tokens where address = ${token}`;
  if (!t) return null;
  const createdAt = Math.floor(t.created_at.getTime() / 1000);
  const excluded = [...excludedAddrs(), ...(t.main_pool && t.main_pool.length === 42 ? [t.main_pool] : [])];

  // Top balances, then split people from burns, pools/curves/hooks and contracts.
  const top = await sql<{ wallet: string; amount: string }[]>`
    select wallet, amount from balances where token = ${token} and amount > 0 order by amount desc limit 120`;
  const poolRows = await sql<{ id: string; hooks: string | null }[]>`select id, hooks from pools where token = ${token}`;
  const pools = new Set<string>([
    ...excluded.filter((a) => !BURNS.has(a)),
    ...poolRows.flatMap((p) => [p.id, p.hooks ?? '']).filter((a) => a.length === 42),
  ]);
  const kindOf = new Map<string, HolderKind>();
  for (const h of top) {
    if (BURNS.has(h.wallet)) kindOf.set(h.wallet, 'burn');
    else if (pools.has(h.wallet)) kindOf.set(h.wallet, 'pool');
    else if (h.wallet === token) kindOf.set(h.wallet, 'contract');
  }
  const candidates = top.filter((h) => !kindOf.has(h.wallet)).map((h) => h.wallet);
  if (rpc) await ensureCode(sql, rpc, candidates.slice(0, CODE_TOP_HOLDERS));
  for (const r of await sql<{ address: string }[]>`
    select address from wallets where address = any(${candidates}) and is_contract`) kindOf.set(r.address, 'contract');
  const holders = top.filter((h) => !kindOf.has(h.wallet)).slice(0, 100);
  const others = top.filter((h) => kindOf.has(h.wallet)).map((h) => ({ wallet: h.wallet, amount: BigInt(h.amount), kind: kindOf.get(h.wallet)! }));
  const [burnt] = await sql<{ amount: string | null }[]>`
    select sum(amount)::text as amount from balances where token = ${token} and wallet = any(${[...BURNS]})`;
  const [{ count: holderCount } = { count: 0 }] = await sql<{ count: number }[]>`
    select count(*)::int as count from balances where token = ${token} and amount > 0 and wallet <> all(${excluded})`;
  const earlyBuys = await sql<{ trader: string; block: string; time: Date; token_amount: string }[]>`
    select trader, block, time, token_amount from swaps
    where token = ${token} and side = 'buy' and time <= ${t.created_at}::timestamptz + interval '60 seconds'
    order by block, log_index limit 200`;

  // Funding info for the dev, top holders and early buyers (fetch only what we haven't looked up).
  const want = [
    t.deployer,
    ...holders.slice(0, FUND_TOP_HOLDERS).map((h) => h.wallet),
    ...[...new Set(earlyBuys.map((b) => b.trader))].slice(0, FUND_EARLY_BUYERS),
  ];
  if (rpc) await ensureFunding(sql, rpc, [...new Set(want)]);
  const walletRows = await sql<{ address: string; first_funder: string | null; funded_at: Date | null }[]>`
    select address, first_funder, funded_at from wallets
    where address = any(${[...new Set([...want, ...holders.map((h) => h.wallet)])]})`;
  const funders = [...new Set(walletRows.map((w) => w.first_funder).filter((f): f is string => !!f))];
  const common = new Set(
    (
      await sql<{ first_funder: string }[]>`
        select first_funder from wallets where first_funder = any(${funders})
        group by first_funder having count(*) >= ${COMMON_FUNDER_MIN}`
    ).map((r) => r.first_funder),
  );
  // We only see the wallets we index, so a busy exchange or bridge wallet can fund dozens of unrelated
  // devs and still be under COMMON_FUNDER_MIN here. Its on-chain send count gives it away.
  for (const f of await busyFunders(rpc, funders)) common.add(f);
  const wallets: TokenSnapshot['wallets'] = {};
  for (const w of walletRows) {
    wallets[w.address] = {
      firstFunder: w.first_funder && !common.has(w.first_funder) ? w.first_funder : null,
      firstSeen: w.funded_at ? Math.floor(w.funded_at.getTime() / 1000) : null,
    };
  }

  // Airdrop-style transfers: one tx sending this token to 10+ wallets with no swap in it. The scan reads the
  // token's whole transfer history (seconds on busy tokens), so it runs at most every AIRDROP_TTL_S per token;
  // in between, the last count and the airdropped wallets among the top holders are reused. API reads never scan
  // when a previous result exists.
  const [prevAir] = await sql<{ wallets: string[] | null; count: number | null; at: number | null }[]>`
    select data->'airdroppedWallets' as wallets, (data->>'airdroppedHolders')::int as count, (data->>'airdropCheckedAt')::int as at
    from signals where token = ${token}`;
  const nowS = Math.floor(Date.now() / 1000);
  const reuse = !!prevAir?.wallets && prevAir.at != null && (!rpc || nowS - prevAir.at < AIRDROP_TTL_S);
  const airdropped = reuse
    ? prevAir!.wallets!
    : (
        await sql<{ to: string }[]>`
          select distinct tr.to from transfers tr
          where tr.token = ${token}
            and tr.tx in (select tx from transfers where token = ${token} group by tx having count(*) >= 10)
            and not exists (select 1 from swaps s where s.tx = tr.tx and s.token = ${token})`
      ).map((a) => a.to);
  const airdroppedCount = reuse ? (prevAir!.count ?? airdropped.length) : airdropped.length;
  const airdropCheckedAt = reuse ? prevAir!.at! : nowS;
  // What's kept for reuse: only the airdropped wallets among the top balances (holder tags), not thousands.
  const topSet = new Set(top.map((h) => h.wallet));
  const airdroppedTop = airdropped.filter((w) => topSet.has(w));

  // Dev record: tokens by the deployer, or by wallets sharing its (non-exchange) funder.
  const devFunder = wallets[t.deployer]?.firstFunder ?? null;
  const devTokens = await sql<
    { address: string; created_at: Date; ath_market_cap_usd: string | null; market_cap_usd: string | null; status: string }[]
  >`
    select address, created_at, ath_market_cap_usd, market_cap_usd, status from tokens
    where address <> ${token}
      and (deployer = ${t.deployer}
           or (${devFunder}::text is not null and deployer in (select address from wallets where first_funder = ${devFunder})))
    order by created_at desc limit 500`;

  // The strongest other token with this ticker, by organic holders (holders minus airdropped).
  // Spam excluded. Launch order is ignored: tickers are often squatted before the real launch.
  const [{ organic: twinOrganicHolders } = { organic: 0 }] = await sql<{ organic: number }[]>`
    select greatest(0, o.holders - coalesce((s.data->>'airdroppedHolders')::int, 0))::int as organic
    from tokens o left join signals s on s.token = o.address
    where lower(o.symbol) = lower(${t.symbol}) and o.address <> ${token}
      and not coalesce((s.data->>'spam')::bool, false)
    order by organic desc limit 1`;

  const taxRows = await taxSampleRows(sql, token);
  const [counts] = await sql<{ buys: number; sells: number }[]>`
    select count(*) filter (where side = 'buy')::int as buys, count(*) filter (where side = 'sell')::int as sells
    from swaps where token = ${token}`;
  // Launch farms: the same name and symbol from other wallets in the day *before* this token (earlier
  // copies only; an original isn't blamed for the copycats that follow it).
  const [farm] = await sql<{ n: number }[]>`
    select count(distinct deployer)::int as n from tokens
    where lower(symbol) = lower(${t.symbol}) and lower(name) = lower(${t.name}) and address <> ${token}
      and deployer <> ${t.deployer} and created_at >= ${t.created_at}::timestamptz - interval '24 hours'
      and created_at < ${t.created_at}::timestamptz`;

  // PONS: the curve's creator tax and fee (cached in the signals, refreshed weekly; without rpc, cache only).
  let contractTax: ContractTax | null = null;
  if (t.launchpad === 'pons') {
    const [prev] = await sql<{ ct: ContractTax | null }[]>`select data->'contractTax' as ct from signals where token = ${token}`;
    contractTax = prev?.ct ?? null;
    if (rpc && (!contractTax || Date.now() / 1000 - contractTax.at > CONTRACT_TAX_TTL_S)) {
      contractTax = (await readPonsTax(sql, rpc, token).catch(() => null)) ?? contractTax;
    }
  }

  // The copycat check: the strongest same-ticker token launched *before* this one. Spam and airdrop farms
  // (half or more of their holders airdropped) are left out: they're never the original.
  const [earlier] = await sql<{ organic: number; created_at: Date }[]>`
    select greatest(0, o.holders - coalesce((s.data->>'airdroppedHolders')::int, 0))::int as organic, o.created_at
    from tokens o left join signals s on s.token = o.address
    where lower(o.symbol) = lower(${t.symbol}) and o.address <> ${token} and o.created_at < ${t.created_at}
      and not coalesce((s.data->>'spam')::bool, false)
      and coalesce((s.data->>'airdroppedHolders')::int, 0) * 2 < greatest(o.holders, 1)
    order by organic desc limit 1`;

  // The dev's own moves (the trenches pill): its swaps, and transfers to other wallets outside those swaps.
  // Sends to pools, curves, hooks, burns and the token itself are part of trading or burning, not a move out.
  const devMoves: TokenSnapshot['devMoves'] = [];
  if (t.deployer !== ZERO) {
    const devSwaps = await sql<{ tx: string; side: 'buy' | 'sell'; time: Date; token_amount: string }[]>`
      select tx, side, time, token_amount from swaps where trader = ${t.deployer} and token = ${token} order by time limit 500`;
    const notOut = [...pools, ...BURNS, token];
    const outs = await sql<{ time: Date; amount: string }[]>`
      select time, amount from transfers
      where token = ${token} and "from" = ${t.deployer} and "to" <> all(${notOut})
        and tx <> all(${devSwaps.map((d) => d.tx)}) order by block limit 500`;
    for (const d of devSwaps) devMoves.push({ kind: d.side, time: Math.floor(d.time.getTime() / 1000), amount: BigInt(d.token_amount) });
    for (const o of outs) devMoves.push({ kind: 'out', time: Math.floor(o.time.getTime() / 1000), amount: BigInt(o.amount) });
  }

  const snapshot: TokenSnapshot = {
    address: t.address,
    symbol: t.symbol,
    totalSupply: BigInt(t.total_supply),
    deployer: t.deployer,
    createdAt,
    createdBlock: BigInt(t.created_block),
    holders: holders.map((h) => ({ wallet: h.wallet, amount: BigInt(h.amount) })),
    burnt: BigInt(burnt?.amount ?? '0'),
    holderCount,
    earlyBuys: earlyBuys.map((b) => ({
      trader: b.trader, block: BigInt(b.block), time: Math.floor(b.time.getTime() / 1000), tokenAmount: BigInt(b.token_amount),
    })),
    launchIndexed: t.launch_indexed,
    wallets,
    airdropped: airdroppedTop,
    airdroppedCount,
    devTokens: devTokens.map((d) => ({
      address: d.address,
      createdAt: Math.floor(d.created_at.getTime() / 1000),
      athMarketCapUsd: d.ath_market_cap_usd ? Number(d.ath_market_cap_usd) : null,
      marketCapUsd: d.market_cap_usd ? Number(d.market_cap_usd) : null,
      migrated: d.status === 'migrated',
    })),
    twinOrganicHolders,
    earlierTwin: earlier ? { organicHolders: earlier.organic, createdAt: Math.floor(earlier.created_at.getTime() / 1000) } : null,
    launchpad: t.launchpad,
    now: Math.floor(Date.now() / 1000),
    taxSamples: taxRows.map((r) => ({ side: r.side, swapAmount: BigInt(r.token_amount), traderNet: BigInt(r.net) })),
    tradeCounts: counts ?? { buys: 0, sells: 0 },
    contractTax: contractTax ? { buyBps: contractTax.creatorTaxBps, sellBps: contractTax.creatorTaxBps, venueFeeBps: contractTax.feeBps } : null,
    sameNameDeployers24h: farm?.n ?? 0,
    devMoves,
  };

  return { snapshot, devFunder, excluded: others, contractTax, airdrop: { wallets: airdroppedTop, checkedAt: airdropCheckedAt } };
}

/**
 * Cache whether wallets are contracts (code over 23 bytes; EIP-7702 EOAs aren't), for wallets never checked.
 * One eth_getCode per new wallet; the answer rarely changes.
 */
export async function ensureCode(sql: Sql, rpc: Rpc, wallets: string[]) {
  if (!wallets.length) return;
  const known = new Set(
    (await sql<{ address: string }[]>`select address from wallets where address = any(${wallets}) and is_contract is not null`).map((r) => r.address),
  );
  const missing = wallets.filter((w) => !known.has(w));
  if (!missing.length) return;
  const codes = await rpc.batch<string>(missing.map((w) => ({ method: 'eth_getCode', params: [w, 'latest'] })));
  const rows = missing.map((w, i) => ({ address: w, is_contract: isContractCode(codes[i]) })).filter((r) => r.is_contract != null);
  if (!rows.length) return;
  await sql`insert into wallets ${sql(rows)} on conflict (address) do update set is_contract = excluded.is_contract`;
}

async function saveSignals(sql: Sql, snapshot: TokenSnapshot, signals: TokenSignals, devFunder: string | null) {
  const token = snapshot.address;
  const t = { deployer: snapshot.deployer };
  await sql`
    insert into signals (token, data, risk_level, verdict)
    values (${token}, ${sql.json(signals as never)}, ${signals.risk}, ${signals.verdict})
    on conflict (token) do update set data = excluded.data, risk_level = excluded.risk_level,
      verdict = excluded.verdict, updated_at = now()`;
  await sql`
    insert into deployer_stats (deployer, cluster, launches, launches_7d, rugs, migrated, best_peak_mcap_usd)
    values (${t.deployer}, ${devFunder}, ${signals.dev.launches + 1}, ${signals.dev.launches7d + 1}, ${signals.dev.rugs},
            ${signals.dev.migrated}, ${signals.dev.bestAthMarketCapUsd})
    on conflict (deployer) do update set cluster = excluded.cluster, launches = excluded.launches,
      launches_7d = excluded.launches_7d, rugs = excluded.rugs, migrated = excluded.migrated,
      best_peak_mcap_usd = excluded.best_peak_mcap_usd, updated_at = now()`;
}

/** First funder and whether it's a contract, for wallets not checked yet (also used for member sign-ups). */
/**
 * Funders that have sent BUSY_FUNDER_NONCE+ transactions on-chain: exchanges, bridges and on-ramps, which fund
 * many unrelated people, so sharing one says nothing about who is behind a wallet. A launch farm's own hub can be
 * this busy too; such farms are still caught by the launches from their own deployer wallet, and by the
 * farm-copy and copycat checks. One eth_getTransactionCount per funder, cached for the isolate's lifetime
 * (a send count only grows, so "busy" never flips back). Without `rpc`, only cached answers are used.
 */
const BUSY_FUNDER_NONCE = 1_000;
const busyCache = new Map<string, boolean>();
export async function busyFunders(rpc: Rpc | null, funders: string[]): Promise<Set<string>> {
  const unknown = funders.filter((f) => !busyCache.has(f));
  if (rpc && unknown.length) {
    try {
      const counts = await rpc.batch<string>(unknown.map((f) => ({ method: 'eth_getTransactionCount', params: [f, 'latest'] })));
      unknown.forEach((f, i) => {
        const c = counts[i];
        if (c != null) busyCache.set(f, Number(BigInt(c)) >= BUSY_FUNDER_NONCE);
      });
    } catch {
      // Unknown this round: those funders keep counting as cluster signals until the next recompute.
    }
  }
  return new Set(funders.filter((f) => busyCache.get(f)));
}

export async function ensureFunding(sql: Sql, rpc: Rpc, wallets: string[]) {
  if (!wallets.length) return;
  const known = new Set(
    (await sql<{ address: string }[]>`
      select address from wallets where address = any(${wallets}) and funding_checked_at is not null`).map((r) => r.address),
  );
  const missing = wallets.filter((w) => !known.has(w)) as Address[];
  if (!missing.length) return;
  const [found, codes] = await Promise.all([
    rpc.firstFunders(missing),
    rpc.batch<string>(missing.map((w) => ({ method: 'eth_getCode', params: [w, 'latest'] }))),
  ]);
  const rows = missing.map((w, i) => {
    const f = found.get(w);
    const code = codes[i];
    return {
      address: w,
      // Real contracts only: EIP-7702 delegated EOAs (23 bytes of code) are people. Smart accounts
      // (ERC-4337) are contracts; callers decide what to exclude.
      is_contract: isContractCode(code),
      first_funder: f?.funder ?? null,
      funded_at: f?.at ? new Date(f.at * 1000) : null,
      first_seen: f?.at ? new Date(f.at * 1000) : null,
      funding_checked_at: new Date(),
    };
  });
  await sql`
    insert into wallets ${sql(rows)}
    on conflict (address) do update set first_funder = excluded.first_funder, funded_at = excluded.funded_at,
      first_seen = excluded.first_seen, funding_checked_at = excluded.funding_checked_at, is_contract = excluded.is_contract`;
}

const ZERO = '0x0000000000000000000000000000000000000000';
const DEAD = '0x000000000000000000000000000000000000dead';

/**
 * Transfer-tax samples: recent trades that were the only swap of this token in their tx, with the trader's net
 * flow of the token in that tx (what actually reached or left the wallet).
 *
 * A sample counts only when the recorded trader is where the trade actually landed: on a buy, the biggest net
 * receiver of the token in the tx; on a sell, the biggest net sender. Routed trades (QHooks' router, aggregators)
 * sometimes resolve the trader to a fee wallet that got a 0.2% cut, or to a router that passed everything on;
 * read as the buyer, those look like a 99.8% or 100% tax. The token contract and burn addresses don't compete
 * for "biggest", so a tax that goes to the token itself (or is burnt) is still measured.
 */
export async function taxSampleRows(sql: Sql, token: string) {
  return sql<{ side: 'buy' | 'sell'; token_amount: string; net: string }[]>`
    with sw as (
      select s.tx, s.side, s.token_amount, s.trader from swaps s
      where s.token = ${token}
        and not exists (select 1 from swaps o where o.tx = s.tx and o.token = s.token and o.log_index <> s.log_index)
        -- Transfers recorded for the tx (not for history we skipped), and a real wallet as the trader
        -- (a router fallback means the recipient wasn't resolved, so its net flow says nothing).
        and exists (select 1 from transfers x where x.tx = s.tx and x.token = s.token)
        and s.trader <> all(${excludedAddrs()})
      order by s.block desc, s.log_index desc limit 40
    ),
    nets as (
      select sw.tx, f.addr, sum(f.delta) as net
      from sw join transfers tr on tr.tx = sw.tx and tr.token = ${token}
      cross join lateral (values (tr.to, tr.amount), (tr."from", -tr.amount)) as f(addr, delta)
      group by sw.tx, f.addr
    ),
    rivals as (
      select tx, max(net) as top_in, min(net) as top_out from nets
      where addr not in (${token}, ${ZERO}, ${DEAD})
      group by tx
    )
    select sw.side, sw.token_amount::text, coalesce(n.net, 0)::text as net
    from sw
    left join nets n on n.tx = sw.tx and n.addr = sw.trader
    join rivals r on r.tx = sw.tx
    where (sw.side = 'buy' and coalesce(n.net, 0) > 0 and coalesce(n.net, 0) >= r.top_in)
       or (sw.side = 'sell' and coalesce(n.net, 0) < 0 and coalesce(n.net, 0) <= r.top_out)`;
}
