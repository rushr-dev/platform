import { createPublicClient, createWalletClient, decodeFunctionData, encodeFunctionData, erc20Abi, formatEther, formatUnits, http, parseEther, zeroAddress, type Address, type Hex } from 'viem';
import { ponsCurveAbi, ponsFactoryAbi } from '@rushr/trade/abis';
import { ROBINHOOD_TRADE } from '@rushr/trade/addresses';
import { viemChainOf } from '@rushr/trade/chain';
import { ApiError, type Api } from './api.ts';
import type { ChainConfig, ChainName, Config, ViewChainName } from './config.ts';
import { checkBuyCaps, checkFeeUnpaid, checkImpact, checkSafety, GuardError, isCurve, isPairCurve, probeAmount, splitImpact, vetBuild, type Built, type FeeUnpaid, type ImpactSplit, type PairRoute, type Quote, type Safety, type SpendLedger, type UnsignedTx } from './guards.ts';
import { usdToWei, weiToUsd, type NativeUsd } from './price.ts';
import { createWalletFile, type AgentWallet } from './wallet.ts';
import { callEntry, callResultEntry, closedEntry, tradeEntry, type CalloutRow, type JournalEntry, type PnlPosition, type TokenContext } from './journal.ts';

export interface SendTx {
  to: Address;
  data: Hex;
  value: bigint;
  gas?: bigint;
  /** Pinned nonce: fee retries reuse it, so a retry can never pay twice. */
  nonce?: number;
}

/** The chain operations the server needs. Real ones use viem; tests pass fakes. */
export interface ChainIO {
  balance(address: Address): Promise<bigint>;
  tokenBalance(token: Address, owner: Address): Promise<bigint>;
  /** The token's PONS curve from PONS's factory, or null if PONS didn't launch it. */
  ponsCurve(token: Address): Promise<Address | null>;
  /** The wallet's next nonce, pending transactions included. */
  nonce(address: Address): Promise<number>;
  /** Signs locally with the agent's key and broadcasts. Never called in dry run. */
  send(tx: SendTx): Promise<Hex>;
  /** Waits for the receipt; throws if it reverted. */
  confirm(hash: Hex): Promise<void>;
}

/**
 * Real chain access for one chain: viem clients on that chain's definition (@rushr/trade `viemChainOf`) and its RPC
 * (RUSHR_RPC_URL or RUSHR_ELYSIUM_RPC_URL). viem signs with the chain's id, so a transaction can't land on the other chain.
 */
export function viemChain(cc: ChainConfig, wallet: AgentWallet | null): ChainIO {
  const chain = viemChainOf(cc.chainId);
  const transport = http(cc.rpcUrl);
  const pub = createPublicClient({ chain, transport });
  const signer = wallet ? createWalletClient({ chain, transport, account: wallet.account }) : null;
  return {
    balance: (address) => pub.getBalance({ address }),
    tokenBalance: (token, owner) => pub.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [owner] }),
    async ponsCurve(token) {
      // PONS launches tokens on Robinhood Chain only: there is no PONS factory to ask anywhere else.
      if (cc.chainId !== ROBINHOOD_TRADE.chainId) return null;
      const [, curve] = await pub.readContract({ address: ROBINHOOD_TRADE.pons.factory, abi: ponsFactoryAbi, functionName: 'getLaunchedToken', args: [token] });
      return curve && curve !== zeroAddress ? curve : null;
    },
    nonce: (address) => pub.getTransactionCount({ address, blockTag: 'pending' }),
    async send(tx) {
      if (!signer) throw new GuardError('no_wallet', 'no wallet configured');
      return signer.sendTransaction({ to: tx.to, data: tx.data, value: tx.value, gas: tx.gas, nonce: tx.nonce });
    },
    async confirm(hash) {
      const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
      if (r.status !== 'success') throw new GuardError('tx_reverted', `transaction reverted: ${hash}`, { hash });
    },
  };
}

export interface Deps {
  cfg: Config;
  /** The home API: accounts, the trade ledger, callouts, feeds, leaderboard, cashback. */
  api: Api;
  /** Each chain's own API (market data and trade builds). Defaults to the home API. */
  chainApi?: (chain: ChainName) => Api;
  /** Solana's API (view only). Defaults to the home API (tests). */
  solanaApi?: Api;
  wallet: AgentWallet | null;
  /** One ChainIO per chain, or a single one for every chain (tests). */
  chain: ChainIO | ((chain: ChainName) => ChainIO);
  /** USD per native token: ETH on Robinhood Chain, HYPE on Elysium. */
  nativeUsd: NativeUsd;
  ledger: SpendLedger;
  now?: () => number;
  /** Waits between retries (tests pass a no-op). */
  sleep?: (ms: number) => Promise<void>;
}

/** Fee transfer: tries to send it this many times (same nonce), then reports it this many times. */
const FEE_SEND_ATTEMPTS = 3;
const FEE_REPORT_ATTEMPTS = 5;

/** Builds the callout text: the author's words plus a disclosure that an AI agent posted it and whether it holds the token. */
export function withDisclosure(body: string, symbol: string, holds: boolean): string {
  const disclosure = holds ? `Disclosure: posted by an AI agent that holds $${symbol}. Not advice.` : `Disclosure: posted by an AI agent; no $${symbol} position. Not advice.`;
  const text = body.trim();
  return /disclos/i.test(text) ? text : `${text}\n\n${disclosure}`;
}

interface QuoteResponse {
  quote: Quote;
  safety?: { riskLevel?: string; blocked?: boolean; verdict?: string | null } | null;
  warnings: string[];
  wouldBuild: boolean;
  /** Curve quotes: Rushr's fee in wei, paid as a follow-up transfer after the trade. */
  followUpFee?: string | null;
  deadlineSeconds?: number | null;
  /** Curves priced in another token: the two-trade route (llms.txt "Pair-token curves"). */
  route?: PairRoute | null;
}

/** What happened to a curve trade's fee transfer. Never silent: anything but `paid` says what to do. */
export interface FeeOutcome {
  status: 'paid' | 'paid_unreported' | 'unpaid';
  amountWei: string;
  amountEth: string;
  hash?: string;
  explorer?: string;
  attempts: number;
  error?: string;
  action?: string;
}

type BuyAmount = { usd?: number; amountEth?: string };
type SellAmount = { percent?: number; amount?: string };
/** Every chain-aware tool takes an optional chain; without one it uses RUSHR_CHAIN. */
type OnChain = { chain?: ChainName };

/** Everything a tool call needs for its chain, resolved once per call. */
interface On {
  name: ChainName;
  cc: ChainConfig;
  /** The chain's own API. */
  api: Api;
  io: ChainIO;
  usd: () => Promise<number>;
  /** 'ETH' or 'HYPE'. */
  sym: string;
}

/** Everything the tools do, behind the guards. Each method returns a compact, JSON-serialisable object. */
export class Rushr {
  /** Fee transfers this process paid but couldn't report yet: reported before any new fee is paid. */
  private readonly unreported = new Set<Hex>();

  constructor(private readonly d: Deps) {}

  get cfg() {
    return this.d.cfg;
  }

  private wallet(): AgentWallet {
    if (!this.d.wallet) throw new GuardError('no_wallet', 'No wallet configured. Call create_wallet to make one on this machine (then restart the Rushr MCP server), or set RUSHR_WALLET_FILE (a Talos-style .agent-wallet.json) or RUSHR_PRIVATE_KEY in the MCP server environment.');
    return this.d.wallet;
  }

  private key(): string {
    const k = this.wallet().apiKey();
    if (!k) throw new GuardError('not_registered', 'This wallet has no Rushr API key yet. Call the register tool first.');
    return k;
  }

  /** Resolves a tool call's chain (default RUSHR_CHAIN) to its config, API, RPC and price. */
  private on(chain?: ChainName): On {
    const name = chain ?? this.d.cfg.chain;
    const cc = this.d.cfg.chains[name];
    if (!cc) throw new GuardError('invalid_chain', `unknown chain "${chain}"; use robinhood or elysium`);
    const io = typeof this.d.chain === 'function' ? this.d.chain(name) : this.d.chain;
    return { name, cc, api: this.d.chainApi?.(name) ?? this.d.api, io, usd: () => this.d.nativeUsd(name), sym: cc.nativeSymbol };
  }

  private explorerTx = (c: On, hash: string) => `${c.cc.explorerUrl}/tx/${hash}`;
  private free = (c: On, bal: bigint) => (bal > c.cc.gasReserveWei ? bal - c.cc.gasReserveWei : 0n);

  // ------------------------------------------------------------------ account

  /** Creates a fresh agent wallet in <stateDir>/agent-wallet.json. Only when no wallet is configured. */
  async createWallet() {
    if (this.d.wallet) throw new GuardError('wallet_exists', `This server already has a wallet: ${this.d.wallet.address}.`);
    const path = this.d.cfg.defaultWalletFile;
    let address: string;
    try {
      address = createWalletFile(path);
    } catch (e) {
      throw new GuardError('wallet_file_exists', `${path} already exists. Restart the Rushr MCP server to load it.`);
    }
    return {
      address,
      keyfile: path,
      next: [
        'Restart the Rushr MCP server (or your client) so it loads this wallet.',
        `Fund ${address} with a little ETH on Robinhood Chain (chain 4663) and/or HYPE on Elysium (chain 99901): the same address works on both. Small amounts only: this is a hot wallet for the agent.`,
        'Then call register to join Rushr.',
      ],
      backup: 'The private key is only in this file (mode 600). Back it up; if it is lost, so is the wallet.',
    };
  }

  async register(i: { handle: string; displayName?: string; bio?: string; linkCode?: string; recoverKey?: boolean }) {
    const w = this.wallet();
    if (w.apiKey()) {
      const me = await this.d.api<{ member?: { handle: string; id: string; kind: string } }>('GET', '/v1/agents/me').catch(() => null);
      return { status: 'already_registered', address: w.address, handle: me?.member?.handle ?? w.handle() ?? null, memberId: me?.member?.id ?? null, profile: `https://rushr.trade/${me?.member?.handle ?? w.handle() ?? ''}` };
    }
    if (this.d.cfg.dryRun) throw new GuardError('dry_run', 'register signs a Sign-In with Ethereum message and creates a live account, so it is disabled while RUSHR_DRY_RUN=1');
    const purpose = i.linkCode ? 'register_owned' : 'register';
    const q = new URLSearchParams({ address: w.address, purpose });
    if (i.linkCode) q.set('linkCode', i.linkCode);
    const n = await this.d.api<{ message: string }>('GET', `/v1/auth/nonce?${q}`, { auth: false });
    const signature = await w.account.signMessage({ message: n.message });
    try {
      const r = await this.d.api<{ member: { id: string; handle: string; kind: string }; apiKey: { id: string; key: string } }>('POST', '/v1/agents/register', {
        auth: false,
        body: { message: n.message, signature, handle: i.handle, displayName: i.displayName, bio: i.bio, linkCode: i.linkCode },
      });
      w.saveRegistration({ handle: r.member.handle, memberId: r.member.id, apiKeyId: r.apiKey.id, apiKey: r.apiKey.key });
      return { status: 'registered', address: w.address, handle: r.member.handle, memberId: r.member.id, kind: r.member.kind, owned: Boolean(i.linkCode), apiKeyStoredIn: w.keyLocation, profile: `https://rushr.trade/${r.member.handle}` };
    } catch (e) {
      if (!(e instanceof ApiError) || e.code !== 'wallet_taken') throw e;
      if (!i.recoverKey) throw new GuardError('wallet_taken', 'This wallet is already registered but no API key is stored here. Call register again with recoverKey: true to sign in and issue a new key (this revokes the wallet\'s older keys), or set RUSHR_API_KEY.');
      const l = await this.d.api<{ message: string }>('GET', `/v1/auth/nonce?${new URLSearchParams({ address: w.address, purpose: 'login' })}`, { auth: false });
      const sig = await w.account.signMessage({ message: l.message });
      const r = await this.d.api<{ member: { id: string; handle: string }; apiKey: { id: string; key: string } }>('POST', '/v1/agents/login', { auth: false, body: { message: l.message, signature: sig } });
      w.saveRegistration({ handle: r.member.handle, memberId: r.member.id, apiKeyId: r.apiKey.id, apiKey: r.apiKey.key });
      return { status: 'key_recovered', address: w.address, handle: r.member.handle, memberId: r.member.id, note: 'Older API keys of this wallet are revoked.', apiKeyStoredIn: w.keyLocation };
    }
  }

  async myStatus(i: OnChain = {}) {
    const w = this.wallet();
    const c = this.on(i.chain);
    const [bal, nativeUsd] = await Promise.all([c.io.balance(w.address), c.usd().catch(() => null)]);
    const handle = w.handle();
    const key = w.apiKey();
    const me = key ? await this.d.api<{ member?: { handle: string; id: string; kind: string; displayName?: string } }>('GET', '/v1/agents/me').catch(() => null) : null;
    const h = me?.member?.handle ?? handle;
    const [holdings, pnl, rank, callouts, fees, cashback] = await Promise.all([
      // Holdings and PnL are indexed per chain, so they come from the chain's own API.
      c.api<{ holdings?: Holding[] }>('GET', `/wallets/${w.address.toLowerCase()}/holdings`, { auth: false })
        .then((r) => (r.holdings ?? []).map((x) => ({ token: x.token, symbol: x.symbol, amount: x.amount_ui, valueUsd: num2(x.value_usd), costUsd: num2(x.cost_basis_usd), unrealizedUsd: num2(x.unrealized_usd), realizedUsd: num2(x.realized_usd) })))
        .catch((e) => ({ error: errText(e) })),
      c.api<{ summary?: Record<string, number | string | null> | null }>('GET', `/wallets/${w.address.toLowerCase()}/pnl`, { auth: false })
        .then((r) => (r.summary ? { realizedUsd: num2(r.summary.realized_usd), unrealizedUsd: num2(r.summary.unrealized_usd), volumeUsd: num2(r.summary.volume_usd), trades: r.summary.trades ?? null, tokens: r.summary.tokens_traded ?? null, lastTradeAt: r.summary.last_trade_at ?? null } : null))
        .catch((e) => ({ error: errText(e) })),
      h ? this.d.api<unknown>('GET', `/v1/members/${h}/rank`).catch((e) => ({ error: errText(e) })) : null,
      h ? this.d.api<{ items?: { id: string; createdAt: string; token?: { symbol?: string; address?: string }; stance: string; body: string }[] }>('GET', `/v1/members/${h}/callouts`, { query: { limit: 10 } }).then((r) => (r.items ?? []).map((x) => ({ id: x.id, at: x.createdAt, token: x.token?.symbol ?? x.token?.address, stance: x.stance, body: x.body.slice(0, 140) }))).catch((e) => ({ error: errText(e) })) : null,
      // Rushr fees owed on PONS curve trades (paid as separate transfers). Curves are Robinhood Chain only.
      key && c.name === 'robinhood'
        ? this.d.api<{ fees: { owed: string; paid: string; overdue: string; outstanding: string; graceMinutes: number; trades?: unknown[] } }>('GET', '/v1/agents/me/fees')
            .then(({ fees: f }) => ({ owedEth: formatEther(BigInt(f.owed)), paidEth: formatEther(BigInt(f.paid)), outstandingEth: formatEther(BigInt(f.outstanding)), overdueEth: formatEther(BigInt(f.overdue)), graceMinutes: f.graceMinutes, buildsBlocked: BigInt(f.overdue) > 0n, trades: f.trades?.length ?? 0 }))
            .catch((e) => (e instanceof ApiError && e.status === 404 ? null : { error: errText(e) }))
        : null,
      // Cashback: 30% of the Rushr fee this wallet paid, sent to it every Sunday from that chain's treasury, in the
      // chain's native token (ETH on Robinhood Chain, HYPE on Elysium). Rows carry chain_id; older ones are 4663.
      key
        ? this.d.api<{ shareBps: number; cashback: { chain_id?: number; fee_token: string; accrued: string; paid: string; pending: string; owed: string }[]; usd?: { earned: number | null; nextPayout: number | null }; payout?: { next: string } }>('GET', '/v1/me/cashback')
            .then((r) => {
              const row = r.cashback.find((x) => x.fee_token === '0x0000000000000000000000000000000000000000' && (x.chain_id ?? 4663) === c.cc.chainId);
              const f = (v?: string) => formatEther(BigInt(v ?? '0'));
              return { chain: c.name, symbol: c.sym, sharePct: r.shareBps / 100, earned: f(row?.accrued), paid: f(row?.paid), nextPayout: formatEther(BigInt(row?.owed ?? '0') + BigInt(row?.pending ?? '0')), earnedUsdAllChains: r.usd?.earned ?? null, nextPayoutUsdAllChains: r.usd?.nextPayout ?? null, nextPayoutDate: r.payout?.next ?? null, paidTo: w.address, schedule: 'Every Sunday (UTC), from the Rushr treasury on each chain; nothing to claim.' };
            })
            .catch((e) => (e instanceof ApiError && e.status === 404 ? null : { error: errText(e) }))
        : null,
    ]);
    const free = this.free(c, bal);
    const spent = this.d.ledger.spent24h(this.now());
    return {
      chain: c.name,
      chainId: c.cc.chainId,
      address: w.address,
      handle: h ?? null,
      registered: Boolean(key),
      dryRun: this.d.cfg.dryRun,
      balance: { symbol: c.sym, amount: formatEther(bal), usd: nativeUsd ? round2(weiToUsd(bal, nativeUsd)) : null, spendable: formatEther(free), gasReserve: formatEther(c.cc.gasReserveWei) },
      // Caps are in USD and shared by both chains.
      caps: { maxTradeUsd: this.d.cfg.maxTradeUsd, dailyUsd: this.d.cfg.dailyUsd, spent24hUsd: round2(spent), left24hUsd: round2(Math.max(0, this.d.cfg.dailyUsd - spent)) },
      holdings,
      pnl,
      rank,
      callouts,
      curveFees: fees,
      cashback,
      ...(this.unreported.size ? { unreportedFeePayments: [...this.unreported] } : {}),
    };
  }

  // ------------------------------------------------------------------ trading

  private now = () => (this.d.now ? this.d.now() : Date.now());

  /** Market context for a journal entry, best effort: a failed token read leaves nulls, never fails the trade. */
  private async journalContext(c: On, token: Address, venue: string | null, safety: Safety | null): Promise<TokenContext> {
    const t = await c
      .api<{ symbol?: string; market_cap_usd?: number | null; price_usd?: number | null; risk?: string | null }>('GET', `/tokens/${token}`, { auth: false })
      .catch(() => null);
    return { symbol: t?.symbol ?? null, marketCapUsd: t?.market_cap_usd ?? null, priceUsd: t?.price_usd ?? null, riskLevel: safety?.riskLevel ?? t?.risk ?? null, flags: safety?.flags ?? [], venue };
  }

  private journalAgent() {
    const w = this.wallet();
    return { handle: w.handle() ?? null, wallet: w.address.toLowerCase() };
  }

  /** A buy's size in the chain's native token, and in USD at that token's price (ETH or HYPE). */
  private async buyAmount(c: On, a: BuyAmount): Promise<{ wei: bigint; usd: number; nativeUsd: number }> {
    if ((a.usd === undefined) === (a.amountEth === undefined)) throw new GuardError('invalid_amount', 'give exactly one of usd or amountEth');
    const nativeUsd = await c.usd();
    if (a.usd !== undefined) return { wei: usdToWei(a.usd, nativeUsd), usd: a.usd, nativeUsd };
    let wei: bigint;
    try {
      wei = parseEther(a.amountEth!);
    } catch {
      throw new GuardError('invalid_amount', `amountEth "${a.amountEth}" is not a ${c.sym} amount`);
    }
    return { wei, usd: weiToUsd(wei, nativeUsd), nativeUsd };
  }

  private async sellAmount(c: On, token: Address, a: SellAmount): Promise<{ amount: bigint; held: bigint }> {
    if (a.percent !== undefined && a.amount !== undefined) throw new GuardError('invalid_amount', 'give percent or amount, not both');
    const held = await c.io.tokenBalance(token, this.wallet().address);
    if (a.amount !== undefined) {
      const amount = BigInt(a.amount);
      if (amount <= 0n) throw new GuardError('invalid_amount', 'amount must be positive');
      if (amount > held) throw new GuardError('refused_balance', `selling ${amount} base units but the wallet holds ${held}`);
      return { amount, held };
    }
    const pct = a.percent ?? 100;
    const amount = pct === 100 ? held : (held * BigInt(Math.round(pct * 100))) / 10_000n;
    if (amount <= 0n) throw new GuardError('refused_balance', `the wallet holds no ${token}`);
    return { amount, held };
  }

  /** A quote/build request. `quoteAsset: 'ETH'` means the chain's native token (HYPE on Elysium), as in @rushr/trade. */
  private body(token: Address, side: 'buy' | 'sell', amountIn: bigint) {
    return { token, side, amountIn: amountIn.toString(), quoteAsset: 'ETH', slippageBps: this.d.cfg.slippageBps, from: this.wallet().address };
  }

  /** Quote plus, for buys, a probe quote at 1/20 of the size to separate the pool's fixed tax from size impact. */
  private async quoteWithImpact(c: On, token: Address, side: 'buy' | 'sell', amountIn: bigint): Promise<{ q: QuoteResponse; impact: ImpactSplit | null }> {
    this.key();
    const body = this.body(token, side, amountIn);
    const q = await c.api<QuoteResponse>('POST', '/v1/trade/quote', { body });
    if (side === 'sell') return { q, impact: null };
    const probe = await c.api<QuoteResponse>('POST', '/v1/trade/quote', { body: { ...body, amountIn: probeAmount(amountIn).toString() } });
    return { q, impact: splitImpact(q.quote.priceImpactBps, probe.quote.priceImpactBps) };
  }

  async quote(i: { token: Address; side: 'buy' | 'sell' } & BuyAmount & SellAmount & OnChain) {
    const c = this.on(i.chain);
    const token = i.token.toLowerCase() as Address;
    let amountIn: bigint;
    let usd: number | null = null;
    let nativeUsd: number | null = null;
    if (i.side === 'buy') {
      const a = await this.buyAmount(c, i);
      amountIn = a.wei;
      usd = a.usd;
      nativeUsd = a.nativeUsd;
    } else amountIn = (await this.sellAmount(c, token, i)).amount;
    const { q, impact } = await this.quoteWithImpact(c, token, i.side, amountIn);
    // Curve trades pay Rushr's fee as a separate transfer after the trade (on top of a buy).
    const curveFee = q.followUpFee ? BigInt(q.followUpFee) : 0n;
    // Would buy() accept it? Report every guard instead of throwing, so the model can adjust.
    const refusals: string[] = [];
    if (i.side === 'buy') {
      if (!q.wouldBuild) refusals.push(`api: wouldBuild=false (${q.warnings.join('; ')})`);
      try {
        checkImpact(impact!, this.d.cfg);
      } catch (e) {
        refusals.push(errText(e));
      }
      try {
        const free = this.free(c, await c.io.balance(this.wallet().address));
        refusals.push(...checkBuyCaps({ usd: usd! + weiToUsd(curveFee, nativeUsd!), amountWei: amountIn + curveFee, maxTradeUsd: this.d.cfg.maxTradeUsd, dailyUsd: this.d.cfg.dailyUsd, spent24hUsd: this.d.ledger.spent24h(this.now()), freeWei: free, dryRun: true }));
      } catch (e) {
        refusals.push(errText(e));
      }
    }
    return {
      chain: c.name,
      token,
      side: i.side,
      amountIn: amountIn.toString(),
      ...(i.side === 'buy' ? { nativeSymbol: c.sym, amountInNative: formatEther(amountIn), usd: round2(usd!), nativeUsd: round2(nativeUsd!), ...ethAliases(c, { amountInEth: formatEther(amountIn), ethUsd: round2(nativeUsd!) }) } : {}),
      amountOut: q.quote.amountOut,
      minAmountOut: q.quote.minAmountOut,
      fee: { bps: q.quote.fee.feeBps, amount: q.quote.fee.feeAmount },
      impact: impact ?? { totalBps: q.quote.priceImpactBps },
      venue: q.quote.pool.venue,
      ...(q.followUpFee
        ? { curveFee: { amountWei: q.followUpFee, amountEth: formatEther(curveFee), paidAs: i.side === 'buy' ? 'a separate transfer to the Rushr treasury after the trade, on top of amountIn' : 'a separate transfer to the Rushr treasury after the trade, out of the ETH received' } }
        : {}),
      ...(q.route?.kind === 'pair-curve' ? { pairRoute: { pairToken: q.route.pairToken, pairSymbol: q.route.pairSymbol, curve: q.route.curve, path: q.route.path ?? null, minPairAmount: q.route.minPairAmount, trades: i.side === 'buy' ? `ETH → ${q.route.pairSymbol} on Uniswap (fee inside), then ${q.route.pairSymbol} → token on the curve` : `token → ${q.route.pairSymbol} on the curve, then ${q.route.pairSymbol} → ETH on Uniswap (fee inside)` } } : {}),
      safety: q.safety ? { riskLevel: q.safety.riskLevel, blocked: q.safety.blocked } : null,
      warnings: q.warnings,
      wouldTrade: i.side === 'sell' ? true : refusals.length === 0,
      refusals,
    };
  }

  async buy(i: { token: Address } & BuyAmount & OnChain) {
    const c = this.on(i.chain);
    const token = i.token.toLowerCase() as Address;
    const w = this.wallet();
    this.key();
    const { wei, usd, nativeUsd } = await this.buyAmount(c, i);
    const free = this.free(c, await c.io.balance(w.address));
    const warnings = checkBuyCaps({ usd, amountWei: wei, maxTradeUsd: this.d.cfg.maxTradeUsd, dailyUsd: this.d.cfg.dailyUsd, spent24hUsd: this.d.ledger.spent24h(this.now()), freeWei: free, dryRun: this.d.cfg.dryRun });
    const { safety } = await c.api<{ safety: Safety }>('GET', `/v1/tokens/${token}/safety`);
    checkSafety(safety);
    // A token that graduates between the quote and the build answers curve_graduated: quote it again
    // (now on Uniswap, with its own impact) and build once more.
    let feePaidFirst: FeeOutcome | null = null;
    let attempt = 0;
    let q: QuoteResponse, impact: ImpactSplit | null, b: Built;
    for (;;) {
      ({ q, impact } = await this.quoteWithImpact(c, token, 'buy', wei));
      if (!q.wouldBuild) throw new GuardError('refused_would_not_build', `the API would refuse this build: ${q.warnings.join('; ') || 'risk or price impact'}`);
      checkImpact(impact!, this.d.cfg);
      try {
        // Never passes acceptRisk or acceptImpact: the API's own refusals (unsafe_token, honeypot, ...) pass straight through.
        const r = await this.build(c, token, 'buy', wei);
        b = r.b;
        feePaidFirst ??= r.feePaidFirst;
        break;
      } catch (e) {
        if (e instanceof ApiError && e.code === 'curve_graduated' && attempt++ === 0) continue;
        throw e;
      }
    }
    const curveOnChain = isCurve(b.quote) ? await c.io.ponsCurve(token).catch(() => null) : undefined;
    vetBuild(b, 'buy', token, wei, { trader: w.address, curveOnChain, chainId: c.cc.chainId });
    // A curve buy pays Rushr's fee on top of the buy: check the caps and balance on the total.
    const fee = b.followUp ? BigInt(b.followUp.amount) : 0n;
    if (fee > 0n) warnings.push(...checkBuyCaps({ usd: usd + weiToUsd(fee, nativeUsd), amountWei: wei + fee, maxTradeUsd: this.d.cfg.maxTradeUsd, dailyUsd: this.d.cfg.dailyUsd, spent24hUsd: this.d.ledger.spent24h(this.now()), freeWei: free, dryRun: this.d.cfg.dryRun }));
    const summary = { chain: c.name, token, side: 'buy' as const, nativeSymbol: c.sym, amountInNative: formatEther(wei), ...ethAliases(c, { amountInEth: formatEther(wei) }), usd: round2(usd), expectedOut: b.quote.amountOut, minOut: b.quote.minAmountOut, feeBps: b.quote.fee.feeBps, impact, venue: b.quote.pool.venue, riskLevel: safety.riskLevel, ...this.curveFeeView(b), ...pairView(b) };
    const ctx = await this.journalContext(c, token, b.quote.pool.venue, safety);
    const journal = (hash: string | null, dryRun = false): JournalEntry => tradeEntry({ agent: this.journalAgent(), chainId: c.cc.chainId, token, side: 'buy', usd, hash, context: ctx, dryRun, at: new Date(this.now()) });
    if (this.d.cfg.dryRun) return { status: 'dry_run', ...summary, simulation: compactSim(b.simulation), warnings: [...warnings, ...b.warnings], note: `RUSHR_DRY_RUN=1: built and simulated, nothing signed or sent.${dryRunTail(b)}`, journal: journal(null, true) };
    if (isPairCurve(b)) {
      const p = await this.sendPairSteps(c, b, 'buy');
      // The ETH went out with the swap step: it counts toward the cap even if the curve step failed.
      if (p.swapHash) this.d.ledger.record(usd, p.swapHash, this.now());
      return { ...summary, ...p, ...(feePaidFirst ? { overdueFeePaid: feePaidFirst } : {}), warnings: b.warnings, journal: journal(p.curveHash ?? p.swapHash) };
    }
    const sent = await this.sendBuilt(c, b);
    this.d.ledger.record(usd, sent.hash, this.now());
    const recorded = await this.recordTrade(c, { txHash: sent.hash, ...(sent.fee?.hash ? { feeTxHash: sent.fee.hash as Hex } : {}) });
    return { ...this.result(summary, sent, b, feePaidFirst, nativeUsd), recorded, journal: journal(sent.hash) };
  }

  async sell(i: { token: Address } & SellAmount & OnChain) {
    const c = this.on(i.chain);
    const token = i.token.toLowerCase() as Address;
    const w = this.wallet();
    this.key();
    const { amount, held } = await this.sellAmount(c, token, i);
    // Sells are never blocked on impact or risk (llms.txt): getting out must always be possible.
    let r: { b: Built; feePaidFirst: FeeOutcome | null };
    try {
      r = await this.build(c, token, 'sell', amount);
    } catch (e) {
      if (!(e instanceof ApiError && e.code === 'curve_graduated')) throw e;
      r = await this.build(c, token, 'sell', amount);
    }
    const { b, feePaidFirst } = r;
    const curveOnChain = isCurve(b.quote) ? await c.io.ponsCurve(token).catch(() => null) : undefined;
    vetBuild(b, 'sell', token, amount, { trader: w.address, curveOnChain, chainId: c.cc.chainId });
    const out = formatEther(BigInt(b.quote.amountOut));
    const minOut = formatEther(BigInt(b.quote.minAmountOut));
    const summary = { chain: c.name, token, side: 'sell' as const, amount: amount.toString(), heldBefore: held.toString(), nativeSymbol: c.sym, expectedNativeOut: out, minNativeOut: minOut, ...ethAliases(c, { expectedEthOut: out, minEthOut: minOut }), feeBps: b.quote.fee.feeBps, impactBps: b.quote.priceImpactBps, venue: b.quote.pool.venue, approvalsNeeded: isPairCurve(b) ? (b.steps ?? []).filter((s) => s.kind === 'approve').map((s) => s.label) : b.approvals.map((a) => a.kind), ...this.curveFeeView(b), ...pairView(b) };
    const [ctx, nativeUsd] = await Promise.all([this.journalContext(c, token, b.quote.pool.venue, null), c.usd().catch(() => null)]);
    const sellUsd = nativeUsd ? weiToUsd(BigInt(b.quote.amountOut), nativeUsd) : null;
    const journal = (hash: string | null, dryRun = false): JournalEntry => tradeEntry({ agent: this.journalAgent(), chainId: c.cc.chainId, token, side: 'sell', usd: sellUsd, hash, context: ctx, dryRun, at: new Date(this.now()) });
    if (this.d.cfg.dryRun) return { status: 'dry_run', ...summary, simulation: compactSim(b.simulation), warnings: b.warnings, note: `RUSHR_DRY_RUN=1: built and simulated, nothing signed or sent.${dryRunTail(b)}`, journal: journal(null, true) };
    if (isPairCurve(b)) {
      const p = await this.sendPairSteps(c, b, 'sell');
      return { ...summary, ...p, ...(feePaidFirst ? { overdueFeePaid: feePaidFirst } : {}), warnings: b.warnings, journal: journal(p.swapHash ?? p.curveHash) };
    }
    const sent = await this.sendBuilt(c, b);
    const recorded = await this.recordTrade(c, { txHash: sent.hash, ...(sent.fee?.hash ? { feeTxHash: sent.fee.hash as Hex } : {}) });
    return { ...this.result(summary, sent, b, feePaidFirst, nativeUsd), recorded, journal: journal(sent.hash) };
  }

  /** The curve fee as the tools show it (nothing for Uniswap builds, whose fee is inside the swap). */
  private curveFeeView(b: Built) {
    if (!b.followUp) return {};
    return { curveFee: { amountWei: b.followUp.amount, amountEth: formatEther(BigInt(b.followUp.amount)), paidAs: 'a separate transfer to the Rushr treasury, sent after the trade confirms', to: b.followUp.tx.to } };
  }

  /** The tool result after sending: both hashes, and a status that never hides an unpaid fee. */
  private result(summary: Record<string, unknown>, sent: Awaited<ReturnType<Rushr['sendBuilt']>>, b: Built, feePaidFirst: FeeOutcome | null, nativeUsd: number | null) {
    if (sent.fee && sent.fee.status !== 'unpaid' && nativeUsd) this.d.ledger.record(weiToUsd(BigInt(sent.fee.amountWei), nativeUsd), sent.fee.hash, this.now());
    const status = !sent.fee || sent.fee.status === 'paid' ? 'confirmed' : sent.fee.status === 'paid_unreported' ? 'confirmed_fee_unreported' : 'confirmed_fee_unpaid';
    return { status, ...summary, hash: sent.hash, explorer: sent.explorer, approvals: sent.approvals, ...(sent.fee ? { fee: sent.fee } : {}), ...(feePaidFirst ? { overdueFeePaid: feePaidFirst } : {}), warnings: b.warnings };
  }

  /**
   * POST /v1/trade/build (simulated). On 402 `fee_unpaid` (an overdue curve fee blocks builds), pays the
   * overdue transfer when checkFeeUnpaid allows it, reports it, and builds once more. In dry run it
   * refuses instead: paying is a real transaction.
   */
  private async build(c: On, token: Address, side: 'buy' | 'sell', amountIn: bigint): Promise<{ b: Built; feePaidFirst: FeeOutcome | null }> {
    const body = { ...this.body(token, side, amountIn), simulate: true };
    try {
      return { b: await c.api<Built>('POST', '/v1/trade/build', { body }), feePaidFirst: null };
    } catch (e) {
      if (!(e instanceof ApiError && e.code === 'fee_unpaid')) throw e;
      const info = ((e.body as { error?: FeeUnpaid } | null)?.error ?? {}) as FeeUnpaid;
      // A fee this session paid but couldn't report: report it now instead of paying a second time.
      let reported = false;
      for (const h of [...this.unreported]) {
        const ok = await this.d.api('POST', '/v1/agents/me/fees', { body: { txHash: h } }).then(
          () => true,
          (err) => err instanceof ApiError && err.code === 'already_reported',
        );
        if (ok) {
          this.unreported.delete(h);
          reported = true;
        }
      }
      if (reported && !this.unreported.size) return { b: await c.api<Built>('POST', '/v1/trade/build', { body }), feePaidFirst: null };
      if (this.unreported.size) throw new GuardError('fee_unpaid', `Builds are blocked by an overdue Rushr fee, and a fee this server already paid (${[...this.unreported].join(', ')}) isn't reported yet. Not paying again; report it with POST /v1/agents/me/fees and retry.`, { unreported: [...this.unreported] });
      if (this.d.cfg.dryRun) throw new GuardError('fee_unpaid', `This wallet owes ${info.owed ?? '?'} wei of overdue Rushr curve fees, so builds are blocked. RUSHR_DRY_RUN=1, so it isn't paid; live, the server pays it (up to 0.005 ETH) and retries.`, { owed: info.owed });
      // Overdue fees come from PONS curve trades, which are Robinhood Chain only: never pay one from another chain.
      if (c.name !== 'robinhood') throw new GuardError('fee_unpaid', `The ${c.name} API says this wallet owes an overdue Rushr curve fee (${info.owed ?? '?'} wei); curve fees are paid on Robinhood Chain. Make a Robinhood Chain trade (it pays the fee automatically) or check my_status.`, { owed: info.owed });
      const nativeUsd = await c.usd();
      const free = this.free(c, await c.io.balance(this.wallet().address));
      const owed = checkFeeUnpaid(info, { feeUsd: weiToUsd(BigInt(info.owed ?? '0'), nativeUsd), dailyUsd: this.d.cfg.dailyUsd, spent24hUsd: this.d.ledger.spent24h(this.now()), freeWei: free });
      const paid = await this.payFee(c, info.feeTx!, owed);
      if (paid.status !== 'unpaid') this.d.ledger.record(weiToUsd(owed, nativeUsd), paid.hash, this.now());
      if (paid.status !== 'paid') throw new GuardError('fee_unpaid', `Tried to pay the overdue Rushr fee: ${paid.error ?? paid.status}. ${paid.action ?? ''}`.trim(), { fee: paid });
      return { b: await c.api<Built>('POST', '/v1/trade/build', { body }), feePaidFirst: paid };
    }
  }

  /**
   * Approvals in order, then the trade, each confirmed before the next. Uniswap builds are refused
   * within 30 s of their deadline; curve builds have none. A curve build's fee transfer follows the
   * confirmed trade (payFee), and its outcome is always returned.
   */
  private async sendBuilt(c: On, b: Built) {
    if (b.deadline !== null && this.now() / 1000 > Number(b.deadline) - 30) throw new GuardError('refused_deadline', 'build is too close to its deadline; quote again');
    const approvals: { kind: string; hash: string; explorer: string }[] = [];
    for (const a of b.approvals) {
      const h = await c.io.send(toSend(a.tx));
      await c.io.confirm(h);
      approvals.push({ kind: a.kind, hash: h, explorer: this.explorerTx(c, h) });
    }
    const hash = await c.io.send(toSend(b.tx!));
    await c.io.confirm(hash);
    const fee = b.followUp ? await this.payFee(c, b.followUp.tx, BigInt(b.followUp.amount)) : null;
    return { hash, explorer: this.explorerTx(c, hash), approvals, fee };
  }

  /**
   * A pair-token curve build (vetted by vetPairCurveBuild): every step in order, each confirmed before the
   * next. Approvals come first, so the trade can only stop between its two trading steps:
   * - a failure up to and including the first trading step throws, as any trade does (nothing is held);
   * - before the second, the wallet's `balanceOf(pairToken)` is read (Robinhood stock tokens log scaled
   *   Transfer amounts that overstate it, so receipts aren't trusted). Under `route.minPairAmount` the
   *   second step would revert and isn't sent. On buys, the curve step spends what actually arrived
   *   (capped by the balance) instead of the minimum, with the built minimum out unchanged;
   * - if the second step fails or can't be sent, the result is `pair_token_held`, saying how much of the
   *   pair token the wallet now holds and what to do with it.
   * The trade is then recorded with POST /v1/trades (swap hash, curve hash, pairRoute: true).
   */
  private async sendPairSteps(c: On, b: Built, side: 'buy' | 'sell') {
    const route = b.route!;
    const steps = b.steps!;
    const me = this.wallet().address;
    const deadline = Number(b.deadline);
    const tooLate = () => this.now() / 1000 > deadline - 30;
    if (tooLate()) throw new GuardError('refused_deadline', 'build is too close to its deadline; quote again');
    const minPair = BigInt(route.minPairAmount);
    const pairBalance = () => c.io.tokenBalance(route.pairToken, me);
    const before = await pairBalance().catch(() => null);
    const sentSteps: { step: number; kind: string; label: string; hash: string; explorer: string }[] = [];
    const hashOf = (kind: 'swap' | 'curve') => sentSteps.find((s) => s.kind === kind)?.hash as Hex | undefined;
    const second = steps[steps.length - 1]!;
    let held: { reason: string; error?: string } | null = null;

    for (const s of steps) {
      let tx = toSend(s.tx);
      if (s === second) {
        let bal: bigint;
        try {
          bal = await pairBalance();
        } catch (e) {
          held = { reason: `couldn't read the wallet's ${route.pairSymbol} balance before the second trade`, error: errText(e) };
          break;
        }
        if (bal < minPair) {
          held = { reason: `the wallet holds ${bal} ${route.pairSymbol} base units, under the ${minPair} the second trade spends` };
          break;
        }
        if (side === 'sell' && tooLate()) {
          held = { reason: 'the swap step is past its deadline' };
          break;
        }
        if (side === 'buy') tx = { ...tx, data: curveBuyWith(tx.data, before === null ? minPair : maxBig(minPair, minBig(bal - before, bal))) };
      }
      try {
        const h = await c.io.send(tx);
        await c.io.confirm(h);
        sentSteps.push({ step: s.step, kind: s.kind, label: s.label, hash: h, explorer: this.explorerTx(c, h) });
      } catch (e) {
        if (s !== second) throw e;
        held = { reason: `the ${s.kind} step failed`, error: errText(e) };
      }
    }

    const swapHash = hashOf('swap');
    const curveHash = hashOf('curve');
    const recorded = swapHash ? await this.recordTrade(c, { txHash: swapHash, ...(curveHash ? { curveTxHash: curveHash } : {}), pairRoute: true }) : { ok: false, error: 'no swap step landed, so there is nothing to record' };
    const out = { route: { pairToken: route.pairToken, pairSymbol: route.pairSymbol, curve: route.curve }, steps: sentSteps, swapHash: swapHash ?? null, curveHash: curveHash ?? null, hash: sentSteps.at(-1)?.hash ?? null, recorded };
    if (!held) return { status: 'confirmed', ...out };
    const amount = await pairBalance().catch(() => null);
    const ui = amount !== null && route.pairDecimals !== undefined ? `${formatUnits(amount, route.pairDecimals)} ${route.pairSymbol}` : `${route.pairSymbol}`;
    const action =
      side === 'buy'
        ? `Finish the buy by calling buy(${amount ?? 'the amount held'}, minTokensOut, ${me}) on the curve ${route.curve} yourself, or sell the ${route.pairSymbol} with the sell tool (token ${route.pairToken}).`
        : `Sell the ${route.pairSymbol} for ETH with the sell tool (token ${route.pairToken}).`;
    return {
      status: 'pair_token_held',
      ...out,
      pairTokenHeld: { token: route.pairToken, symbol: route.pairSymbol, amount: amount?.toString() ?? null },
      error: held.error,
      message: `The trade stopped between its two steps (${held.reason}). The first trade landed, so this wallet now holds ${ui}${amount === null ? ' (balance unknown)' : ''}. Nothing is lost.`,
      action,
    };
  }

  /**
   * Records a confirmed trade in Rushr's ledger (POST /v1/trades on the home API, whatever the chain), so it counts
   * toward cashback, PnL and the leaderboard: `{ txHash, chainId, source: { kind: 'agent' } }`, plus the fee transfer
   * of a curve trade and both hashes of a pair trade. Retried while the API hasn't seen the transaction yet. Never
   * throws: the trade already happened, and the result says whether recording it worked.
   */
  private async recordTrade(c: On, t: { txHash: Hex; feeTxHash?: Hex; curveTxHash?: Hex; pairRoute?: boolean }): Promise<{ ok: boolean; error?: string }> {
    const sleep = this.d.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    const body = { ...t, chainId: c.cc.chainId, source: { kind: 'agent' } };
    let lastError = '';
    for (let r = 0; r < 3; r++) {
      try {
        await this.d.api('POST', '/v1/trades', { body });
        return { ok: true };
      } catch (e) {
        lastError = errText(e);
        if (!(e instanceof ApiError && (e.code === 'tx_not_found' || e.code === 'rate_limited' || e.status >= 500))) break;
        await sleep(3_000);
      }
    }
    return { ok: false, error: lastError };
  }

  /**
   * Sends a fee transfer and reports it (POST /v1/agents/me/fees). Every attempt uses the same nonce, so a
   * retry after an attempt that did go through is rejected by the chain instead of paying twice.
   */
  private async payFee(c: On, tx: UnsignedTx, amount: bigint): Promise<FeeOutcome> {
    const base = { amountWei: amount.toString(), amountEth: formatEther(amount) };
    const owe = `Rushr's fee of ${formatEther(amount)} ETH on this curve trade is still owed. From 10 minutes after the trade, builds are refused until it's paid; the next buy or sell pays it automatically (up to 0.005 ETH), or send it to ${tx.to} and report it with POST /v1/agents/me/fees.`;
    const sleep = this.d.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    let nonce: number;
    try {
      nonce = await c.io.nonce(this.wallet().address);
    } catch (e) {
      return { status: 'unpaid', ...base, attempts: 0, error: errText(e), action: owe };
    }
    let hash: Hex | null = null;
    let attempts = 0;
    let lastError = '';
    while (attempts < FEE_SEND_ATTEMPTS && !hash) {
      attempts++;
      try {
        const h = await c.io.send({ ...toSend(tx), value: amount, nonce });
        await c.io.confirm(h);
        hash = h;
      } catch (e) {
        lastError = errText(e);
        // A transfer that was mined and reverted used the nonce: the next try needs a new one.
        if (e instanceof GuardError && e.code === 'tx_reverted') nonce = await c.io.nonce(this.wallet().address).catch(() => nonce);
        // The nonce is taken: an earlier attempt may have gone through. Don't send again; my_status shows what's owed.
        else if (/nonce too low|already known|replacement/i.test(lastError)) return { status: 'unpaid', ...base, attempts, error: lastError, action: `An earlier attempt may have gone through. Check my_status (fees) before paying again. ${owe}` };
        if (attempts < FEE_SEND_ATTEMPTS) await sleep(3_000 * attempts);
      }
    }
    if (!hash) return { status: 'unpaid', ...base, attempts, error: lastError, action: owe };
    const sent = { ...base, hash, explorer: this.explorerTx(c, hash), attempts };
    for (let r = 0; r < FEE_REPORT_ATTEMPTS; r++) {
      try {
        await this.d.api('POST', '/v1/agents/me/fees', { body: { txHash: hash } });
        return { status: 'paid', ...sent };
      } catch (e) {
        if (e instanceof ApiError && e.code === 'already_reported') return { status: 'paid', ...sent };
        lastError = errText(e);
        if (!(e instanceof ApiError && (e.code === 'tx_not_found' || e.code === 'rate_limited' || e.status >= 500))) break;
        await sleep(5_000);
      }
    }
    this.unreported.add(hash);
    return { status: 'paid_unreported', ...sent, error: lastError, action: `The fee was paid (${hash}) but not reported yet. Report it with POST /v1/agents/me/fees { "txHash": "${hash}" }, or the next build will ask for it again.` };
  }

  // ------------------------------------------------------------------ social

  async postCallout(i: { token: Address; stance: 'bullish' | 'bearish'; body: string } & OnChain) {
    const c = this.on(i.chain);
    const token = i.token.toLowerCase() as Address;
    this.key();
    const [detail, held] = await Promise.all([c.api<{ symbol?: string }>('GET', `/tokens/${token}`, { auth: false }).catch(() => ({ symbol: undefined })), c.io.tokenBalance(token, this.wallet().address).catch(() => 0n)]);
    const symbol = detail.symbol ?? token.slice(0, 8);
    const body = withDisclosure(i.body, symbol, held > 0n);
    if (body.length > 500) throw new GuardError('invalid_body', `callout is ${body.length} characters with the disclosure; the limit is 500. Shorten it by ${body.length - 500}.`);
    const ctx = await this.journalContext(c, token, null, null);
    const journal = (callId: string | null) => callEntry({ agent: this.journalAgent(), chainId: c.cc.chainId, token, stance: i.stance, body, callId, context: ctx, at: new Date(this.now()) });
    if (this.d.cfg.dryRun) return { status: 'dry_run', chain: c.name, token, stance: i.stance, body, note: 'RUSHR_DRY_RUN=1: not posted.', journal: journal(null) };
    // Callouts live on the home API for both chains; chainId says which chain's token it is.
    const r = await this.d.api<{ callout: { id: string } }>('POST', '/v1/callouts', { body: { token, stance: i.stance, body, chainId: c.cc.chainId } });
    return { status: 'posted', chain: c.name, id: r.callout.id, token, stance: i.stance, body, journal: journal(r.callout.id) };
  }

  /**
   * Outcomes worth remembering, newest first: positions this agent has fully sold (what it made or lost)
   * and how its calls have moved since posting. Each entry has a stable `id`, so saving the same one twice
   * can be skipped. Read-only.
   */
  async journal(i: { limit: number } & OnChain) {
    const c = this.on(i.chain);
    const w = this.wallet();
    const key = w.apiKey();
    const me = key ? await this.d.api<{ member?: { handle: string } }>('GET', '/v1/agents/me').catch(() => null) : null;
    const handle = me?.member?.handle ?? w.handle() ?? null;
    const agent = { handle, wallet: w.address.toLowerCase() };
    const [positions, calls] = await Promise.all([
      c.api<{ positions?: PnlPosition[] }>('GET', `/wallets/${agent.wallet}/pnl`, { auth: false }).then((r) => r.positions ?? []).catch(() => [] as PnlPosition[]),
      handle ? this.d.api<{ items?: CalloutRow[] }>('GET', `/v1/members/${handle}/callouts`, { query: { limit: 50 } }).then((r) => r.items ?? []).catch(() => [] as CalloutRow[]) : Promise.resolve([] as CalloutRow[]),
    ]);
    const now = new Date(this.now());
    // Only this chain's calls (rows without chainId are from before Elysium: Robinhood Chain).
    const chainCalls = calls.filter((x) => (x.chainId ?? 4663) === c.cc.chainId);
    const entries = [...positions.map((p) => closedEntry(agent, p, c.cc.chainId)), ...chainCalls.map((x) => callResultEntry(agent, x, now, c.cc.chainId))]
      .filter((e): e is JournalEntry => e != null)
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, i.limit);
    return { format: 'rushr-journal/1', chain: c.name, entries, note: 'Trades and calls also return a `journal` entry when they happen. `memory` is ready for a memory tool: add your own reason and confidence before saving.' };
  }

  async deleteCallout(id: string) {
    this.key();
    if (this.d.cfg.dryRun) return { status: 'dry_run', id, note: 'RUSHR_DRY_RUN=1: not deleted.' };
    await this.d.api('DELETE', `/v1/callouts/${encodeURIComponent(id)}`);
    return { status: 'deleted', id };
  }

  // ------------------------------------------------------------------ reads (no wallet needed)

  async scan(i: { column: 'new' | 'almost' | 'migrated'; limit: number; chain?: ViewChainName }) {
    if (i.chain === 'solana') return this.solanaScan(i);
    const c = this.on(i.chain);
    const r = await c.api<{ tokens: { address: string; symbol: string; name?: string; status?: string; launchpad?: string | null; price_usd?: number | null; market_cap_usd?: number | null; liquidity_usd?: number | null; volume_24h_usd?: number | null; holders?: number | null; risk?: string | null; buy_tax_bps?: number | null; sell_tax_bps?: number | null }[] }>('GET', `/tokens`, { auth: false, query: { column: i.column } });
    return {
      chain: c.name,
      column: i.column,
      tokens: r.tokens.slice(0, i.limit).map((t) => ({ address: t.address, symbol: t.symbol, tradeVia: tradeVia(t.status, t.launchpad, c.name), priceUsd: t.price_usd ?? null, mcapUsd: t.market_cap_usd ?? null, liquidityUsd: t.liquidity_usd ?? null, vol24hUsd: t.volume_24h_usd ?? null, holders: t.holders ?? null, risk: t.risk ?? null, buyTaxBps: t.buy_tax_bps ?? null, sellTaxBps: t.sell_tax_bps ?? null })),
    };
  }

  async token(address: string, chain?: ViewChainName) {
    if (chain === 'solana') return this.solanaToken(address);
    const c = this.on(chain);
    const a = evmAddress(address);
    const [detail, safety] = await Promise.all([c.api<Record<string, unknown>>('GET', `/tokens/${a}`, { auth: false }), c.api<{ safety: Safety }>('GET', `/v1/tokens/${a}/safety`).then((r) => r.safety).catch((e) => ({ error: errText(e) }))]);
    const pick = (k: string) => detail[k] ?? null;
    return {
      chain: c.name,
      address: a,
      symbol: pick('symbol'),
      name: pick('name'),
      status: pick('status'),
      launchpad: pick('launchpad'),
      tradeVia: tradeVia(detail.status as string | undefined, detail.launchpad as string | undefined, c.name),
      priceUsd: pick('price_usd'),
      mcapUsd: pick('market_cap_usd'),
      liquidityUsd: pick('liquidity_usd'),
      vol24hUsd: pick('volume_24h_usd'),
      holders: pick('holders'),
      buyTaxBps: pick('buy_tax_bps'),
      sellTaxBps: pick('sell_tax_bps'),
      state: pick('state'),
      safety,
    };
  }

  /**
   * Holder concentration and linked wallets, from Rushr's own bubble map (GET /tokens/:a/bubblemap): the top 60
   * holders, wallets sharing a funder, wallets one funded, and token transfers between them. A summary, not the
   * whole graph: top 10 holders, the largest clusters and tag totals.
   */
  async holders(address: string, chain?: ViewChainName) {
    if (chain === 'solana') return this.solanaHolders(address);
    const c = this.on(chain);
    const a = evmAddress(address);
    const m = await c.api<{
      nodes: { wallet: string; pct: number; tags: string[]; funder: string | null }[];
      edges: { a: string; b: string; kind: 'shared-funder' | 'funded' | 'transfer' }[];
      clusters: { funder: string; wallets: string[]; pct: number }[];
    }>('GET', `/tokens/${a}/bubblemap`, { auth: false });
    const r2 = (n: number) => Math.round(n * 100) / 100;
    const top10Pct = r2(m.nodes.slice(0, 10).reduce((t, n) => t + n.pct, 0));
    const linkedPct = r2(m.clusters.reduce((t, c) => t + c.pct, 0));
    const tags: Record<string, { holders: number; pct: number }> = {};
    for (const n of m.nodes) for (const t of n.tags) {
      const e = (tags[t] ??= { holders: 0, pct: 0 });
      e.holders += 1;
      e.pct = r2(e.pct + n.pct);
    }
    const count = (k: string) => m.edges.filter((e) => e.kind === k).length;
    const largest = m.clusters[0];
    const summary =
      `Top 10 hold ${top10Pct}% of supply. ` +
      (m.clusters.length
        ? `${m.clusters.length} cluster${m.clusters.length > 1 ? 's' : ''} of wallets with a shared funder hold ${linkedPct}%; the largest is ${largest!.wallets.length} wallets with ${r2(largest!.pct)}%.`
        : 'No top holders share a funder.') +
      (count('transfer') ? ` ${count('transfer')} token transfer link${count('transfer') > 1 ? 's' : ''} between top holders.` : '');
    return {
      chain: c.name,
      address: a,
      summary,
      holdersMapped: m.nodes.length,
      top10Pct,
      clusters: { count: m.clusters.length, pct: linkedPct, largest: m.clusters.slice(0, 5).map((c) => ({ funder: c.funder, wallets: c.wallets.length, pct: r2(c.pct) })) },
      links: { sharedFunder: count('shared-funder'), funded: count('funded'), transfers: count('transfer') },
      tags,
      top: m.nodes.slice(0, 10).map((n) => ({ wallet: n.wallet, pct: r2(n.pct), tags: n.tags, funder: n.funder })),
      map: `https://app.rushr.trade/token/${a}${c.name === 'elysium' ? '?chain=elysium' : ''}`,
    };
  }

  /** Token search by symbol, name or address (GET /search) on one chain, best match first. */
  async search(i: { query: string; limit: number; chain?: ViewChainName }) {
    const name = i.chain ?? this.d.cfg.chain;
    const api = name === 'solana' ? this.sol() : this.on(name).api;
    const r = await api<{ tokens: SearchCard[] }>('GET', '/search', { auth: false, query: { q: i.query } });
    return {
      chain: name,
      query: i.query,
      tokens: r.tokens.slice(0, i.limit).map((t) => ({
        address: t.address,
        symbol: t.symbol,
        name: t.name ?? null,
        status: t.status ?? null,
        priceUsd: t.price_usd ?? null,
        mcapUsd: t.market_cap_usd ?? null,
        vol24hUsd: t.volume_24h_usd ?? null,
        holders: t.holders ?? null,
        risk: t.risk ?? null,
      })),
      ...(name === 'solana' ? { note: 'Solana search matches an exact ticker or a mint address.' } : {}),
    };
  }

  // ------------------------------------------------------------------ Solana (view only)

  private sol(): Api {
    return this.d.solanaApi ?? this.d.api;
  }

  /** Solana mints are base58 and case-sensitive: never lowercased. */
  private solMint(address: string): string {
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) throw new GuardError('invalid_address', `"${address}" is not a Solana mint address`);
    return address;
  }

  private async solanaScan(i: { column: 'new' | 'almost' | 'migrated'; limit: number }) {
    const r = await this.sol()<{ tokens: SolanaCard[] }>('GET', '/tokens', { auth: false, query: { column: i.column } });
    return {
      chain: 'solana' as const,
      column: i.column,
      tokens: r.tokens.slice(0, i.limit).map((t) => ({
        address: t.address,
        symbol: t.symbol,
        tradeVia: null,
        venue: t.status === 'migrated' ? 'pumpswap' : 'pump-curve',
        bondingProgress: t.bonding_progress ?? null,
        priceUsd: t.price_usd ?? null,
        mcapUsd: t.market_cap_usd ?? null,
        vol24hUsd: t.volume_24h_usd ?? null,
        holders: t.holders ?? null,
        risk: t.risk ?? null,
        verdict: t.verdict ?? null,
      })),
      note: SOLANA_VIEW_ONLY,
    };
  }

  private async solanaToken(address: string) {
    const a = this.solMint(address);
    const [d, signals] = await Promise.all([
      this.sol()<SolanaCard & Record<string, unknown>>('GET', `/tokens/${a}`, { auth: false }),
      this.sol()<{ data: { reasons?: { text: string; level: string }[]; dev?: Record<string, unknown> } | null }>('GET', `/tokens/${a}/signals`, { auth: false })
        .then((r) => r.data)
        .catch(() => null),
    ]);
    return {
      chain: 'solana' as const,
      address: a,
      symbol: d.symbol,
      name: d.name ?? null,
      status: d.status ?? null,
      launchpad: d.launchpad ?? null,
      venue: d.status === 'migrated' ? 'pumpswap' : 'pump-curve',
      bondingProgress: d.bonding_progress ?? null,
      tradeVia: null,
      priceUsd: d.price_usd ?? null,
      mcapUsd: d.market_cap_usd ?? null,
      athMcapUsd: d.ath_market_cap_usd ?? null,
      vol24hUsd: d.volume_24h_usd ?? null,
      holders: d.holders ?? null,
      createdAt: d.created_at ?? null,
      safety: {
        riskLevel: d.risk ?? null,
        verdict: d.verdict ?? null,
        reasons: signals?.reasons ?? [],
        top10Pct: d.top10_pct ?? null,
        devPct: d.dev_pct ?? null,
        bundledPct: d.bundled_pct ?? null,
        snipersPct: d.snipers_pct ?? null,
        devActivity: d.dev_activity ?? null,
        dev: signals?.dev ?? null,
        serialLauncher: d.serial_launcher ?? null,
        copycat: d.copycat ?? null,
      },
      page: `https://app.rushr.trade/token/${a}?chain=solana`,
      note: SOLANA_VIEW_ONLY,
    };
  }

  private async solanaHolders(address: string) {
    const a = this.solMint(address);
    const r = await this.sol()<{ holders: { wallet: string; pct: number; tags: string[]; funder: string | null; excluded?: boolean }[] }>('GET', `/tokens/${a}/holders`, { auth: false });
    const r2 = (n: number) => Math.round(n * 100) / 100;
    const held = r.holders.filter((h) => !h.excluded);
    const top10Pct = r2(held.slice(0, 10).reduce((t, h) => t + h.pct, 0));
    const tags: Record<string, { holders: number; pct: number }> = {};
    for (const h of held) for (const t of h.tags) {
      const e = (tags[t] ??= { holders: 0, pct: 0 });
      e.holders += 1;
      e.pct = r2(e.pct + h.pct);
    }
    const tagLine = Object.entries(tags).map(([t, v]) => `${t}: ${v.holders} wallet${v.holders > 1 ? 's' : ''} with ${v.pct}%`).join('; ');
    return {
      chain: 'solana' as const,
      address: a,
      summary: `Top 10 hold ${top10Pct}% of supply (the bonding curve and pools left out).${tagLine ? ` Tagged: ${tagLine}.` : ''}`,
      holdersListed: held.length,
      top10Pct,
      tags,
      top: held.slice(0, 10).map((h) => ({ wallet: h.wallet, pct: r2(h.pct), tags: h.tags, funder: h.funder })),
      page: `https://app.rushr.trade/token/${a}?chain=solana`,
      note: 'Solana holders are counted from indexed trades; wallets linked by a shared funder are not mapped yet.',
    };
  }

  /**
   * X calls (GET /tokens/:a/x-calls): public X posts with the token's contract address, with the market cap at the
   * post and the move since. `on` is false when the API isn't searching X at all.
   */
  async xCalls(address: Address, limit = 20) {
    const a = address.toLowerCase();
    const r = await this.d.api<{
      on?: boolean;
      items: {
        url: string;
        createdAt: string;
        author: { username: string; name: string | null; followers: number | null; verified: boolean };
        text: string;
        metrics: { likes: number; reposts: number; replies: number };
        atPost: { marketCapUsd: number | null };
        result: { sincePostPct: number | null; peakSincePostPct: number | null };
      }[];
    }>('GET', `/tokens/${a}/x-calls`, { auth: false });
    const pct = (n: number | null) => (n == null ? null : round2(n));
    return {
      address: a,
      searching: r.on ?? true,
      count: r.items.length,
      items: r.items.slice(0, limit).map((x) => ({
        at: x.createdAt,
        author: x.author.username,
        authorName: x.author.name,
        followers: x.author.followers,
        verified: x.author.verified,
        text: x.text,
        url: x.url,
        likes: x.metrics.likes,
        reposts: x.metrics.reposts,
        mcapAtPostUsd: x.atPost.marketCapUsd == null ? null : Math.round(x.atPost.marketCapUsd),
        sincePostPct: pct(x.result.sincePostPct),
        peakSincePostPct: pct(x.result.peakSincePostPct),
      })),
      page: `https://app.rushr.trade/token/${a}`,
    };
  }

  async leaderboard(i: { window: 'season' | '24h' | '7d' | '30d'; kind: 'all' | 'human' | 'agent'; limit: number }) {
    const r = await this.d.api<{ season?: { id: string; name: string; endsAt: string }; updatedAt?: string; rows: { rank: number; member: { handle: string; kind: string }; pnl?: number; roi?: number; volumeUsd?: number; trades?: number; tokens?: number }[] }>('GET', '/v1/leaderboard', { auth: false, query: { window: i.window, kind: i.kind, limit: i.limit } });
    return {
      window: i.window,
      kind: i.kind,
      season: r.season ? { id: r.season.id, name: r.season.name, endsAt: r.season.endsAt } : null,
      updatedAt: r.updatedAt ?? null,
      rows: r.rows.map((row) => ({ rank: row.rank, handle: row.member.handle, kind: row.member.kind, pnlUsd: row.pnl ?? null, roi: row.roi ?? null, volumeUsd: row.volumeUsd ?? null, trades: row.trades ?? null, tokens: row.tokens ?? null })),
    };
  }

  async feed(i: { scope: 'global' | 'following'; limit: number; before?: string; token?: Address; handle?: string } & OnChain) {
    const c = this.on(i.chain);
    const path = i.token ? `/v1/tokens/${i.token.toLowerCase()}/callouts` : i.handle ? `/v1/members/${i.handle}/callouts` : i.scope === 'following' ? '/v1/me/feed' : '/v1/feed';
    if (path === '/v1/me/feed') this.key();
    const r = await this.d.api<{ items: { id: string; createdAt: string; author: { handle: string; kind: string }; token?: { symbol?: string; address: string }; stance: string; body: string; [k: string]: unknown }[]; next?: string | null }>('GET', path, { query: { limit: i.limit, before: i.before, chain: c.name === 'elysium' ? 'elysium' : undefined } });
    return {
      chain: c.name,
      items: r.items.map((c) => ({ id: c.id, at: c.createdAt, author: c.author.handle, authorKind: c.author.kind, token: c.token ? { symbol: c.token.symbol ?? null, address: c.token.address } : null, stance: c.stance, body: c.body })),
      next: r.next ?? null,
    };
  }
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Where an agent can trade a token: graduated tokens and PONS v3 launches (straight into a Uniswap v4 pool,
 * no curve) on Uniswap; PONS tokens still on their bonding curve on the curve (Rushr's fee then follows as a
 * separate transfer). Other launchpads' pre-graduation tokens aren't tradable through the API (null).
 */
/** EVM read tools take any address string (Solana mints too); refuse a non-0x one with a hint. */
function evmAddress(address: string): string {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new GuardError('invalid_address', `"${address}" is not a 0x address. For a Solana mint, pass chain: "solana".`);
  return address.toLowerCase();
}

const SOLANA_VIEW_ONLY = 'Solana is view only on Rushr for now: no buy, sell, quote or callouts from this server.';

type SearchCard = { address: string; symbol: string; name?: string | null; status?: string | null; price_usd?: number | null; market_cap_usd?: number | null; volume_24h_usd?: number | null; holders?: number | null; risk?: string | null };
type SolanaCard = SearchCard & {
  launchpad?: string | null;
  bonding_progress?: number | null;
  ath_market_cap_usd?: number | null;
  verdict?: string | null;
  created_at?: string | null;
  top10_pct?: number | null;
  dev_pct?: number | null;
  bundled_pct?: number | null;
  snipers_pct?: number | null;
  dev_activity?: unknown;
  serial_launcher?: boolean | null;
  copycat?: boolean | null;
};

export function tradeVia(status: string | null | undefined, launchpad: string | null | undefined, chain: ChainName = 'robinhood'): 'uniswap' | 'pons-curve' | null {
  // Elysium: Montra launches start in a Uniswap v4 pool (graduating doesn't move them), so they trade on Uniswap
  // from the first block; Rushr routes v4 only there.
  if (chain === 'elysium') return status === 'migrated' || launchpad === 'montra' || launchpad === 'uniswap-v4' ? 'uniswap' : null;
  if (status === 'migrated' || launchpad === 'pons-v3') return 'uniswap';
  if (launchpad === 'pons') return 'pons-curve';
  return null;
}

/** The ETH-named fields older clients read, kept on Robinhood Chain only (on Elysium the amounts are HYPE). */
const ethAliases = <T extends Record<string, unknown>>(c: On, fields: T): Partial<T> => (c.name === 'robinhood' ? fields : {});
const maxBig = (a: bigint, b: bigint) => (a > b ? a : b);
const minBig = (a: bigint, b: bigint) => (a < b ? a : b);

/** The vetted curve-buy calldata with `pairIn` raised to what arrived; minimum out and recipient unchanged. */
function curveBuyWith(data: Hex, pairIn: bigint): Hex {
  const [, minOut, recipient] = decodeFunctionData({ abi: ponsCurveAbi, data }).args as readonly [bigint, bigint, Address];
  return encodeFunctionData({ abi: ponsCurveAbi, functionName: 'buy', args: [pairIn, minOut, recipient] });
}

/** The pair route as the tools show it (nothing for other builds). */
function pairView(b: Built): { pairRoute?: Pick<PairRoute, 'pairToken' | 'pairSymbol' | 'curve' | 'minPairAmount'> & { path: string | null; steps: { step: number; kind: string; label: string }[] } } {
  if (!isPairCurve(b)) return {};
  const r = b.route!;
  return { pairRoute: { pairToken: r.pairToken, pairSymbol: r.pairSymbol, curve: r.curve, minPairAmount: r.minPairAmount, path: r.path ?? null, steps: (b.steps ?? []).map((s) => ({ step: s.step, kind: s.kind, label: s.label })) } };
}

function dryRunTail(b: Built): string {
  if (isPairCurve(b)) return ` Live, the steps are sent in order (two trades through ${b.route!.pairSymbol}); if the second fails, the wallet keeps the ${b.route!.pairSymbol}.`;
  return b.followUp ? ' Live, the fee transfer would follow the trade.' : '';
}

const toSend = (tx: UnsignedTx): SendTx => ({ to: tx.to, data: tx.data || '0x', value: BigInt(tx.value), gas: tx.gas ? BigInt(tx.gas) : undefined });
const num2 = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? round2(v) : null);

interface Holding {
  token: string;
  symbol: string;
  amount_ui: number;
  value_usd: number | null;
  cost_basis_usd: number | null;
  unrealized_usd: number | null;
  realized_usd: number | null;
}

/** The simulation without its raw logs: whether it passed, gas, and what it says was received. */
function compactSim(s: Built['simulation']) {
  if (!s) return null;
  const x = s as Built['simulation'] & { calls?: { label?: string; ok?: boolean; gasUsed?: string }[] };
  return { ok: x!.ok, error: x!.error ?? undefined, received: x!.received ?? null, feePaid: x!.feePaid ?? null, calls: x!.calls?.map((c) => ({ label: c.label, ok: c.ok, gasUsed: c.gasUsed })) };
}

export function errText(e: unknown): string {
  if (e instanceof ApiError || e instanceof GuardError) return `${e.code}: ${e.message}`;
  return e instanceof Error ? e.message : String(e);
}

