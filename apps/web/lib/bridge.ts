'use client';

import { decodeFunctionData, erc20Abi, getAddress, isAddressEqual, type Address, type Hex } from 'viem';

/**
 * Bridge between Ethereum, Robinhood Chain and Elysium through Relay (relay.link), from the member's own Rushr
 * wallet (the same address on every EVM chain). Rushr takes no fee; Relay's own fee is in the quote. Non-custodial:
 * the wallet signs Relay's deposit transaction, and Relay's solver pays out on the other chain within seconds.
 *
 * Relay's API is a third party, so its transactions are checked before anything is signed (`checkSteps`): right
 * chain and sender, only Relay's own contracts (same deterministic addresses on all three chains, checked on-chain
 * 2026-12-06), the exact amount shown, and token approvals capped to that amount. The payout goes to the member's
 * own address (`recipient` is always the wallet).
 */

export const RELAY_API = 'https://api.relay.link';

export type BridgeChainSlug = 'ethereum' | 'robinhood' | 'elysium';
export type BridgeAsset = 'native' | 'stable';

export interface BridgeChain {
  slug: BridgeChainSlug;
  id: number;
  name: string;
  native: { symbol: string; decimals: 18 };
  stable: { symbol: string; address: Address; decimals: 6 };
  explorer: string;
}

const NATIVE: Address = '0x0000000000000000000000000000000000000000';

export const BRIDGE_CHAINS: Record<BridgeChainSlug, BridgeChain> = {
  ethereum: {
    slug: 'ethereum',
    id: 1,
    name: 'Ethereum',
    native: { symbol: 'ETH', decimals: 18 },
    stable: { symbol: 'USDC', address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', decimals: 6 },
    explorer: 'https://etherscan.io',
  },
  robinhood: {
    slug: 'robinhood',
    id: 4663,
    name: 'Robinhood Chain',
    native: { symbol: 'ETH', decimals: 18 },
    stable: { symbol: 'USDG', address: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', decimals: 6 },
    explorer: 'https://robinhoodchain.blockscout.com',
  },
  elysium: {
    slug: 'elysium',
    id: 99901,
    name: 'Elysium',
    native: { symbol: 'HYPE', decimals: 18 },
    stable: { symbol: 'USDC', address: '0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65', decimals: 6 },
    explorer: 'https://elysium.kinetiq.xyz/explorer',
  },
};

/**
 * Relay's contracts a bridge transaction may call or approve: the depository, the ERC-20 router and the approval
 * proxy (v3.2), the same addresses and code on Ethereum, Robinhood Chain and Elysium.
 */
export const RELAY_CONTRACTS: readonly Address[] = [
  '0x4cd00e387622c35bddb9b4c962c136462338bc31',
  '0x0729e2a4716d9f7dd17858d5d504426d228697f7',
  '0x5567954cd026cebfe486062cb75848e0f1c12e58',
];

export const currencyOf = (c: BridgeChain, a: BridgeAsset): Address => (a === 'native' ? NATIVE : c.stable.address);
export const symbolOf = (c: BridgeChain, a: BridgeAsset) => (a === 'native' ? c.native.symbol : c.stable.symbol);
export const decimalsOf = (c: BridgeChain, a: BridgeAsset) => (a === 'native' ? 18 : 6);

export interface BridgeTx {
  kind: 'approve' | 'deposit';
  chainId: number;
  to: Address;
  data: Hex;
  value: bigint;
  gas: bigint | null;
}

export interface BridgeQuote {
  requestId: string | null;
  amountIn: bigint;
  amountOut: bigint;
  amountOutFormatted: string;
  amountInUsd: number | null;
  amountOutUsd: number | null;
  /** Relay's fees in USD (gas on the other side, relayer). Rushr adds none. */
  feesUsd: number | null;
  seconds: number | null;
  txs: BridgeTx[];
}

export class BridgeError extends Error {}

interface RelayStep {
  id: string;
  requestId?: string;
  items?: { data?: { from?: string; to?: string; data?: string; value?: string; chainId?: number; gas?: string } }[];
}

/**
 * Relay's quote for moving `amount` (smallest units) of an asset from one chain to another, paid out to `wallet` on
 * the destination. The transactions are checked (`checkSteps`) before they're returned.
 */
export async function quoteBridge(o: {
  from: BridgeChain;
  to: BridgeChain;
  assetIn: BridgeAsset;
  assetOut: BridgeAsset;
  amount: bigint;
  wallet: Address;
  signal?: AbortSignal;
}): Promise<BridgeQuote> {
  const r = await fetch(`${RELAY_API}/quote`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal: o.signal,
    body: JSON.stringify({
      user: o.wallet,
      recipient: o.wallet,
      originChainId: o.from.id,
      destinationChainId: o.to.id,
      originCurrency: currencyOf(o.from, o.assetIn),
      destinationCurrency: currencyOf(o.to, o.assetOut),
      amount: o.amount.toString(),
      tradeType: 'EXACT_INPUT',
    }),
  });
  const b = (await r.json().catch(() => null)) as {
    message?: string;
    steps?: RelayStep[];
    details?: {
      currencyIn?: { amount?: string; amountUsd?: string };
      currencyOut?: { amount?: string; amountFormatted?: string; amountUsd?: string };
      timeEstimate?: number;
    };
    fees?: Record<string, { amountUsd?: string } | undefined>;
  } | null;
  if (!r.ok || !b?.steps) throw new BridgeError(b?.message ?? 'No route for this amount right now.');
  const txs = checkSteps(b.steps, { chainId: o.from.id, wallet: o.wallet, token: currencyOf(o.from, o.assetIn), amount: o.amount });
  const num = (v?: string) => (v == null || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null);
  const fees = Object.values(b.fees ?? {}).reduce<number | null>((sum, f) => (sum == null ? null : num(f?.amountUsd) == null ? sum : sum + num(f!.amountUsd)!), 0);
  const out = BigInt(b.details?.currencyOut?.amount ?? '0');
  if (out <= 0n) throw new BridgeError('That amount is too small to bridge after fees.');
  return {
    requestId: b.steps.find((s) => s.requestId)?.requestId ?? null,
    amountIn: o.amount,
    amountOut: out,
    amountOutFormatted: b.details?.currencyOut?.amountFormatted ?? '',
    amountInUsd: num(b.details?.currencyIn?.amountUsd),
    amountOutUsd: num(b.details?.currencyOut?.amountUsd),
    feesUsd: fees,
    seconds: b.details?.timeEstimate ?? null,
    txs,
  };
}

const isRelay = (a: string) => RELAY_CONTRACTS.some((c) => isAddressEqual(c, a as Address));

/**
 * Turns Relay's steps into transactions to sign, refusing anything that isn't exactly what the member asked for:
 * - every transaction is on the source chain and sent from the member's wallet;
 * - an approval is on the input token only, to a Relay contract, for at most the amount;
 * - the deposit goes to a Relay contract, carrying exactly the amount when the input is native (else no value).
 */
export function checkSteps(steps: RelayStep[], want: { chainId: number; wallet: Address; token: Address; amount: bigint }): BridgeTx[] {
  const native = want.token === NATIVE;
  const out: BridgeTx[] = [];
  for (const s of steps) {
    for (const it of s.items ?? []) {
      const d = it.data;
      if (!d?.to || !d.data) throw new BridgeError('Relay returned an incomplete transaction.');
      if (d.chainId !== want.chainId) throw new BridgeError('Relay returned a transaction on another chain.');
      if (d.from && !isAddressEqual(d.from as Address, want.wallet)) throw new BridgeError('Relay returned a transaction from another wallet.');
      const value = BigInt(d.value ?? '0');
      const tx = { chainId: d.chainId, to: getAddress(d.to), data: d.data as Hex, value, gas: d.gas ? BigInt(d.gas) : null };
      if (s.id === 'approve') {
        if (native || !isAddressEqual(tx.to, want.token)) throw new BridgeError('Relay asked to approve the wrong token.');
        const call = decodeFunctionData({ abi: erc20Abi, data: tx.data });
        if (call.functionName !== 'approve') throw new BridgeError('Relay returned an unexpected token call.');
        const [spender, amount] = call.args as [Address, bigint];
        if (!isRelay(spender) || amount > want.amount || value !== 0n) throw new BridgeError('Relay asked for an approval Rushr won’t sign.');
        out.push({ kind: 'approve', ...tx });
      } else if (s.id === 'deposit') {
        if (!isRelay(tx.to)) throw new BridgeError('Relay returned a deposit to an unknown contract.');
        if (value !== (native ? want.amount : 0n)) throw new BridgeError('Relay returned a deposit for a different amount.');
        out.push({ kind: 'deposit', ...tx });
      } else {
        throw new BridgeError(`Relay returned a step Rushr doesn't support (${s.id}).`);
      }
    }
  }
  if (!out.some((t) => t.kind === 'deposit')) throw new BridgeError('Relay returned no deposit transaction.');
  return out;
}

export type BridgeStatus = 'pending' | 'success' | 'failure' | 'refund' | 'unknown';

/** Relay's status for a bridge request (poll until success, failure or refund). */
export async function bridgeStatus(requestId: string): Promise<{ status: BridgeStatus; txHashes: string[] }> {
  const r = await fetch(`${RELAY_API}/intents/status/v3?requestId=${encodeURIComponent(requestId)}`).catch(() => null);
  if (!r?.ok) {
    await r?.body?.cancel().catch(() => undefined);
    return { status: 'unknown', txHashes: [] };
  }
  const b = (await r.json().catch(() => null)) as { status?: string; txHashes?: string[] } | null;
  // v3 statuses: waiting / pending / submitted (in flight), success, failure, refund; anything else reads as pending.
  const s = b?.status ?? 'unknown';
  const status: BridgeStatus = s === 'success' ? 'success' : s === 'failure' ? 'failure' : s === 'refund' ? 'refund' : 'pending';
  return { status, txHashes: b?.txHashes ?? [] };
}
