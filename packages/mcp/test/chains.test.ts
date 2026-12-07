import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { parseEther, type Address, type Hex } from 'viem';
import { ConfigError, loadConfig, type ChainName } from '../src/config.ts';
import { GuardError, vetBuild, type Built } from '../src/guards.ts';
import { tradeEntry } from '../src/journal.ts';
import { checkHypeUsd } from '../src/price.ts';
import { createServer } from '../src/server.ts';
import { built, curveBuilt } from './fixtures.ts';
import { API_KEY, clients, connect, fakeApi, fakeChain, KEY, TOKEN, type Body } from './harness.ts';

/** Elysium's Universal Router v2.1.2 (@rushr/trade ELYSIUM_TRADE) and Robinhood Chain's. */
const UR_ELYSIUM = '0xa13f7611115752deb2b13813bdde16a5073e4b45' as Address;
const UR_ROBINHOOD = '0x204faca1764b154221e35c0d20abb3c525710498' as Address;
const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3' as Address;

/** An Elysium build: chain 99901, Elysium's router. */
const elysiumBuilt = (amountIn = 1000n, side: 'buy' | 'sell' = 'buy', over: Partial<Built> = {}) =>
  built({ tx: { chainId: 99901, to: UR_ELYSIUM, data: '0x3593564c' as Hex, value: side === 'buy' ? amountIn.toString() : '0' }, ...over } as never, amountIn, side);

const code = (f: () => void) => {
  try {
    f();
  } catch (e) {
    return e instanceof GuardError ? e.code : String(e);
  }
  return 'accepted';
};

describe('guards per chain', () => {
  it('accepts an Elysium build to Elysium\'s router with chainId 99901', () => {
    expect(code(() => vetBuild(elysiumBuilt(), 'buy', TOKEN as Address, 1000n, { chainId: 99901 }))).toBe('accepted');
  });
  it('accepts an Elysium sell with approvals to the token and Elysium\'s Permit2', () => {
    const b = elysiumBuilt(1000n, 'sell', {
      approvals: [
        { kind: 'erc20', token: TOKEN as Address, spender: PERMIT2, amount: '1000', tx: { to: TOKEN as Address, data: '0x095ea7b3aa' as Hex, value: '0' } },
        { kind: 'permit2', token: TOKEN as Address, spender: UR_ELYSIUM, amount: '1000', tx: { to: PERMIT2, data: '0x87517c45bb' as Hex, value: '0' } },
      ],
    });
    expect(code(() => vetBuild(b, 'sell', TOKEN as Address, 1000n, { chainId: 99901 }))).toBe('accepted');
  });
  it('refuses Robinhood Chain\'s router on Elysium', () => {
    const b = elysiumBuilt(1000n, 'buy', { tx: { chainId: 99901, to: UR_ROBINHOOD, data: '0x' as Hex, value: '1000' } });
    expect(code(() => vetBuild(b, 'buy', TOKEN as Address, 1000n, { chainId: 99901 }))).toBe('refused_unsafe_build');
  });
  it('refuses Elysium\'s router on Robinhood Chain', () => {
    const b = built({ tx: { chainId: 4663, to: UR_ELYSIUM, data: '0x' as Hex, value: '1000' } });
    expect(code(() => vetBuild(b, 'buy', TOKEN as Address, 1000n, { chainId: 4663 }))).toBe('refused_unsafe_build');
    // And with no chain named, Robinhood Chain is assumed.
    expect(code(() => vetBuild(b, 'buy', TOKEN as Address, 1000n))).toBe('refused_unsafe_build');
  });
  it('refuses a build whose chainId is not the chain asked for', () => {
    expect(code(() => vetBuild(built(), 'buy', TOKEN as Address, 1000n, { chainId: 99901 }))).toBe('refused_unsafe_build');
    expect(code(() => vetBuild(elysiumBuilt(), 'buy', TOKEN as Address, 1000n, { chainId: 4663 }))).toBe('refused_unsafe_build');
  });
  it('refuses a PONS curve build on Elysium (curves are Robinhood Chain only)', () => {
    const trader = '0x00000000000000000000000000000000000000aa' as Address;
    const b = curveBuilt('buy', 1000n, trader, TOKEN as Address);
    expect(code(() => vetBuild(b, 'buy', TOKEN as Address, 1000n, { chainId: 99901, trader, curveOnChain: b.quote.pool.curve as Address }))).toBe('refused_unsafe_build');
  });
  it('refuses a chain Rushr does not trade on', () => {
    expect(code(() => vetBuild(built({ tx: { chainId: 1, to: UR_ROBINHOOD, data: '0x' as Hex, value: '1000' } }), 'buy', TOKEN as Address, 1000n, { chainId: 1 }))).toBe('refused_unsafe_build');
  });
});

describe('config per chain', () => {
  it('defaults: robinhood, public RPCs, both APIs and explorers, HYPE reserve', () => {
    const c = loadConfig({});
    expect(c.chain).toBe('robinhood');
    expect(c.apiUrl).toBe('https://api.rushr.trade');
    expect(c.chains.robinhood).toMatchObject({ chainId: 4663, nativeSymbol: 'ETH', apiUrl: 'https://api.rushr.trade', rpcUrl: 'https://rpc.mainnet.chain.robinhood.com', explorerUrl: 'https://robinhoodchain.blockscout.com' });
    expect(c.chains.elysium).toMatchObject({ chainId: 99901, nativeSymbol: 'HYPE', apiUrl: 'https://api-elysium.rushr.trade', rpcUrl: 'https://rpc.elysium.kinetiq.xyz', explorerUrl: 'https://elysium.kinetiq.xyz/explorer', gasReserveWei: parseEther('0.05') });
  });
  it('reads RUSHR_CHAIN, both RPCs and the HYPE reserve', () => {
    const c = loadConfig({ RUSHR_CHAIN: 'Elysium', RUSHR_RPC_URL: 'https://rh.example', RUSHR_ELYSIUM_RPC_URL: 'https://ely.example', RUSHR_GAS_RESERVE_HYPE: '0.2' });
    expect([c.chain, c.chains.robinhood.rpcUrl, c.chains.elysium.rpcUrl, c.chains.elysium.gasReserveWei]).toEqual(['elysium', 'https://rh.example', 'https://ely.example', parseEther('0.2')]);
  });
  it.each([[{ RUSHR_CHAIN: 'base' }], [{ RUSHR_GAS_RESERVE_HYPE: '0.001' }], [{ RUSHR_GAS_RESERVE_HYPE: 'lots' }]])('rejects %j', (env) => {
    expect(() => loadConfig(env)).toThrow(ConfigError);
  });
});

describe('HYPE/USD', () => {
  it('accepts a price in band', () => expect(checkHypeUsd(42.5)).toBe(42.5));
  it.each([null, 0.5, 20_000, Number.NaN])('refuses %s', (p) => expect(code(() => checkHypeUsd(p))).toMatch(/^refused_price_/));
});

describe('journal per chain', () => {
  it('links Elysium trades to the Elysium explorer and the app on Elysium', () => {
    const e = tradeEntry({ agent: { handle: 'a', wallet: '0x1' }, chainId: 99901, token: TOKEN, side: 'buy', usd: 5, hash: '0xabc', context: null, at: new Date(0) });
    expect(e.token.chainId).toBe(99901);
    expect(e.links).toEqual({ token: `https://app.rushr.trade/token/${TOKEN}?chain=elysium`, tx: 'https://elysium.kinetiq.xyz/explorer/tx/0xabc' });
  });
});

/** The fake API with an Elysium chain price and Elysium builds, so trades on chain 99901 pass the guards. */
const elysiumApi = (over: Record<string, (b: Body, n: number) => unknown> = {}) =>
  fakeApi({
    'GET /chain': () => ({ native: { usd: 40 } }),
    'POST /v1/trade/quote': (b) => ({ quote: { ...elysiumBuilt(BigInt(b.amountIn)).quote, priceImpactBps: 100 }, warnings: [], wouldBuild: true }),
    'POST /v1/trade/build': (b) => elysiumBuilt(BigInt(b.amountIn), b.side),
    'POST /v1/trades': () => ({ id: 't_1', status: 'submitted' }),
    ...over,
  });

const hostOf = (api: ReturnType<typeof fakeApi>, method: string, path: string) => api.calls.filter((c) => c.method === method && c.path === path).map((c) => c.host);
const ledgerPosts = (api: ReturnType<typeof fakeApi>) => api.calls.filter((c) => c.method === 'POST' && c.path === '/v1/trades');

describe('the chain argument through the MCP server', () => {
  it('elysium buy: market and trade calls go to api-elysium, the ledger and accounts to the home API, links to the Elysium explorer', async () => {
    const api = elysiumApi();
    const { call, chain } = await connect({}, api, fakeChain({ eth: '1' }));
    const r = await call('buy', { token: TOKEN, usd: 4, chain: 'elysium' });
    expect(r.isError).toBe(false);
    expect(r.json).toMatchObject({ status: 'confirmed', chain: 'elysium', nativeSymbol: 'HYPE', recorded: { ok: true } });
    // $4 at $40/HYPE = 0.1 HYPE.
    expect(Number(r.json.amountInNative)).toBeCloseTo(0.1, 12);
    expect(r.json.amountInEth).toBeUndefined();
    expect(r.json.explorer).toBe(`https://elysium.kinetiq.xyz/explorer/tx/${r.json.hash}`);
    expect(r.json.journal.token.chainId).toBe(99901);
    expect(chain.sent).toHaveLength(1);
    expect(chain.sent[0]!.to).toBe(UR_ELYSIUM);
    for (const [m, p] of [['POST', '/v1/trade/quote'], ['POST', '/v1/trade/build'], ['GET', `/v1/tokens/${TOKEN}/safety`], ['GET', '/chain']] as const) expect(new Set(hostOf(api, m, p))).toEqual(new Set(['api-elysium.rushr.trade']));
    expect(hostOf(api, 'POST', '/v1/trades')).toEqual(['api.rushr.trade']);
    expect(ledgerPosts(api).map((c) => c.body)).toEqual([{ txHash: r.json.hash, chainId: 99901, source: { kind: 'agent' } }]);
    // ETH is never priced for an Elysium trade.
    expect(hostOf(api, 'GET', '/transparency')).toEqual([]);
  });

  it('robinhood buy (the default): everything on api.rushr.trade, ledger post with chainId 4663', async () => {
    const api = fakeApi({ 'POST /v1/trades': () => ({ id: 't_1', status: 'submitted' }) });
    const { call } = await connect({}, api);
    const r = await call('buy', { token: TOKEN, usd: 4 });
    expect(r.json).toMatchObject({ status: 'confirmed', chain: 'robinhood', nativeSymbol: 'ETH', recorded: { ok: true } });
    expect(r.json.amountInEth).toBe(r.json.amountInNative);
    expect(new Set(api.calls.map((c) => c.host))).toEqual(new Set(['api.rushr.trade']));
    expect(ledgerPosts(api).map((c) => c.body)).toEqual([{ txHash: r.json.hash, chainId: 4663, source: { kind: 'agent' } }]);
  });

  it('RUSHR_CHAIN=elysium is the default chain; a call can still pick robinhood', async () => {
    const api = elysiumApi();
    const { call } = await connect({ RUSHR_CHAIN: 'elysium' }, api);
    await call('scan', { column: 'new' }).catch(() => null);
    expect(hostOf(api, 'GET', '/tokens')).toEqual(['api-elysium.rushr.trade']);
    await call('scan', { column: 'new', chain: 'robinhood' }).catch(() => null);
    expect(hostOf(api, 'GET', '/tokens')).toEqual(['api-elysium.rushr.trade', 'api.rushr.trade']);
  });

  it('elysium sell: recorded with chainId 99901 and priced in HYPE', async () => {
    const api = elysiumApi();
    const { call } = await connect({}, api, fakeChain({ eth: '1' }));
    const r = await call('sell', { token: TOKEN, percent: 100, chain: 'elysium' });
    expect(r.json).toMatchObject({ status: 'confirmed', chain: 'elysium', nativeSymbol: 'HYPE' });
    expect(r.json.expectedEthOut).toBeUndefined();
    expect(ledgerPosts(api).map((c) => c.body)).toEqual([{ txHash: r.json.hash, chainId: 99901, source: { kind: 'agent' } }]);
  });

  it('a failed ledger post does not fail the trade', async () => {
    const api = elysiumApi({ 'POST /v1/trades': () => new Response(JSON.stringify({ error: { code: 'bad_chain', message: 'no' } }), { status: 400 }) });
    const { call } = await connect({}, api, fakeChain({ eth: '1' }));
    const r = await call('buy', { token: TOKEN, usd: 4, chain: 'elysium' });
    expect(r.json.status).toBe('confirmed');
    expect(r.json.recorded).toMatchObject({ ok: false });
  });

  it('refuses an Elysium buy whose build goes to Robinhood Chain\'s router; nothing is sent', async () => {
    const api = elysiumApi({ 'POST /v1/trade/build': (b) => built({}, BigInt(b.amountIn)) });
    const { call, chain } = await connect({}, api, fakeChain({ eth: '1' }));
    const r = await call('buy', { token: TOKEN, usd: 4, chain: 'elysium' });
    expect(r.json.error.code).toBe('refused_unsafe_build');
    expect(chain.sent).toHaveLength(0);
    expect(ledgerPosts(api)).toHaveLength(0);
  });

  it('post_callout sends chainId; feed passes ?chain=elysium to the home API', async () => {
    const api = elysiumApi({ 'GET /v1/feed': () => ({ items: [], next: null }) });
    const { call } = await connect({}, api);
    await call('post_callout', { token: TOKEN, stance: 'bullish', body: 'thin float', chain: 'elysium' });
    const post = api.calls.find((c) => c.method === 'POST' && c.path === '/v1/callouts')!;
    expect(post.host).toBe('api.rushr.trade');
    expect(post.body.chainId).toBe(99901);
    expect(hostOf(api, 'GET', `/tokens/${TOKEN}`)[0]).toBe('api-elysium.rushr.trade');
    const f = await call('feed', { chain: 'elysium' });
    expect(f.json.chain).toBe('elysium');
    expect(hostOf(api, 'GET', '/v1/feed')).toEqual(['api.rushr.trade']);
  });

  it('my_status on Elysium reads the HYPE balance from the Elysium chain and keeps the HYPE reserve', async () => {
    const api = elysiumApi();
    const { call } = await connect({}, api, fakeChain({ eth: '1' }));
    const r = await call('my_status', { chain: 'elysium' });
    expect(r.json).toMatchObject({ chain: 'elysium', chainId: 99901, balance: { symbol: 'HYPE', amount: '1', usd: 40, spendable: '0.95', gasReserve: '0.05' } });
  });
});

describe('per-chain RPC', () => {
  it('asks the chain factory for the chain the call names', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rushr-mcp-'));
    const walletFile = join(dir, 'wallet.json');
    writeFileSync(walletFile, JSON.stringify({ privateKey: KEY, handle: 'tester', apiKey: API_KEY }), { mode: 0o600 });
    const asked: ChainName[] = [];
    const io = fakeChain({ eth: '1' });
    const api = elysiumApi();
    const { server } = createServer(loadConfig({ RUSHR_WALLET_FILE: walletFile, RUSHR_STATE_DIR: dir }), { fetch: api.f, sleep: async () => {}, chain: (name) => (asked.push(name), io) });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0' });
    await Promise.all([server.connect(a), client.connect(b)]);
    clients.push(client);
    await client.callTool({ name: 'my_status', arguments: { chain: 'elysium' } });
    await client.callTool({ name: 'my_status', arguments: {} });
    expect(asked).toEqual(['elysium', 'robinhood']);
  });
});
