import { describe, expect, it } from 'vitest';
import { tradeVia } from '../src/rushr.ts';

describe('tradeVia', () => {
  it('routes graduated tokens and PONS v3 launches through Uniswap', () => {
    expect(tradeVia('migrated', 'pons')).toBe('uniswap');
    expect(tradeVia('migrated', 'doppler')).toBe('uniswap');
    // PONS v3 has no curve: its tokens start in a v4 pool and are never "migrated".
    expect(tradeVia('new', 'pons-v3')).toBe('uniswap');
  });

  it('routes PONS tokens still on their curve to the curve, and nothing else', () => {
    expect(tradeVia('new', 'pons')).toBe('pons-curve');
    expect(tradeVia('bonding', 'pons')).toBe('pons-curve');
    expect(tradeVia('new', 'doppler')).toBeNull();
    expect(tradeVia('new', 'uniswap-v4')).toBeNull();
    expect(tradeVia(null, null)).toBeNull();
  });
});
