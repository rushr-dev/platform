'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { parseEther, type Address, type Hex, type PublicClient } from 'viem';
import {
  autoSlippageBps,
  clearHolderCache,
  CURVE_GRADUATED_MESSAGE,
  DEFAULT_TRADE_CONFIG,
  curveGraduated,
  discoverPools,
  erc20Abi,
  explorerTxUrl,
  fetchApiPools,
  finalizePairLeg,
  pairHeldMessage,
  pairReceived,
  preparePairRetry,
  isFresh,
  probeTokenSafety,
  quickBuy,
  quickSell,
  resolveConfig,
  SendError,
  tradeFollowUpFee,
  TxPipeline,
  unwrapWethData,
  type ApiPoolRow,
  type PairLegs,
  type Pool,
  type QuickTrade,
  type SendResult,
  type TokenRiskInfo,
  type TokenSafety,
  type WalletCall,
} from '@rushr/trade';
import { API_URL, HOME_API_URL } from '@/lib/api';
import { auth, useAuth } from '@/lib/auth';
import { useMe } from '@/lib/members';
import { publicClient } from '@/lib/balances';
import { TRADE_CHAIN_ID } from '@/lib/trade-chain';
import { useSettings, type TradeSettings } from '@/lib/settings';
import { useRiskAck } from './risk-ack';
import { SHOW_RISK } from '@/lib/risk-labels';

/**
 * Quote → guardrails → silent send for one token (beta trading v0), built for speed:
 *
 * - Trades are PREBUILT: the current amount (token page) or the quick-buy amount (trenches, on hover)
 *   is quoted, guarded and simulated ahead of the click and refreshed every few seconds, so a click
 *   only signs and broadcasts.
 * - The embedded wallet only SIGNS (`auth.signTransaction`, Privy UI off). Nonce, fee cap and a
 *   generous gas limit come from a local cache (TxPipeline), so Privy makes no RPC calls, and the
 *   signed tx goes to the chain's RPC with eth_sendRawTransactionSync: one round trip to the receipt.
 * - The UI shows "Sending" on click, "Submitted" when the hash is final, then "Confirmed".
 *
 * One Privy setup: sign-in state and signing come from `lib/auth`. This module never imports
 * Privy. Settings (presets, slippage, per-trade cap) come from `lib/settings`. Nothing is signed by
 * Rushr's servers.
 *
 * Curve trades (PONS tokens still on their bonding curve) pay the Rushr fee as a second, plain
 * transfer to the treasury, signed the same way right after the trade confirms (the next nonce). It is
 * built from the trade's receipt, so a reverted trade pays nothing, and it never delays or fails the
 * trade in the UI: if it can't be sent, the ledger flags the trade `fee_missed`.
 *
 * Curves priced in another token (AMC priced in ANT) are two trades: ETH -> ANT on Uniswap, then ANT -> AMC
 * on the curve (sells the reverse). The second is rebuilt from what the first delivered (its receipt and the
 * wallet's ANT balance right after), so nothing is left over. If the second fails, the user holds the ANT:
 * `pairHeld` says how much, and `resumePair` either finishes the trade or swaps the ANT back to ETH.
 */

export const chainClient = publicClient as unknown as () => PublicClient;
const cfg = resolveConfig();
/** Quotes for signed-out visitors use an empty address (balance guards are skipped for it). */
const GUEST: Address = '0x0000000000000000000000000000000000000001';
/** Prebuilt trades are refreshed this often while warm (quotes stay valid for 10s). */
export const REFRESH_MS = 4_000;
const POOLS_TTL_MS = 20_000;
/** Stop background refresh after this long without any pointer/key activity on the page. */
const IDLE_STOP_MS = 60_000;

export interface TradeToken {
  address: Address;
  symbol: string;
  decimals: number;
  risk?: TokenRiskInfo['risk'];
  verdict?: string | null;
  createdAt?: string | null;
  mainPool?: `0x${string}` | null;
  createdBlock?: string | null;
  /** |5-minute price change| in %, if known: widens automatic slippage on volatile tokens. */
  priceChange5mPct?: number | null;
}

export type TradeStatus =
  | { kind: 'idle' }
  | { kind: 'quoting' }
  | { kind: 'sending'; step: number; total: number; label: string }
  | { kind: 'pending'; hash: Hex; step: number; total: number }
  | { kind: 'success'; hash: Hex; url: string; ms: number }
  | { kind: 'failed'; message: string; hash?: Hex; url?: string };

/** Per-trade stage timings (ms), kept on `window.__rushrTradeTimings` (last 20) and logged. */
export interface TradeTimings {
  side: 'buy' | 'sell';
  token: Address;
  /** The click found a fresh prebuilt trade (no quoting at click time). */
  prebuilt: boolean;
  /** Click → trade ready (0 when prebuilt). */
  readyMs: number;
  /** Waiting for nonce/fees (0 when cached). */
  prepMs: number;
  /** Privy signing round trip. */
  signMs: number;
  clickToSubmittedMs: number;
  /** Broadcast → receipt. */
  confirmMs: number;
  clickToConfirmedMs: number;
  via: 'sync' | 'poll';
  txs: number;
}

/**
 * `rushr:trade` window event, for optimistic UI elsewhere (positions, toasts): `submitting` on click,
 * `submitted` once the hash is final, then `confirmed` or `failed`.
 */
export interface TradeEventDetail {
  phase: 'submitting' | 'submitted' | 'confirmed' | 'failed';
  token: Address;
  symbol: string;
  decimals: number;
  side: 'buy' | 'sell';
  /** Buys: ETH wei in; sells: token amount in. */
  amountIn: string;
  /** Expected output (token amount on buys, ETH wei on sells). */
  expectedOut: string | null;
  wallet: Address;
  hash?: Hex;
  message?: string;
  timings?: TradeTimings;
}

function emit(detail: TradeEventDetail) {
  // A confirmed $RUSHR trade can change the wallet's holder tier: the next quote reads it fresh.
  if (detail.phase === 'confirmed' && detail.token.toLowerCase() === DEFAULT_TRADE_CONFIG.rushrToken.toLowerCase()) clearHolderCache(detail.wallet);
  try {
    window.dispatchEvent(new CustomEvent<TradeEventDetail>('rushr:trade', { detail }));
  } catch {
    /* no window */
  }
}

function logTimings(t: TradeTimings) {
  try {
    const w = window as unknown as { __rushrTradeTimings?: TradeTimings[] };
    (w.__rushrTradeTimings ??= []).push(t);
    if (w.__rushrTradeTimings.length > 20) w.__rushrTradeTimings.shift();
    console.info(
      `[rushr trade] ${t.side} ${t.prebuilt ? 'prebuilt' : 'cold'}: submitted ${t.clickToSubmittedMs.toFixed(0)}ms (ready ${t.readyMs.toFixed(0)} · prep ${t.prepMs.toFixed(0)} · sign ${t.signMs.toFixed(0)}), confirmed +${t.confirmMs.toFixed(0)}ms via ${t.via} = ${t.clickToConfirmedMs.toFixed(0)}ms, ${t.txs} tx`,
    );
  } catch {
    /* best effort */
  }
}

/**
 * Trade ledger (POST /v1/trades, Privy access token). Sent as soon as the swap hash is final;
 * the server derives trader, side, amounts and the treasury fee from the chain, and the referrer from
 * the member's signup attribution, so only the hash goes up. 404 tx_not_found right after broadcast is
 * retried once. Idempotent per hash. Errors are ignored: it never blocks or fails a trade.
 */
export async function recordTrade(txHash: Hex, extra: { feeTxHash?: Hex; curveTxHash?: Hex; pairRoute?: boolean } = {}): Promise<void> {
  try {
    const token = await auth.getAccessToken();
    if (!token) return;
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await fetch(`${HOME_API_URL}/v1/trades`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        // `feeTxHash`: the follow-up fee transfer of a curve trade (same endpoint, same trade). Pair trades:
        // `txHash` is the Universal Router leg (the fee), `curveTxHash` the curve leg.
        body: JSON.stringify({
          txHash, chainId: TRADE_CHAIN_ID, source: { kind: 'web' },
          ...(extra.feeTxHash ? { feeTxHash: extra.feeTxHash } : {}),
          ...(extra.curveTxHash ? { curveTxHash: extra.curveTxHash } : {}),
          ...(extra.pairRoute ? { pairRoute: true } : {}),
        }),
        keepalive: true,
      });
      const body = res.status === 404 ? await res.text().catch(() => '') : (await res.body?.cancel().catch(() => undefined), '');
      if (res.status === 404 && /tx_not_found/.test(body) && attempt === 0) {
        await new Promise((r) => setTimeout(r, 1_500));
        continue;
      }
      return;
    }
  } catch {
    /* best effort */
  }
}

function friendly(e: unknown): string {
  if (e instanceof SendError) return e.message;
  const m = String((e as { shortMessage?: string; message?: string })?.shortMessage ?? (e as Error)?.message ?? e);
  if (/user rejected|denied|cancel/i.test(m)) return 'Cancelled.';
  if (/insufficient funds/i.test(m)) return 'Not enough ETH for this trade and gas.';
  if (/still loading/i.test(m)) return 'Sign-in is still loading, try again in a moment.';
  return m.replace(/https?:\/\/\S+/g, '').slice(0, 180);
}

/**
 * Slippage from the user's settings: 'auto' (the planned default) → automatic 5–15% by token age,
 * volatility and impact, plus the measured tax; a number → exactly that fixed percentage.
 */
function slippageFor(s: TradeSettings, auto: number): number {
  const v = s.slippagePct as number | 'auto';
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 100) : auto;
}

// ---- shared caches (per page) ---------------------------------------------------------------------

const pipes = new Map<string, TxPipeline>();
/** One send pipeline per wallet: cached nonce/fees, sends serialized in nonce order. */
export function pipelineFor(wallet: Address): TxPipeline {
  const k = wallet.toLowerCase();
  let p = pipes.get(k);
  if (!p) pipes.set(k, (p = new TxPipeline(chainClient(), wallet)));
  return p;
}

type PoolSet = { pools: Pool[]; rows: ApiPoolRow[] | null };
const poolCache = new Map<string, { at: number; pools: Promise<PoolSet> }>();
function poolsFor(token: TradeToken, trader: Address): Promise<PoolSet> {
  const k = token.address.toLowerCase();
  const hit = poolCache.get(k);
  if (hit && Date.now() - hit.at < POOLS_TTL_MS) return hit.pools;
  const pools = (async () => {
    const apiPools = await fetchApiPools(token.address, { apiUrl: API_URL });
    const pools = await discoverPools(chainClient(), token.address, {
      mainPool: token.mainPool ?? null,
      createdBlock: token.createdBlock ? BigInt(token.createdBlock) : undefined,
      apiPools,
      quoteAsset: 'ETH',
      trader,
    });
    return { pools, rows: apiPools };
  })();
  pools.catch(() => poolCache.delete(k));
  poolCache.set(k, { at: Date.now(), pools });
  return pools;
}
function dropPools(token: Address) {
  poolCache.delete(token.toLowerCase());
}

const pairApiPools = (t: Address) => fetchApiPools(t, { apiUrl: API_URL });

/** Pair token left in the wallet by a pair trade that stopped between its two legs. */
export interface PairHeld {
  legs: PairLegs;
  amount: bigint;
  message: string;
  /** Hashes of the legs that landed: the swap (buys) or the curve trade (sells), for the trade ledger. */
  urHash: Hex | null;
  curveHash: Hex | null;
}

let lastActivity = Date.now();
if (typeof window !== 'undefined') {
  const bump = () => (lastActivity = Date.now());
  for (const ev of ['pointermove', 'pointerdown', 'keydown', 'scroll', 'focus'] as const) window.addEventListener(ev, bump, { passive: true });
}
const pageActive = () => typeof document !== 'undefined' && document.visibilityState === 'visible' && Date.now() - lastActivity < IDLE_STOP_MS;

const keyOf = (side: 'buy' | 'sell', amount: bigint) => `${side}:${amount}`;

// ---- hook -----------------------------------------------------------------------------------------

export function useQuickTrade(tokenArg: TradeToken) {
  // Callers often pass a fresh object each render: key everything on the fields, so `prepare`,
  // `warm` and `execute` keep their identity (safe in effect dependencies).
  const { address, symbol, decimals, risk: tokenRisk, verdict, createdAt, mainPool, createdBlock, priceChange5mPct } = tokenArg;
  const token = useMemo<TradeToken>(
    () => ({ address, symbol, decimals, risk: tokenRisk, verdict, createdAt, mainPool, createdBlock, priceChange5mPct }),
    [address, symbol, decimals, tokenRisk, verdict, createdAt, mainPool, createdBlock, priceChange5mPct],
  );
  const session = useAuth();
  const settings = useSettings();
  const [ack, setAck] = useRiskAck(token.address);
  const [trade, setTrade] = useState<QuickTrade | null>(null);
  const [status, setStatus] = useState<TradeStatus>({ kind: 'idle' });
  const [safety, setSafety] = useState<TokenSafety | null>(null);
  const [timings, setTimings] = useState<TradeTimings | null>(null);
  const [pairHeld, setPairHeld] = useState<PairHeld | null>(null);
  const safetyRef = useRef<TokenSafety | null>(null);
  const cache = useRef(new Map<string, QuickTrade>());
  const inflight = useRef(new Map<string, Promise<QuickTrade | null>>());
  const lastReq = useRef<{ side: 'buy' | 'sell'; amount: bigint } | null>(null);
  const sending = useRef(false);
  const wallet = (session.user?.wallet ?? undefined) as Address | undefined;
  const trader = wallet ?? GUEST;
  // The signed-in member's referral: quick trades charge the referred rate (10% off the fee), the rate the ledger
  // expects for this wallet. Kept in a ref so `build` keeps its identity; prebuilt trades are dropped when it changes.
  const me = useMe();
  const myReferral = me?.status === 'registered' ? (me.member.referral ?? null) : null;
  const referrerKey = myReferral?.referrer ?? '';
  const referralRef = useRef<{ referrer: Address; code: string } | null>(null);
  referralRef.current = myReferral ? { referrer: myReferral.referrer as Address, code: myReferral.code } : null;

  // Load the wallet SDK now (not after the idle delay) and warm nonce/fees for this wallet.
  useEffect(() => {
    auth.preload();
  }, []);
  useEffect(() => {
    if (wallet) void pipelineFor(wallet).warm().catch(() => undefined);
  }, [wallet]);

  useEffect(() => {
    setTrade(null);
    setSafety(null);
    safetyRef.current = null;
    setStatus({ kind: 'idle' });
    setPairHeld(null);
    cache.current.clear();
    inflight.current.clear();
  }, [token.address]);
  // Inputs to the guards changed: prebuilt trades are no longer valid.
  useEffect(() => {
    cache.current.clear();
  }, [settings, ack, trader, referrerKey]);

  const risk = useCallback(
    (probe: TokenSafety | null): TokenRiskInfo => ({
      // With risk labels hidden there is no high-risk "I understand" step either; honeypots stay blocked below.
      risk: SHOW_RISK ? (token.risk ?? null) : null,
      verdict: SHOW_RISK ? (token.verdict ?? null) : null,
      ageMinutes: token.createdAt ? (Date.now() - new Date(token.createdAt).getTime()) / 60_000 : null,
      priceChange5mPct: token.priceChange5mPct ?? null,
      honeypot: probe?.honeypot ?? false,
      buyTaxBps: probe?.buyTaxBps ?? null,
      sellTaxBps: probe?.sellTaxBps ?? null,
    }),
    [token],
  );

  /** Builds (or rebuilds) the trade for side/amount. `silent`: background refresh, no status change. */
  const build = useCallback(
    async (side: 'buy' | 'sell', amount: bigint, silent: boolean, probe: TokenSafety | null = safetyRef.current, rerouted = false): Promise<QuickTrade | null> => {
      const client = chainClient();
      const { pools, rows } = await poolsFor(token, trader);
      const r = risk(probe);
      const auto = autoSlippageBps({ side, ageMinutes: r.ageMinutes, priceChange5mPct: r.priceChange5mPct, taxBps: side === 'buy' ? r.buyTaxBps : r.sellTaxBps });
      const opts = {
        settings: { maxTradeWei: parseEther(String(settings.maxTradeEth)), slippageBps: slippageFor(settings, auto) },
        risk: r,
        acknowledgedHighRisk: ack,
        discover: { pools, apiPools: rows },
        simulate: trader !== GUEST,
        // Curves priced in another token: the ETH route to that token (pool keys from the Rushr API).
        pairApiPools: pairApiPools,
        // QHooks launch tokens trade through QHooks' fee router, Rushr as referrer (packages/trade/src/qhooks.ts).
        qhooks: true,
      };
      const referral = trader === GUEST ? null : referralRef.current;
      let t = side === 'buy'
        ? await quickBuy(client, { token: token.address, ethWei: amount, trader, referral }, opts)
        : await quickSell(client, { token: token.address, trader, amount, referral }, opts);
      // The bonding curve completed since the pools were read, or the token migrated after this page cached an
      // empty pool list (a graduated curve with no Uniswap pool yet): re-discover once, the new pool is there now.
      if (t.blockers.some((b) => b.code === 'CURVE_GRADUATED' || b.code === 'NO_ROUTE') && !rerouted) {
        dropPools(token.address);
        return build(side, amount, silent, probe, true);
      }
      if (trader === GUEST) t = { ...t, blockers: t.blockers.filter((b) => b.code !== 'INSUFFICIENT_ETH' && b.code !== 'INSUFFICIENT_TOKEN') };
      // Honeypot / tax probe once per token, on the first buy quote (one eth_simulateV1 call).
      if (side === 'buy' && t.quote && !probe) {
        const p = await probeTokenSafety(client, { ...t.quote, request: { ...t.quote.request, trader: GUEST } }, cfg).catch(() => null);
        if (p?.buyOk) {
          safetyRef.current = p;
          setSafety(p);
          if (p.honeypot || (p.buyTaxBps ?? 0) > 0 || (p.sellTaxBps ?? 0) > 0) return build(side, amount, silent, p);
        } else if (trader !== GUEST && t.quote.pool.venue !== 'pons-curve') {
          // Fail closed: if the buy→sell check could not run (RPC down, simulation error), don't let the buy
          // through as if it had passed. Nothing is cached, so the next background refresh tries again.
          // PONS curve tokens are exempt: the token is PONS's own factory contract and sells go back to the
          // curve, so a token-level honeypot isn't possible there (and the probe can't build curve trades).
          const blockers = [...t.blockers, { code: 'SAFETY_UNVERIFIED' as const, message: "Couldn't run the sell check for this token yet, so buying is paused. Retrying…" }];
          return { ...t, ok: false, blockers };
        }
      }
      return t;
    },
    [token, settings, ack, trader, risk],
  );

  /** Returns a fresh trade for side/amount: cached, the one being built, or a new build. */
  const get = useCallback(
    (side: 'buy' | 'sell', amount: bigint, silent: boolean): Promise<QuickTrade | null> => {
      const k = keyOf(side, amount);
      const hit = cache.current.get(k);
      if (hit && isFresh(hit, Date.now() + 1_000)) return Promise.resolve(hit);
      const running = inflight.current.get(k);
      if (running) return running;
      const p = build(side, amount, silent)
        .then((t) => {
          if (t) cache.current.set(k, t);
          return t;
        })
        .finally(() => inflight.current.delete(k));
      inflight.current.set(k, p);
      return p;
    },
    [build],
  );

  /** Foreground quote for the trade box / button (shows "quoting", sets `trade`). */
  const prepare = useCallback(
    async (side: 'buy' | 'sell', amount: bigint): Promise<QuickTrade | null> => {
      if (amount <= 0n) {
        lastReq.current = null;
        setTrade(null);
        return null;
      }
      lastReq.current = { side, amount };
      const k = keyOf(side, amount);
      const cached = cache.current.get(k);
      if (!cached || !isFresh(cached, Date.now() + 1_000)) setStatus((s) => (s.kind === 'idle' || s.kind === 'failed' || s.kind === 'quoting' ? { kind: 'quoting' } : s));
      try {
        const t = await get(side, amount, false);
        if (lastReq.current?.side === side && lastReq.current.amount === amount) {
          setTrade(t);
          setStatus((s) => (s.kind === 'quoting' ? { kind: 'idle' } : s));
        }
        return t;
      } catch (e) {
        setTrade(null);
        setStatus({ kind: 'failed', message: friendly(e) });
        return null;
      }
    },
    [get],
  );

  /** Background: keep side/amount prebuilt (refreshes every REFRESH_MS while the page is in use). */
  const warm = useCallback(
    (side: 'buy' | 'sell', amount: bigint) => {
      if (amount <= 0n || !pageActive() || sending.current) return;
      void get(side, amount, true)
        .then((t) => {
          if (t && lastReq.current?.side === side && lastReq.current.amount === amount) setTrade(t);
        })
        .catch(() => undefined);
      if (wallet) void pipelineFor(wallet).warm().catch(() => undefined);
    },
    [get, wallet],
  );

  /**
   * Sends side/amount (default: the last prepared one). Uses the prebuilt trade when fresh; otherwise
   * quotes first. Returns when confirmed or failed.
   */
  const execute = useCallback(
    async (req?: { side: 'buy' | 'sell'; amount: bigint }) => {
      if (!session.authenticated || !wallet) {
        auth.login();
        return;
      }
      const r = req ?? lastReq.current;
      if (!r || sending.current) return;
      sending.current = true;
      const click = performance.now();
      const k = keyOf(r.side, r.amount);
      const pre = cache.current.get(k);
      const prebuilt = !!pre && isFresh(pre);
      setStatus({ kind: 'sending', step: 1, total: 1, label: r.side === 'buy' ? 'buy' : 'sell' });
      const base = { token: token.address, symbol: token.symbol, decimals: token.decimals, side: r.side, amountIn: r.amount.toString(), wallet } as const;
      let t: QuickTrade | null = prebuilt ? pre! : null;
      let lastHash: Hex | undefined;
      /** Pair trades: pair token the first leg delivered (what the user holds if the second fails). */
      let held = 0n;
      try {
        if (!t) {
          cache.current.delete(k);
          t = await get(r.side, r.amount, false);
        }
        const ready = performance.now();
        if (!t || !t.ok) {
          if (t) setTrade(t);
          setStatus(t?.blockers[0] ? { kind: 'failed', message: t.blockers[0].message } : { kind: 'idle' });
          return;
        }
        setTrade(t);
        cache.current.delete(k); // one send per prebuilt trade
        emit({ ...base, phase: 'submitting', expectedOut: t.quote?.amountOut.toString() ?? null });
        const pipe = pipelineFor(wallet);
        const total = t.calls.length;
        let submittedAt = 0;
        let res: SendResult | null = null;
        let prepMs = 0;
        let signMs = 0;
        let confirmMs = 0;
        let swap: { hash: Hex; receipt: SendResult['receipt'] } | null = null;
        // Pair trades: the two legs' hashes (the ledger records the swap, with the curve leg attached).
        const legs = t.pairLegs;
        const calls = [...t.calls];
        let urHash: Hex | null = null;
        let curveHash: Hex | null = null;
        for (let i = 0; i < calls.length; i++) {
          const c = calls[i]!;
          const trading = c.label === 'swap' || c.label === 'curve swap';
          setStatus({ kind: 'sending', step: i + 1, total, label: trading ? r.side : c.label });
          try {
            res = await sendWithRetry(pipe, c, (hash) => {
              lastHash = hash;
              setStatus({ kind: 'pending', hash, step: i + 1, total });
              if (legs) {
                if (c.label === 'swap') {
                  urHash = hash;
                  void recordTrade(hash, curveHash ? { curveTxHash: curveHash } : { pairRoute: true });
                } else if (c.label === 'curve swap') {
                  curveHash = hash;
                  if (urHash) void recordTrade(urHash, { curveTxHash: hash });
                }
                if (i === legs.firstLeg) {
                  submittedAt = performance.now();
                  emit({ ...base, phase: 'submitted', hash, expectedOut: t!.quote?.amountOut.toString() ?? null });
                }
              } else if (c.label === 'swap') {
                submittedAt = performance.now();
                void recordTrade(hash);
                emit({ ...base, phase: 'submitted', hash, expectedOut: t!.quote?.amountOut.toString() ?? null });
              }
            });
          } catch (e) {
            if (legs && i === legs.secondLeg && held > 0n) throw new PairStopped(legs, held, friendly(e), urHash, curveHash);
            throw e;
          }
          prepMs += res.timings.prepMs;
          signMs += res.timings.signMs;
          confirmMs = res.timings.confirmMs;
          if (res.receipt.status !== 'success') {
            if (legs && i === legs.secondLeg && held > 0n) throw new PairStopped(legs, held, `${c.label === 'swap' ? 'The swap to ETH' : 'The curve trade'} reverted on-chain`, urHash, curveHash);
            throw new Error(`${c.label} reverted on-chain`);
          }
          if (c.label === 'swap') swap = { hash: res.hash, receipt: res.receipt };
          if (legs && i === legs.firstLeg) {
            // What actually arrived: the receipt, capped by the balance right after (stock tokens log scaled amounts).
            const after = await chainClient()
              .readContract({ address: legs.pairToken, abi: erc20Abi, functionName: 'balanceOf', args: [wallet], blockNumber: res.receipt.blockNumber })
              .catch(() => null);
            held = pairReceived(legs, res.receipt, after);
            const next = finalizePairLeg({ calls, pairLegs: legs }, res.receipt, { balanceAfter: after, deadlineSeconds: cfg.deadlineSeconds });
            if (next) calls[legs.secondLeg] = next;
          }
        }
        if (legs) setPairHeld(null);
        // Curve trades: the fee transfer, from the confirmed trade's receipt. Queued now so it takes the
        // next nonce (before any pre-approval below); it runs in the background.
        const feeCall = swap ? tradeFollowUpFee(t, swap.receipt) : null;
        if (swap && feeCall) void sendFollowUpFee(pipe, feeCall, swap.hash);
        // QHooks sells pay WETH: turn what the swap added back into ETH. If this step fails the sale still
        // stands and the WETH stays in the wallet (shown with the other balances), so it never fails the trade.
        if (swap && t.unwrapAfter) {
          const u = t.unwrapAfter;
          try {
            const after = await chainClient().readContract({ address: u.weth, abi: erc20Abi, functionName: 'balanceOf', args: [wallet], blockNumber: swap.receipt.blockNumber });
            const amount = after > u.before ? after - u.before : 0n;
            if (amount > 0n) {
              setStatus({ kind: 'sending', step: total + 1, total: total + 1, label: 'unwrap WETH' });
              await sendWithRetry(pipe, { label: 'unwrap WETH', chainId: TRADE_CHAIN_ID, to: u.weth, data: unwrapWethData(amount), value: 0n, gas: 80_000n }, () => undefined);
            }
          } catch (err) {
            console.warn('QHooks sell: unwrapping WETH failed; it stays in the wallet as WETH', err);
          }
        }
        const done = performance.now();
        const tm: TradeTimings = {
          side: r.side,
          token: token.address,
          prebuilt,
          readyMs: ready - click,
          prepMs,
          signMs,
          clickToSubmittedMs: submittedAt - click,
          confirmMs,
          clickToConfirmedMs: done - click,
          via: res!.timings.via,
          txs: total,
        };
        logTimings(tm);
        setTimings(tm);
        setStatus({ kind: 'success', hash: lastHash!, url: explorerTxUrl(lastHash!), ms: done - click });
        emit({ ...base, phase: 'confirmed', hash: lastHash, expectedOut: t.quote?.amountOut.toString() ?? null, timings: tm });
        // After a buy: approve the token for selling now, in the background, so the sell is one tx.
        if (r.side === 'buy' && t.sellApprovals.length) void preApprove(pipe, t.sellApprovals);
      } catch (e) {
        if (e instanceof PairStopped) {
          // Never a silent loss: the first leg landed, so the user now holds the pair token. Say so and keep it
          // actionable (retry the second leg, or swap the pair token back to ETH).
          const message = pairHeldMessage(e.legs, e.held);
          setPairHeld({ legs: e.legs, amount: e.held, message, urHash: e.urHash, curveHash: e.curveHash });
          setStatus({ kind: 'failed', message: `${e.reason}. ${message}`, hash: lastHash, url: lastHash ? explorerTxUrl(lastHash) : undefined });
          emit({ ...base, phase: 'failed', hash: lastHash, expectedOut: null, message });
          return;
        }
        // A curve trade that reverted because the curve graduated in the meantime: say so; the pools
        // cache is dropped below, so the next attempt routes to the new Uniswap pool.
        const pool = t?.quote?.pool;
        if (pool?.venue === 'pons-curve' && lastHash && (await curveGraduated(chainClient(), pool.curve))) e = new Error(CURVE_GRADUATED_MESSAGE);
        setStatus({ kind: 'failed', message: friendly(e), hash: lastHash, url: lastHash ? explorerTxUrl(lastHash) : undefined });
        emit({ ...base, phase: 'failed', hash: lastHash, expectedOut: null, message: friendly(e) });
      } finally {
        sending.current = false;
        // Balances and allowances changed: rebuild from fresh chain state.
        cache.current.clear();
        dropPools(token.address);
        if (lastReq.current) warm(lastReq.current.side, lastReq.current.amount);
      }
    },
    [session.authenticated, wallet, token, get, warm],
  );

  /**
   * After a pair trade stopped between its legs: 'finish' retries the second leg with the pair token held
   * (buys: into the curve; sells: to ETH with the fee), 'unwind' (buys) swaps it back to ETH with no Rushr fee.
   */
  const resumePair = useCallback(
    async (action: 'finish' | 'unwind') => {
      const h = pairHeld;
      if (!h || !wallet || sending.current) return;
      sending.current = true;
      const click = performance.now();
      let lastHash: Hex | undefined;
      try {
        setStatus({ kind: 'quoting' });
        const client = chainClient();
        // Never more than the wallet holds now (the user may have moved some).
        const bal = await client.readContract({ address: h.legs.pairToken, abi: erc20Abi, functionName: 'balanceOf', args: [wallet] }).catch(() => h.amount);
        const amount = bal < h.amount ? bal : h.amount;
        const r = await preparePairRetry(client, h.legs, amount, { action, pairApiPools });
        if (!r.ok || !r.call) {
          setStatus({ kind: 'failed', message: `${r.message ?? 'Could not build the retry'}. ${h.message}` });
          return;
        }
        const pipe = pipelineFor(wallet);
        setStatus({ kind: 'sending', step: 1, total: 1, label: action === 'unwind' ? 'sell' : h.legs.side });
        const res = await sendWithRetry(pipe, r.call, (hash) => {
          lastHash = hash;
          setStatus({ kind: 'pending', hash, step: 1, total: 1 });
          // Finishing completes the ledger's pair trade: a buy's curve leg joins its swap; a sell's swap is its fee leg.
          if (action === 'finish' && h.legs.side === 'buy' && h.urHash) void recordTrade(h.urHash, { curveTxHash: hash });
          if (action === 'finish' && h.legs.side === 'sell') void recordTrade(hash, h.curveHash ? { curveTxHash: h.curveHash } : { pairRoute: true });
        });
        if (res.receipt.status !== 'success') throw new Error('reverted on-chain');
        setPairHeld(null);
        setStatus({ kind: 'success', hash: res.hash, url: explorerTxUrl(res.hash), ms: performance.now() - click });
      } catch (e) {
        setStatus({ kind: 'failed', message: `${friendly(e)}. ${h.message}`, hash: lastHash, url: lastHash ? explorerTxUrl(lastHash) : undefined });
      } finally {
        sending.current = false;
        cache.current.clear();
        dropPools(token.address);
      }
    },
    [pairHeld, wallet, token.address],
  );
  const dismissPair = useCallback(() => setPairHeld(null), []);

  return { session, wallet, trade, status, prepare, warm, execute, ack, setAck, safety, settings, timings, pairHeld, resumePair, dismissPair };
}

/** A pair trade stopped after its first leg: the user holds `held` of the pair token. */
class PairStopped extends Error {
  constructor(
    readonly legs: PairLegs,
    readonly held: bigint,
    readonly reason: string,
    readonly urHash: Hex | null,
    readonly curveHash: Hex | null,
  ) {
    super(reason);
  }
}

/** Set when the wallet can't sign without sending: later trades use the wallet's own send directly. */
let signOnlyUnavailable = false;

/**
 * Fast path: sign only + our broadcast. One retry with a fresh nonce/fee cap if the chain moved under
 * us (a new signature, same trade). If the wallet can't return a signed transaction (nothing was
 * signed or broadcast), falls back to the wallet's own send for this and later trades.
 */
async function sendWithRetry(pipe: TxPipeline, call: WalletCall, onSubmitted: (h: Hex) => void): Promise<SendResult> {
  if (signOnlyUnavailable) return walletSend(pipe, call, onSubmitted);
  let signed = false;
  const sign = async (tx: Parameters<typeof auth.signTransaction>[0]) => {
    const raw = await auth.signTransaction(tx);
    signed = true;
    return raw;
  };
  try {
    return await pipe.send(call, sign, { onSubmitted });
  } catch (e) {
    if (e instanceof SendError && (e.code === 'NONCE' || e.code === 'FEE')) {
      await pipe.warm(true);
      return pipe.send(call, sign, { onSubmitted });
    }
    const userCancelled = /user rejected|denied|cancel/i.test(String((e as Error)?.message));
    const unsupported = (e instanceof SendError && e.code === 'UNSUPPORTED') || (!signed && !(e instanceof SendError) && !userCancelled);
    if (!unsupported) throw e;
    console.warn('[rushr trade] sign-only unavailable, using the wallet\'s own send:', friendly(e));
    signOnlyUnavailable = true;
    return walletSend(pipe, call, onSubmitted);
  }
}

/**
 * One wallet call (a withdrawal, say) through the same path as trades: the wallet signs, we broadcast through our
 * RPC (app/api/rpc, Alchemy) and wait for the receipt. Never the chain's public RPC.
 */
export function sendWalletCall(wallet: Address, call: WalletCall): Promise<SendResult> {
  return sendWithRetry(pipelineFor(wallet), call, () => undefined);
}

/** Sends a curve trade's fee transfer and tells the ledger its hash. Failures never surface as a failed trade. */
async function sendFollowUpFee(pipe: TxPipeline, call: WalletCall, tradeHash: Hex) {
  try {
    const r = await sendWithRetry(pipe, call, (hash) => void recordTrade(tradeHash, { feeTxHash: hash }));
    if (r.receipt.status !== 'success') console.warn('[rushr trade] fee transfer reverted:', r.hash);
  } catch (e) {
    console.warn('[rushr trade] fee transfer not sent:', friendly(e));
  }
}

/** The wallet signs and broadcasts (Privy fills nonce/fees itself); receipt polled every 150ms. */
async function walletSend(pipe: TxPipeline, call: WalletCall, onSubmitted: (h: Hex) => void): Promise<SendResult> {
  const t1 = performance.now();
  const hash = await auth.sendTransaction({ to: call.to, data: call.data, value: call.value, gas: call.gas });
  const t2 = performance.now();
  pipe.resetNonce();
  onSubmitted(hash);
  const receipt = await chainClient().waitForTransactionReceipt({ hash, pollingInterval: 150, timeout: 60_000 });
  return { hash, receipt, timings: { prepMs: 0, signMs: t2 - t1, confirmMs: performance.now() - t2, via: 'poll' } };
}

async function preApprove(pipe: TxPipeline, calls: WalletCall[]) {
  for (const c of calls) {
    try {
      const r = await sendWithRetry(pipe, c, () => undefined);
      if (r.receipt.status !== 'success') return;
    } catch (e) {
      console.warn('[rushr trade] pre-approval for selling skipped:', friendly(e));
      return; // the next sell includes whatever is still missing
    }
  }
}

/**
 * Keeps `side/amount` prebuilt while `enabled`: now, then every REFRESH_MS while the page is in use.
 * The token page uses it for the typed amount; trenches buttons while hovered.
 */
export function useKeepWarm(q: Pick<ReturnType<typeof useQuickTrade>, 'warm'>, side: 'buy' | 'sell', amount: bigint, enabled: boolean) {
  const { warm } = q;
  useEffect(() => {
    if (!enabled || amount <= 0n) return;
    warm(side, amount);
    const id = window.setInterval(() => warm(side, amount), REFRESH_MS);
    return () => window.clearInterval(id);
  }, [warm, side, amount, enabled]);
}
