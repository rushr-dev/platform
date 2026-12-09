/**
 * Build (never sign) a $RUSHR buy-and-burn: one Universal Router call that swaps ETH for $RUSHR on the graduated
 * PONS v4 pool and takes the output straight to 0x…dEaD, so the tokens never touch the sender. Prints the
 * transaction for Safe Transaction Builder (or any wallet's custom-data send) and simulates it from the sender
 * with eth_call. Nothing is broadcast.
 *
 *   node scripts/buyback-burn.ts --eth 0.0145 --from 0x2Ae0…75F3 [--slippage 300] [--hours 72]
 *
 * RPC_URL, or RUSHR_MAIN_CHECKOUT pointing at a checkout with apps/indexer/.dev.vars (never printed).
 */
import fs from 'node:fs';
import path from 'node:path';
import { createPublicClient, formatEther, formatUnits, getAddress, http, parseAbi, parseEther, type Address } from 'viem';
import { robinhoodChain } from '../src/chain.ts';
import { TRADE_ADDRESSES } from '../src/addresses.ts';
import { cmd, encodeExecute, describeCommands, v4, type PoolKey } from '../src/universal-router.ts';

const RUSHR: Address = '0xa8ceeeb747fcf136947c35c5de6187ee90d6bfed';
const DEAD: Address = '0x000000000000000000000000000000000000dEaD';
const ETH: Address = '0x0000000000000000000000000000000000000000';
/** The graduated PONS pool (poolId 0x1013c35e…f8a): ETH/$RUSHR, no LP fee, PONS v2 hook. */
const POOL: PoolKey = { currency0: ETH, currency1: RUSHR, fee: 0, tickSpacing: 200, hooks: '0xe5e702641ea86f4ae6cc3cdaed2b886f976be044' };

function arg(name: string, fallback?: string): string {
  const i = process.argv.indexOf(`--${name}`);
  const v = i >= 0 ? process.argv[i + 1] : fallback;
  if (v === undefined) throw new Error(`--${name} is required`);
  return v;
}

function rpcUrl(): string {
  if (process.env.RPC_URL) return process.env.RPC_URL;
  const main = process.env.RUSHR_MAIN_CHECKOUT ?? path.resolve(import.meta.dirname, '../../..');
  const vars = fs.readFileSync(path.join(main, 'apps/indexer/.dev.vars'), 'utf8');
  const m = vars.match(/^RPC_URL\s*=\s*"?([^"\n]+)"?/m);
  if (!m) throw new Error('RPC_URL not found in .dev.vars');
  return m[1]!;
}

const amountIn = parseEther(arg('eth'));
const from = getAddress(arg('from'));
const slippageBps = BigInt(arg('slippage', '300'));
const hours = Number(arg('hours', '72'));

const client = createPublicClient({ chain: robinhoodChain, transport: http(rpcUrl()) });
const quoterAbi = parseAbi([
  'function quoteExactInputSingle(((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) poolKey, bool zeroForOne, uint128 exactAmount, bytes hookData) params) returns (uint256 amountOut, uint256 gasEstimate)',
]);
const erc20 = parseAbi(['function balanceOf(address) view returns (uint256)']);

const { result } = await client.simulateContract({
  address: TRADE_ADDRESSES.v4.quoter,
  abi: quoterAbi,
  functionName: 'quoteExactInputSingle',
  args: [{ poolKey: POOL, zeroForOne: true, exactAmount: amountIn, hookData: '0x' }],
});
const expected = result[0];
const minOut = (expected * (10_000n - slippageBps)) / 10_000n;

const commands = [
  cmd.v4Swap([
    v4.swapExactInSingle({ poolKey: POOL, zeroForOne: true, amountIn, amountOutMinimum: minOut }),
    v4.settleAll(ETH, amountIn),
    v4.take(RUSHR, DEAD, 0n), // the whole output, straight to 0x…dEaD
  ]),
];
const deadline = BigInt(Math.floor(Date.now() / 1000) + hours * 3600);
const data = encodeExecute(commands, deadline);
const to = TRADE_ADDRESSES.universalRouter;

const [balance, deadBefore] = await Promise.all([
  client.getBalance({ address: from }),
  client.readContract({ address: RUSHR, abi: erc20, functionName: 'balanceOf', args: [DEAD] }),
]);

// Simulate from the sender (its balance overridden, so the check works before the Safe is funded).
let simulated = 'ok';
try {
  await client.call({ account: from, to, data, value: amountIn, stateOverride: [{ address: from, balance: amountIn * 2n + parseEther('0.01') }] });
} catch (e) {
  simulated = `REVERTED: ${(e as Error).message.split('\n')[0]}`;
}

console.log(JSON.stringify({
  from,
  fromBalanceEth: formatEther(balance),
  enoughEth: balance >= amountIn,
  spendEth: formatEther(amountIn),
  expectedRushr: formatUnits(expected, 18),
  minRushr: formatUnits(minOut, 18),
  slippageBps: Number(slippageBps),
  deadline: new Date(Number(deadline) * 1000).toISOString(),
  steps: describeCommands(commands),
  burnedSoFar: formatUnits(deadBefore, 18),
  simulation: simulated,
  tx: { to, value: amountIn.toString(), data },
}, null, 2));
