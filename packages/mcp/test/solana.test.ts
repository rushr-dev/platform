import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { schemas } from '../src/tools.ts';
import { connect, fakeApi, TOKEN } from './harness.ts';

/** Solana is view only: scan, token, holders and search read api-solana; nothing trades there. */
const MINT = '6oSoK74HhaK5oiJT2rw27FXrATnUBrj8y6QrRHzrpump';

const card = {
  address: MINT,
  symbol: 'Godot',
  name: 'Godot',
  status: 'new',
  launchpad: 'pump',
  bonding_progress: 0.46,
  price_usd: 0.0000035,
  market_cap_usd: 3571,
  volume_24h_usd: 66581,
  holders: 185,
  risk: 'medium',
  verdict: 'Medium risk: 15.3% bought in the launch bundle',
  top10_pct: 19.6,
  bundled_pct: 15.3,
};

const solanaApi = () =>
  fakeApi({
    'GET /tokens': () => ({ column: 'new', tokens: [card] }),
    [`GET /tokens/${MINT}`]: () => card,
    [`GET /tokens/${MINT}/signals`]: () => ({ data: { reasons: [{ text: '15.3% bought in the launch bundle', level: 'medium' }], dev: { launches: 4, rugs: 0 } } }),
    [`GET /tokens/${MINT}/holders`]: () => ({
      holders: [
        { wallet: 'Curve1111111111111111111111111111111111111', pct: 60, tags: [], funder: null, excluded: true },
        { wallet: 'A111111111111111111111111111111111111111111', pct: 3, tags: ['sniper'], funder: null },
        { wallet: 'B111111111111111111111111111111111111111111', pct: 2, tags: [], funder: null },
      ],
    }),
    'GET /search': () => ({ tokens: [card] }),
  });

const hosts = (api: ReturnType<typeof fakeApi>) => new Set(api.calls.map((c) => c.host));

describe('Solana (view only)', () => {
  const parse = (tool: keyof typeof schemas, input: unknown) => z.object(schemas[tool]).safeParse(input).success;

  it.each([
    ['token', { address: MINT, chain: 'solana' }, true],
    ['token', { address: TOKEN, chain: 'solana' }, true],
    ['token', { address: 'not-an-address', chain: 'solana' }, false],
    ['holders', { address: MINT, chain: 'solana' }, true],
    ['scan', { column: 'new', chain: 'solana' }, true],
    ['search', { query: 'godot', chain: 'solana' }, true],
    ['search', { query: 'g' }, false],
    // Trading tools never take Solana, and never a mint.
    ['buy', { token: TOKEN, usd: 5, chain: 'solana' }, false],
    ['buy', { token: MINT, usd: 5 }, false],
    ['sell', { token: TOKEN, chain: 'solana' }, false],
    ['quote', { token: TOKEN, side: 'buy', usd: 5, chain: 'solana' }, false],
    ['post_callout', { token: TOKEN, stance: 'bullish', body: 'x', chain: 'solana' }, false],
  ] as const)('%s %j -> %s', (tool, input, expected) => expect(parse(tool, input)).toBe(expected));

  it('buy with chain "solana" says Solana is view only', async () => {
    const { call } = await connect({}, fakeApi());
    const r = await call('buy', { token: TOKEN, usd: 5, chain: 'solana' });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).toMatch(/Solana is view only/);
  });

  it('scan reads api-solana and marks every token untradable', async () => {
    const api = solanaApi();
    const { call } = await connect({}, api);
    const r = await call('scan', { column: 'new', chain: 'solana' });
    expect(r.isError).toBe(false);
    expect(r.json).toMatchObject({ chain: 'solana', tokens: [{ address: MINT, tradeVia: null, venue: 'pump-curve', risk: 'medium' }] });
    expect(r.json.note).toMatch(/view only/);
    expect(hosts(api)).toEqual(new Set(['api-solana.rushr.trade']));
  });

  it('token keeps the mint case and returns the verdict with its reasons', async () => {
    const api = solanaApi();
    const { call } = await connect({}, api);
    const r = await call('token', { address: MINT, chain: 'solana' });
    expect(r.isError).toBe(false);
    expect(r.json).toMatchObject({
      chain: 'solana',
      address: MINT,
      bondingProgress: 0.46,
      safety: { riskLevel: 'medium', bundledPct: 15.3, reasons: [{ level: 'medium' }], dev: { launches: 4 } },
      page: `https://app.rushr.trade/token/${MINT}?chain=solana`,
    });
    expect(api.calls.every((c) => c.path.includes(MINT) && c.host === 'api-solana.rushr.trade')).toBe(true);
  });

  it('holders leaves out the curve and sums tags', async () => {
    const api = solanaApi();
    const { call } = await connect({}, api);
    const r = await call('holders', { address: MINT, chain: 'solana' });
    expect(r.json).toMatchObject({ chain: 'solana', top10Pct: 5, holdersListed: 2, tags: { sniper: { holders: 1, pct: 3 } } });
  });

  it('search on Solana goes to api-solana; on the default chain to the home API', async () => {
    const api = solanaApi();
    const { call } = await connect({}, api);
    const r = await call('search', { query: 'godot', chain: 'solana' });
    expect(r.json).toMatchObject({ chain: 'solana', tokens: [{ address: MINT, symbol: 'Godot' }] });
    await call('search', { query: 'bull' });
    expect(api.calls.filter((c) => c.path === '/search').map((c) => c.host)).toEqual(['api-solana.rushr.trade', 'api.rushr.trade']);
  });

  it('an EVM token call with a mint points at chain "solana"', async () => {
    const { call } = await connect({}, solanaApi());
    const r = await call('token', { address: MINT });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).toMatch(/pass chain: \\"solana\\"/);
  });
});
