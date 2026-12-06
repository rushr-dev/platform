'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { createPublicClient, erc20Abi, formatUnits, parseUnits, type Address, type PublicClient } from 'viem';
import { mainnet } from 'viem/chains';
import { ArrowDown, ArrowSquareOut, ArrowsDownUp, CheckCircle, Warning } from '@phosphor-icons/react';
import { elysiumChain, robinhoodChain } from '@rushr/trade';
import { auth } from '@/lib/auth';
import {
  BRIDGE_CHAINS,
  BridgeError,
  bridgeStatus,
  decimalsOf,
  quoteBridge,
  symbolOf,
  type BridgeAsset,
  type BridgeChain,
  type BridgeChainSlug,
  type BridgeQuote,
} from '@/lib/bridge';
import { rpcTransport } from '@/lib/rpc';
import { usd } from '@/lib/format';

const ORDER: BridgeChainSlug[] = ['ethereum', 'robinhood', 'elysium'];
/** Gas kept back on "Max" for a native bridge: plenty for one deposit on any of the three chains. */
const GAS_RESERVE: Record<BridgeChainSlug, bigint> = { ethereum: 15n * 10n ** 14n, robinhood: 2n * 10n ** 13n, elysium: 5n * 10n ** 15n };

const clients = new Map<BridgeChainSlug, PublicClient>();
function clientOf(slug: BridgeChainSlug): PublicClient {
  let c = clients.get(slug);
  if (!c) {
    const chain = slug === 'ethereum' ? mainnet : slug === 'elysium' ? elysiumChain : robinhoodChain;
    clients.set(slug, (c = createPublicClient({ chain, transport: rpcTransport(slug) }) as PublicClient));
  }
  return c;
}

async function balanceOf(chain: BridgeChain, asset: BridgeAsset, wallet: Address): Promise<bigint> {
  const c = clientOf(chain.slug);
  return asset === 'native'
    ? c.getBalance({ address: wallet })
    : c.readContract({ address: chain.stable.address, abi: erc20Abi, functionName: 'balanceOf', args: [wallet] });
}

type Step =
  | { kind: 'form' }
  | { kind: 'sending'; note: string }
  | { kind: 'bridging'; hash: `0x${string}`; requestId: string | null }
  | { kind: 'done'; hash: `0x${string}`; outHash: string | null }
  | { kind: 'failed'; message: string; hash?: `0x${string}` };

/**
 * Move funds between Ethereum, Robinhood Chain and Elysium from the Rushr wallet, through Relay (lib/bridge.ts):
 * ETH, HYPE and the chains' dollars (USDC, USDG). The same address receives on the other chain. No Rushr fee.
 */
export function BridgePanel({ wallet, defaultTo, onDone }: { wallet: Address; defaultTo?: BridgeChainSlug; onDone?: () => void }) {
  const [fromSlug, setFrom] = useState<BridgeChainSlug>(defaultTo === 'robinhood' ? 'ethereum' : 'robinhood');
  const [toSlug, setTo] = useState<BridgeChainSlug>(defaultTo ?? 'elysium');
  const [asset, setAsset] = useState<BridgeAsset>('native');
  const [amount, setAmount] = useState('');
  const [balance, setBalance] = useState<bigint | null>(null);
  const [quote, setQuote] = useState<BridgeQuote | null>(null);
  const [quoteErr, setQuoteErr] = useState<string | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [step, setStep] = useState<Step>({ kind: 'form' });
  const from = BRIDGE_CHAINS[fromSlug];
  const to = BRIDGE_CHAINS[toSlug];
  const decimals = decimalsOf(from, asset);

  const wei = useMemo(() => {
    try {
      return amount ? parseUnits(amount, decimals) : null;
    } catch {
      return null;
    }
  }, [amount, decimals]);

  // Source balance (re-read when the chain or asset changes, and after a bridge).
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    setBalance(null);
    balanceOf(from, asset, wallet).then((b) => live && setBalance(b), () => live && setBalance(null));
    return () => {
      live = false;
    };
  }, [from, asset, wallet, tick]);

  // Quote, debounced; a newer input cancels the older request.
  const ctl = useRef<AbortController | null>(null);
  useEffect(() => {
    setQuote(null);
    setQuoteErr(null);
    if (!wei || wei <= 0n || fromSlug === toSlug) return;
    const t = setTimeout(() => {
      ctl.current?.abort();
      const c = (ctl.current = new AbortController());
      setQuoting(true);
      quoteBridge({ from, to, assetIn: asset, assetOut: asset, amount: wei, wallet, signal: c.signal })
        .then((q) => !c.signal.aborted && setQuote(q))
        .catch((e) => !c.signal.aborted && setQuoteErr(e instanceof BridgeError ? e.message : 'Couldn’t get a quote. Try again.'))
        .finally(() => !c.signal.aborted && setQuoting(false));
    }, 450);
    return () => clearTimeout(t);
  }, [wei, from, to, asset, wallet, fromSlug, toSlug]);

  const flip = () => {
    setFrom(toSlug);
    setTo(fromSlug);
    setAmount('');
  };
  const pickFrom = (s: BridgeChainSlug) => {
    if (s === toSlug) setTo(fromSlug);
    setFrom(s);
    setAmount('');
  };
  const pickTo = (s: BridgeChainSlug) => {
    if (s === fromSlug) setFrom(toSlug);
    setTo(s);
  };
  const max = () => {
    if (balance == null) return;
    const left = asset === 'native' ? balance - GAS_RESERVE[fromSlug] : balance;
    setAmount(left > 0n ? formatUnits(left, decimals) : '0');
  };

  const over = wei != null && balance != null && wei > balance;
  const canBridge = !!quote && !over && step.kind === 'form';

  const bridge = async () => {
    if (!quote) return;
    let hash: `0x${string}` | undefined;
    try {
      for (const tx of quote.txs) {
        setStep({ kind: 'sending', note: tx.kind === 'approve' ? `Approving ${symbolOf(from, asset)}…` : 'Sending…' });
        hash = await auth.sendTransaction({ chainId: tx.chainId, to: tx.to, data: tx.data, value: tx.value, gas: tx.gas ?? undefined });
        const r = await clientOf(fromSlug).waitForTransactionReceipt({ hash, pollingInterval: 1_000, timeout: 180_000 });
        if (r.status !== 'success') throw new Error('The transaction reverted on-chain. Nothing was bridged.');
      }
      setStep({ kind: 'bridging', hash: hash!, requestId: quote.requestId });
      // Relay pays out on the other chain within seconds; poll its status (up to ~3 minutes).
      for (let i = 0; i < 90 && quote.requestId; i++) {
        const s = await bridgeStatus(quote.requestId);
        if (s.status === 'success') return finish(hash!, s.txHashes.at(-1) ?? null);
        if (s.status === 'failure' || s.status === 'refund')
          return setStep({ kind: 'failed', hash, message: s.status === 'refund' ? 'Relay refunded the deposit to your wallet.' : 'Relay couldn’t complete the bridge. Check your wallet; funds are refunded if it failed.' });
        await new Promise((r) => setTimeout(r, 2_000));
      }
      finish(hash!, null);
    } catch (e) {
      setStep({ kind: 'failed', hash, message: (e as Error).message || 'Bridging failed.' });
    }
  };
  const finish = (hash: `0x${string}`, outHash: string | null) => {
    setStep({ kind: 'done', hash, outHash });
    setTick((t) => t + 1);
    onDone?.();
  };

  if (step.kind === 'done' || step.kind === 'bridging')
    return (
      <div className="py-2 text-center">
        {step.kind === 'done' ? <CheckCircle size={36} weight="fill" className="mx-auto text-go" /> : <span className="mx-auto block size-9 animate-spin rounded-full border-2 border-white/15 border-t-brand" />}
        <p className="mt-2 text-sm font-semibold">{step.kind === 'done' ? `Arrived on ${to.name}` : `Bridging to ${to.name}…`}</p>
        <p className="mt-1 text-xs text-muted">
          {quote?.amountOutFormatted ? `${Number(quote.amountOutFormatted).toPrecision(6)} ${symbolOf(to, asset)}` : ''} to your Rushr wallet, same address.
        </p>
        <div className="mt-3 flex justify-center gap-4 text-xs">
          <a href={`${from.explorer}/tx/${step.hash}`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-muted hover:text-ink">
            Deposit on {from.name} <ArrowSquareOut size={12} />
          </a>
          {step.kind === 'done' && step.outHash && (
            <a href={`${to.explorer}/tx/${step.outHash}`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-muted hover:text-ink">
              Payout on {to.name} <ArrowSquareOut size={12} />
            </a>
          )}
        </div>
        {step.kind === 'done' && (
          <button type="button" onClick={() => { setStep({ kind: 'form' }); setAmount(''); }} className="mt-4 rounded-xl border border-white/[0.1] px-4 py-2 text-sm hover:border-white/25">
            Bridge more
          </button>
        )}
      </div>
    );

  return (
    <div>
      <ChainBox label="From" chain={from} onPick={pickFrom} exclude={null}>
        <div className="mt-2 flex items-center gap-2">
          <input
            inputMode="decimal"
            value={amount}
            onChange={(e) => setAmount(e.target.value.replace(',', '.').replace(/[^0-9.]/g, ''))}
            placeholder="0.0"
            className="min-w-0 flex-1 bg-transparent font-mono text-2xl outline-none placeholder:text-muted/50"
          />
          <div className="flex rounded-lg bg-white/[0.05] p-0.5 text-xs font-semibold">
            {(['native', 'stable'] as const).map((a) => (
              <button key={a} type="button" onClick={() => { setAsset(a); setAmount(''); }} className={`rounded-md px-2 py-1 ${asset === a ? 'bg-white/[0.12] text-ink' : 'text-muted'}`}>
                {symbolOf(from, a)}
              </button>
            ))}
          </div>
        </div>
        <div className="mt-1 flex items-center justify-between text-[11px] text-muted">
          <span>Balance: {balance == null ? '…' : `${Number(formatUnits(balance, decimals)).toLocaleString('en-US', { maximumFractionDigits: asset === 'native' ? 5 : 2 })} ${symbolOf(from, asset)}`}</span>
          <button type="button" onClick={max} className="font-semibold text-brand hover:brightness-110">Max</button>
        </div>
      </ChainBox>

      <div className="relative z-10 -my-2 flex justify-center">
        <button type="button" onClick={flip} aria-label="Swap direction" className="rounded-full border border-white/[0.1] bg-surface p-1.5 text-muted hover:text-ink">
          <ArrowsDownUp size={14} />
        </button>
      </div>

      <ChainBox label="To" chain={to} onPick={pickTo} exclude={null}>
        <div className="mt-2 font-mono text-2xl text-ink/90">
          {quoting ? <span className="text-muted">…</span> : quote ? `${Number(quote.amountOutFormatted).toPrecision(6)}` : <span className="text-muted/50">0.0</span>}
          <span className="ml-2 font-sans text-sm text-muted">{symbolOf(to, asset)}</span>
        </div>
        <div className="mt-1 text-[11px] text-muted">To your Rushr wallet on {to.name} (same address)</div>
      </ChainBox>

      <div className="mt-3 min-h-[40px] space-y-1 text-xs text-muted">
        {quote && (
          <>
            <Line k="You receive" v={`${quote.amountOutUsd != null ? usd(quote.amountOutUsd) : '–'} · about ${quote.seconds ?? 5}s`} />
            <Line k="Relay fees" v={quote.feesUsd != null ? usd(quote.feesUsd) : '–'} />
            <Line k="Rushr fee" v="Free" />
          </>
        )}
        {quoteErr && <p className="text-risk-high">{quoteErr}</p>}
        {over && <p className="text-risk-high">More than your {symbolOf(from, asset)} balance on {from.name}.</p>}
        {step.kind === 'failed' && (
          <p className="flex items-start gap-1.5 text-risk-high">
            <Warning size={13} weight="fill" className="mt-px shrink-0" /> {step.message}
          </p>
        )}
      </div>

      <button
        type="button"
        disabled={!canBridge}
        onClick={() => void bridge()}
        className="mt-3 flex w-full items-center justify-center gap-2 rounded-xl bg-brand py-3 text-sm font-semibold text-bg hover:brightness-110 disabled:opacity-40"
      >
        {step.kind === 'sending' ? step.note : <>Bridge to {to.name} <ArrowDown size={14} weight="bold" className="-rotate-90" /></>}
      </button>
      <p className="mt-2 text-center text-[11px] leading-relaxed text-muted">
        Through Relay. Your Rushr wallet signs; Rushr never holds your funds. {fromSlug === 'ethereum' && 'Ethereum gas is paid in ETH from the same wallet.'}
      </p>
    </div>
  );
}

function ChainBox({ label, chain, onPick, children }: { label: string; chain: BridgeChain; onPick: (s: BridgeChainSlug) => void; exclude: null; children: React.ReactNode }) {
  return (
    <div className="rounded-xl border border-white/[0.06] bg-bg p-3">
      <div className="flex items-center justify-between">
        <span className="text-[11px] text-muted">{label}</span>
        <select
          value={chain.slug}
          onChange={(e) => onPick(e.target.value as BridgeChainSlug)}
          aria-label={`${label} network`}
          className="rounded-lg border border-white/[0.08] bg-surface px-2 py-1 text-xs font-semibold text-ink outline-none"
        >
          {ORDER.map((s) => (
            <option key={s} value={s}>
              {BRIDGE_CHAINS[s].name}
            </option>
          ))}
        </select>
      </div>
      {children}
    </div>
  );
}

function Line({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex justify-between">
      <span>{k}</span>
      <span className="font-mono text-ink/80">{v}</span>
    </div>
  );
}
