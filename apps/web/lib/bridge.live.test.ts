/**
 * LIVE (read-only): Relay quotes for the bridge's routes, run through quoteBridge so they pass the same safety checks
 * the app applies before signing. Nothing is signed or sent. Skipped unless LIVE=1:
 *
 *   LIVE=1 pnpm --filter @rushr/web exec vitest run lib/bridge.live.test.ts
 */
import { describe, expect, it } from 'vitest';
import { BRIDGE_CHAINS as C, quoteBridge, type BridgeAsset, type BridgeChainSlug } from './bridge';

const wallet = '0x00000000000000000000000000000000b0b0b0b0' as const;
const ROUTES: [BridgeChainSlug, BridgeChainSlug, BridgeAsset, bigint][] = [
  ['robinhood', 'elysium', 'native', 3n * 10n ** 15n],
  ['elysium', 'robinhood', 'native', 10n ** 17n],
  ['ethereum', 'robinhood', 'native', 3n * 10n ** 15n],
  ['ethereum', 'elysium', 'stable', 5_000_000n],
  ['robinhood', 'ethereum', 'stable', 5_000_000n],
  ['elysium', 'ethereum', 'native', 10n ** 17n],
];

describe.skipIf(process.env.LIVE !== '1')('live bridge quotes', () => {
  for (const [f, t, a, amount] of ROUTES)
    it(`${f} -> ${t} (${a})`, async () => {
      const q = await quoteBridge({ from: C[f], to: C[t], assetIn: a, assetOut: a, amount, wallet });
      console.log(`${f} -> ${t} ${a}: out ${q.amountOutFormatted} ($${q.amountOutUsd}) fees $${q.feesUsd?.toFixed(3)} ~${q.seconds}s ${q.txs.map((x) => x.kind).join('+')}`);
      expect(q.amountOut).toBeGreaterThan(0n);
      expect(q.txs.at(-1)!.kind).toBe('deposit');
    }, 30_000);
});
