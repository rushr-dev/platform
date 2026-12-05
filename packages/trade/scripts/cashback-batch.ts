/**
 * Cashback (and referral earnings) batch from the treasury Safe: the fallback when claims (POST /v1/me/cashback/claim, paid from the
 * payer wallet) are off, or to pay everyone at once. Claims and batches share cashback_payouts, so nothing is
 * owed twice. Nothing here signs or sends anything: it reads the trade ledger, writes a Safe
 * Transaction Builder file for the treasury Safe's owners to review and sign, and keeps the books.
 *
 *   # 1. See what is owed (read-only): every wallet owed at least the minimum (src/cashback.ts CASHBACK_MIN)
 *   pnpm --filter @rushr/trade exec tsx scripts/cashback-batch.ts build 2026-12-01 --env ../../packages/db/.env.neon
 *   # 2. Same, and record the batch as pending (so it isn't owed twice) and write cashback-2026-12-01.json
 *   pnpm --filter @rushr/trade exec tsx scripts/cashback-batch.ts build 2026-12-01 --write --env ../../packages/db/.env.neon
 *   #    Safe → Apps → Transaction Builder → Upload the JSON → check every row → both owners sign → execute.
 *   # 3. Once executed: check the Safe transaction on chain and mark the batch paid
 *   pnpm --filter @rushr/trade exec tsx scripts/cashback-batch.ts paid 2026-12-01 0x<tx hash> --env ../../packages/db/.env.neon
 *   # Dropped instead (never executed): its amounts are owed again next week
 *   pnpm --filter @rushr/trade exec tsx scripts/cashback-batch.ts void 2026-12-01 --env ../../packages/db/.env.neon
 *
 * Elysium (--chain 99901): its fees and cashback are in HYPE and its treasury is a plain wallet (0x447a…5E40), not a
 * Safe. `build --write` writes cashback-elysium-<batch>.json: ONE transaction (Multicall3 aggregate3Value) that pays
 * every payout; send it from the treasury wallet, then run `paid` with its hash. Without --chain: Robinhood Chain.
 *
 *   pnpm --filter @rushr/trade exec tsx scripts/cashback-batch.ts build 2026-12-13 --chain 99901 --write --env ../../packages/db/.env.neon
 *   pnpm --filter @rushr/trade exec tsx scripts/cashback-batch.ts paid 2026-12-13 0x<tx hash> --chain 99901 --env ../../packages/db/.env.neon
 *
 * Environment (or --env <file> with KEY=VALUE lines): DATABASE_URL (the indexer database), RPC_URL for `paid`
 * (defaults to the chain's public RPC).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { createPublicClient, formatUnits, http, type Hex } from 'viem';

/** keccak256("ExecutionSuccess(bytes32,uint256)"), emitted by the Safe when an executed transaction succeeds. */
const EXECUTION_SUCCESS = '0x442e715f626346e8c54381002da614f62bee8d27386535b2521ec8540898556e';
import { viemChainOf } from '../src/chain';
import { tradeChainOf } from '../src/addresses';
import { tradeConfigFor } from '../src/config';
import { CASHBACK_MIN_BY_CHAIN, MULTICALL3, NATIVE_FEE_TOKEN, nativeBatchTx, payable, txBuilderFile, type Owed } from '../src/cashback';

const argv = process.argv.slice(2);
argv.forEach((a, i) => {
  if (a !== '--env' || !argv[i + 1]) return;
  for (const line of readFileSync(argv[i + 1]!, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*"?([^"]*)"?\s*$/);
    if (m && !process.env[m[1]!]) process.env[m[1]!] = m[2]!;
  }
});
const [cmd, batch, hash] = argv.filter((a, i) => !a.startsWith('--') && argv[i - 1] !== '--env' && argv[i - 1] !== '--chain');
const chainArg = argv[argv.indexOf('--chain') + 1];
const CHAIN_ID = argv.includes('--chain') ? Number(chainArg) : 4663;
if (!CASHBACK_MIN_BY_CHAIN[CHAIN_ID]) throw new Error(`--chain must be 4663 or 99901`);
const chain = viemChainOf(CHAIN_ID);
const HOME = CHAIN_ID === 4663;
if (!cmd || !['build', 'paid', 'void'].includes(cmd) || !batch || !/^\d{4}-\d{2}-\d{2}$/.test(batch)) {
  console.error('usage: cashback-batch.ts build|paid|void <YYYY-MM-DD> [tx hash] [--write] [--env file]');
  process.exit(1);
}
if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL (or pass --env packages/db/.env.neon)');

type Tag = <T>(s: TemplateStringsArray, ...v: unknown[]) => Promise<T>;
type Sql = Tag & { begin<T>(fn: (tx: Tag) => Promise<T>): Promise<T>; end(): Promise<void> };
// postgres v4 is ESM-only and a dependency of @rushr/db: resolve it there.
const entry = createRequire(new URL('../../db/package.json', import.meta.url)).resolve('postgres');
const postgres = ((await import(pathToFileURL(entry).href)) as { default: (url: string, o: object) => Sql }).default;
const sql = postgres(process.env.DATABASE_URL, { max: 1, onnotice: () => {} });
/** The chain's treasury: a Safe on Robinhood Chain, a plain wallet on Elysium. */
const SAFE = tradeConfigFor(CHAIN_ID).feeRecipient;
const tc = tradeChainOf(CHAIN_ID);
const fmt = (p: Owed) => `${formatUnits(p.owed, p.feeToken === NATIVE_FEE_TOKEN ? 18 : 6)} ${p.feeToken === NATIVE_FEE_TOKEN ? tc.nativeSymbol : tc.stableSymbol}`;
// Batch ids are per chain, so the same date can have a Robinhood and an Elysium batch.
const BATCH = HOME ? batch : `${batch}-elysium`;

try {
  if (cmd === 'build') {
    const rows = await sql<{ wallet: string; fee_token: string; owed: string }[]>`
      -- Owed per wallet: its cashback as a trader plus its referral share as a referrer, paid as one transfer.
      with e as (
        select trader as wallet, lower(fee_token) as fee_token, cashback_accrual as amount from trades_ledger
        where status = 'confirmed' and cashback_accrual > 0 and chain_id = ${CHAIN_ID}
        union all
        select lower(referrer), lower(fee_token), referrer_accrual from trades_ledger
        where status = 'confirmed' and referrer is not null and referrer_accrual > 0 and chain_id = ${CHAIN_ID}),
      a as (select wallet, fee_token, sum(amount) as accrued from e group by 1, 2),
      -- Batches and claims both count: paid, or in flight.
      p as (select wallet, lower(fee_token) as fee_token, sum(amount) as out from cashback_payouts
        where status in ('paid', 'pending') and chain_id = ${CHAIN_ID} group by 1, 2)
      select a.wallet, a.fee_token, (a.accrued - coalesce(p.out, 0))::text as owed
      from a left join p using (wallet, fee_token) where a.accrued - coalesce(p.out, 0) > 0`;
    const all = rows.map((r) => ({ wallet: r.wallet, feeToken: r.fee_token, owed: BigInt(r.owed) }));
    // Elysium's treasury is a plain wallet: its batch is one Multicall3 call, native HYPE only for now.
    const pay = payable(all, CASHBACK_MIN_BY_CHAIN[CHAIN_ID]).filter((p) => HOME || p.feeToken === NATIVE_FEE_TOKEN);
    console.log(`Owed: ${all.length} wallet/token pair(s); paying ${pay.length} at or above the minimum.`);
    for (const p of pay) console.log(`  ${p.wallet}  ${fmt(p)}`);
    if (!argv.includes('--write')) {
      console.log('\nRead-only. Add --write to record the batch as pending and write the Transaction Builder file.');
    } else if (pay.length) {
      await sql.begin(async (tx) => {
        for (const p of pay) {
          await tx`insert into cashback_payouts (id, batch, wallet, fee_token, amount, chain_id)
            values (${`${BATCH}:${p.wallet}:${p.feeToken}`}, ${BATCH}, ${p.wallet}, ${p.feeToken}, ${p.owed.toString()}, ${CHAIN_ID})`;
        }
      });
      if (HOME) {
        const file = `cashback-${batch}.json`;
        writeFileSync(file, JSON.stringify(txBuilderFile({ safe: SAFE, chainId: chain.id, batch, payouts: pay }), null, 2));
        console.log(`\nRecorded ${pay.length} pending payout(s) and wrote ${file}. Upload it in the Safe's Transaction Builder.`);
      } else {
        const file = `cashback-elysium-${batch}.json`;
        const tx = nativeBatchTx(pay);
        writeFileSync(file, JSON.stringify({ chainId: chain.id, from: SAFE, ...tx, payouts: pay.map((p) => ({ wallet: p.wallet, amount: p.owed.toString() })) }, null, 2));
        console.log(`\nRecorded ${pay.length} pending payout(s) and wrote ${file}: send ONE transaction from ${SAFE} on Elysium`);
        console.log(`  to ${tx.to} (Multicall3), value ${formatUnits(BigInt(tx.value), 18)} HYPE, data from the file. Then run \`paid ${batch} <hash> --chain 99901\`.`);
      }
    }
  } else if (cmd === 'paid') {
    if (!hash || !/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error('paid needs the executed Safe transaction hash');
    const client = createPublicClient({ chain, transport: http(process.env.RPC_URL || undefined) });
    const r = await client.getTransactionReceipt({ hash: hash as Hex });
    const pending = await sql<{ wallet: string; fee_token: string; amount: string }[]>`
      select wallet, fee_token, amount::text from cashback_payouts where batch = ${BATCH} and status = 'pending' and chain_id = ${CHAIN_ID}`;
    if (!HOME) {
      // Elysium: one Multicall3 aggregate3Value call from the treasury wallet. Each payout is a (target, allowFailure,
      // value, callData) tuple, so the padded wallet and its padded amount both appear in the input.
      const t = await client.getTransaction({ hash: hash as Hex });
      if (r.status !== 'success' || t.from.toLowerCase() !== SAFE.toLowerCase() || r.to?.toLowerCase() !== MULTICALL3.toLowerCase())
        throw new Error(`${hash} is not a successful Multicall3 call from the Elysium treasury ${SAFE}`);
      const input = t.input.toLowerCase();
      const word = (h: string) => h.padStart(64, '0');
      const missing = pending.filter((p) => !input.includes(word(p.wallet.slice(2).toLowerCase())) || !input.includes(word(BigInt(p.amount).toString(16))));
      if (missing.length) throw new Error(`${hash} doesn't pay ${missing.length} of the batch's payouts, e.g. ${missing[0]!.wallet}`);
      const n = await sql<unknown[]>`update cashback_payouts set status = 'paid', tx_hash = ${hash.toLowerCase()}, paid_at = now()
        where batch = ${BATCH} and status = 'pending' and chain_id = ${CHAIN_ID} returning id`;
      console.log(`Marked ${n.length} payout(s) in ${BATCH} paid (${hash}).`);
      process.exitCode = 0;
    } else {
    if (r.status !== 'success' || r.to?.toLowerCase() !== SAFE.toLowerCase()) throw new Error(`${hash} is not a successful transaction to the treasury Safe`);
    // The Safe emits ExecutionSuccess for an executed transaction (ExecutionFailure when the inner calls revert).
    // Matched on topic0 only: newer Safes index txHash and older ones don't, so decoding with one ABI misses the other.
    const ok = r.logs.some((l) => l.address.toLowerCase() === SAFE.toLowerCase() && l.topics[0] === EXECUTION_SUCCESS);
    if (!ok) throw new Error(`${hash}: the Safe didn't report ExecutionSuccess`);
    // Every pending payout must be in the executed batch: MultiSend packs each call as operation, to (20 bytes),
    // value (32 bytes), so "wallet + amount" appears verbatim in the transaction input.
    const input = (await client.getTransaction({ hash: hash as Hex })).input.toLowerCase();
    const missing = pending.filter((p) => p.fee_token === NATIVE_FEE_TOKEN && !input.includes(p.wallet.slice(2).toLowerCase() + BigInt(p.amount).toString(16).padStart(64, '0')));
    if (missing.length) throw new Error(`${hash} doesn't pay ${missing.length} of the batch's payouts, e.g. ${missing[0]!.wallet}`);
    const n = await sql<unknown[]>`update cashback_payouts set status = 'paid', tx_hash = ${hash.toLowerCase()}, paid_at = now()
      where batch = ${BATCH} and status = 'pending' and chain_id = ${CHAIN_ID} returning id`;
    console.log(`Marked ${n.length} payout(s) in ${batch} paid (${hash}).`);
    }
  } else {
    const n = await sql<unknown[]>`update cashback_payouts set status = 'void' where batch = ${BATCH} and status = 'pending' and chain_id = ${CHAIN_ID} returning id`;
    console.log(`Voided ${n.length} pending payout(s) in ${batch}; they are owed again.`);
  }
} finally {
  await sql.end();
}
