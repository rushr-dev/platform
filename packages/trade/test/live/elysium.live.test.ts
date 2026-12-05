/**
 * LIVE (read-only): Montra tokens on Elysium, quoted and simulated through Uniswap's Universal Router v2.1.2 on
 * Elysium with the Rushr fee going to the Elysium treasury. Nothing is signed or broadcast. Skipped unless LIVE=1:
 *
 *   ELYSIUM_RPC_URL=<rpc> pnpm --filter @rushr/trade test:live
 *
 * Without ELYSIUM_RPC_URL it uses the public RPC (rate-limited).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPublicClient, http, type Address, type PublicClient } from 'viem';
import { elysiumChain } from '../../src/chain';
import { fetchApiPools } from '../../src/api-pools';
import { setTradeChain } from '../../src/config';
import { quickBuy, quickSell } from '../../src/quick';

const LIVE = process.env.LIVE === '1';
const API = 'https://api-elysium.rushr.trade';
const client = createPublicClient({ chain: elysiumChain, transport: http(process.env.ELYSIUM_RPC_URL), batch: { multicall: true } }) as PublicClient;
const trader: Address = '0x00000000000000000000000000000000b0b0b0b0';

async function busiestMontraTokens(n: number): Promise<Address[]> {
  const res = await fetch(`${API}/tokens?column=migrated&launchpad=montra&limit=30`, { signal: AbortSignal.timeout(15_000) });
  const { tokens } = (await res.json()) as { tokens: { address: Address; volume_24h_usd: number | null }[] };
  return tokens.sort((a, b) => (b.volume_24h_usd ?? 0) - (a.volume_24h_usd ?? 0)).slice(0, n).map((t) => t.address);
}

async function discover(token: Address) {
  const h = (await (await fetch(`${API}/tokens/${token}`, { signal: AbortSignal.timeout(15_000) })).json()) as { main_pool?: `0x${string}`; created_block?: string };
  return { mainPool: h.main_pool ?? null, createdBlock: h.created_block ? BigInt(h.created_block) : undefined, apiPools: await fetchApiPools(token, { apiUrl: API }) };
}

describe.skipIf(!LIVE)('live Montra trades on Elysium', () => {
  beforeAll(() => setTradeChain(99901));
  afterAll(() => setTradeChain(4663));

  it('buys and sells quote and simulate through the Elysium router', async () => {
    let checked = 0;
    for (const token of await busiestMontraTokens(5)) {
      if (checked === 2) break;
      const d = await discover(token);
      const buy = await quickBuy(client, { token, ethWei: 10n ** 16n, trader }, { discover: d, acknowledgedHighRisk: true, assume: { ethWei: 10n ** 18n } });
      if (buy.blockers.length) continue; // a dead or drained pool; try the next one
      expect(buy.quote!.pool.venue).toBe('uniswap-v4');
      expect(buy.quote!.amountOut).toBeGreaterThan(0n);
      expect(buy.warnings.join(' ')).not.toMatch(/simulation unavailable/i);
      const sell = await quickSell(client, { token, trader, amount: buy.quote!.amountOut / 2n }, { discover: d, simulate: false, assume: { ethWei: 10n ** 18n, tokenWei: buy.quote!.amountOut } });
      expect(sell.quote?.amountOut ?? 0n, JSON.stringify(sell.blockers)).toBeGreaterThan(0n);
      checked++;
    }
    expect(checked).toBe(2);
  }, 120_000);
});
