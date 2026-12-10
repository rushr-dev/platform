/**
 * Build (never sign) a season's prize payout as a Safe Transaction Builder batch: one transfer per winner, in each
 * pool asset, from the treasury Safe, read from the public GET /v1/seasons/:id/prizes (frozen winners only).
 * Checks the Safe holds enough and simulates every transfer from it with eth_call. Nothing is broadcast.
 *
 *   npx tsx scripts/season-payout.ts --season s0 [--out ../../.private/payouts/s0.json] [--preview]
 *
 * --preview builds from the current leaders before the season is final (for a dry run only; never pay from it).
 * RPC_URL, or apps/indexer/.dev.vars in this checkout (never printed).
 */
import fs from 'node:fs';
import path from 'node:path';
import { createPublicClient, encodeFunctionData, formatUnits, getAddress, http, parseAbi, type Address, type Hex } from 'viem';
import { robinhoodChain } from '../src/chain.ts';

const API = process.env.RUSHR_API ?? 'https://api.rushr.trade';
const NATIVE = '0x0000000000000000000000000000000000000000';
const erc20 = parseAbi(['function transfer(address to, uint256 amount) returns (bool)', 'function balanceOf(address) view returns (uint256)']);

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

function rpcUrl(): string {
  if (process.env.RPC_URL) return process.env.RPC_URL;
  const vars = fs.readFileSync(path.resolve(import.meta.dirname, '../../../apps/indexer/.dev.vars'), 'utf8');
  const m = vars.match(/^RPC_URL\s*=\s*"?([^"\n]+)"?/m);
  if (!m) throw new Error('RPC_URL not found in .dev.vars');
  return m[1]!;
}

interface Prizes {
  season: { id: string; name: string };
  prizes: boolean;
  final: boolean;
  paidFrom: string;
  poolRule: { chainId: number };
  pool: { token: string; symbol: string; raw: string; amount: string }[];
  winners: { place: number; member: { handle: string; wallet: string }; prizes: { token: string; symbol: string; raw: string; amount: string }[] }[];
}

const season = arg('season', 's0')!;
const preview = flag('preview');
const res = await fetch(`${API}/v1/seasons/${season}/prizes?nc=${Date.now()}`);
if (!res.ok) throw new Error(`prizes: HTTP ${res.status}`);
const p = (await res.json()) as Prizes;
if (!p.prizes) throw new Error(`${season} has no prizes`);
if (!p.final && !preview) throw new Error(`${season} is not final yet (standings freeze within 5 minutes of its end). Use --preview for a dry run.`);
if (p.poolRule.chainId !== robinhoodChain.id) throw new Error(`pool is on chain ${p.poolRule.chainId}; this script pays on Robinhood Chain`);

const safe = getAddress(p.paidFrom);
const client = createPublicClient({ chain: robinhoodChain, transport: http(rpcUrl()) });

const transactions: { to: Address; value: string; data: Hex | null; label: string; token: string; raw: bigint }[] = [];
for (const w of p.winners) {
  const to = getAddress(w.member.wallet);
  for (const prize of w.prizes) {
    const raw = BigInt(prize.raw);
    if (raw === 0n) continue;
    const native = prize.token === NATIVE;
    transactions.push({
      to: native ? to : getAddress(prize.token),
      value: native ? raw.toString() : '0',
      data: native ? null : encodeFunctionData({ abi: erc20, functionName: 'transfer', args: [to, raw] }),
      label: `#${w.place} @${w.member.handle}: ${prize.amount} ${prize.symbol} to ${to}`,
      token: prize.token,
      raw,
    });
  }
}

// The Safe must hold each asset's total.
const totals = new Map<string, bigint>();
for (const t of transactions) totals.set(t.token, (totals.get(t.token) ?? 0n) + t.raw);
const balances: Record<string, { need: string; have: string; ok: boolean }> = {};
for (const [token, need] of totals) {
  const have = token === NATIVE ? await client.getBalance({ address: safe }) : await client.readContract({ address: token as Address, abi: erc20, functionName: 'balanceOf', args: [safe] });
  const dec = token === NATIVE ? 18 : 6;
  balances[token === NATIVE ? 'ETH' : token] = { need: formatUnits(need, dec), have: formatUnits(have, dec), ok: have >= need };
}

// Each transfer simulated from the Safe (as the Safe's own call would execute it).
const simulations: string[] = [];
for (const t of transactions) {
  try {
    await client.call({ account: safe, to: t.to, value: BigInt(t.value), data: t.data ?? undefined });
    simulations.push(`ok   ${t.label}`);
  } catch (e) {
    simulations.push(`FAIL ${t.label}: ${(e as Error).message.split('\n')[0]}`);
  }
}

const batch = {
  version: '1.0',
  chainId: String(robinhoodChain.id),
  createdAt: Date.now(),
  meta: {
    name: `${p.season.name} prizes${preview ? ' (PREVIEW, not final)' : ''}`,
    description: transactions.map((t) => t.label).join('; '),
  },
  transactions: transactions.map((t) => ({ to: t.to, value: t.value, data: t.data, contractMethod: null, contractInputsValues: null })),
};

const out = arg('out');
if (out) fs.writeFileSync(out, JSON.stringify(batch, null, 2));
console.log(JSON.stringify({ season: p.season.id, final: p.final, preview, safe, winners: transactions.map((t) => t.label), balances, simulations, wrote: out ?? null }, null, 2));
