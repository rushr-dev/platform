import { describe, expect, it } from 'vitest';
import { copyHref, readCopyIntent, withoutCopyParams } from './copy';

describe('copy links', () => {
  it('builds a prefilled buy link on the right chain', () => {
    expect(copyHref({ chainId: 4663, token: '0xABC', usd: 10, from: 'alice' })).toBe('/token/0xabc?buy=10&from=alice');
    expect(copyHref({ token: '0xabc', usd: 25 })).toBe('/token/0xabc?buy=25');
    expect(copyHref({ chainId: 99901, token: '0xabc', usd: 10, from: 'bob' })).toBe('/token/0xabc?buy=10&from=bob&chain=elysium');
  });

  it('reads the intent back, and ignores bad values', () => {
    expect(readCopyIntent('?buy=10&from=Alice')).toEqual({ usd: '10', from: 'alice' });
    expect(readCopyIntent('?buy=10&from=<script>')).toEqual({ usd: '10', from: null });
    expect(readCopyIntent('?buy=0')).toBeNull();
    expect(readCopyIntent('?buy=1e9')).toBeNull();
    expect(readCopyIntent('?pnl=alice')).toBeNull();
  });

  it('drops only the copy params', () => {
    expect(withoutCopyParams('https://app.rushr.trade/token/0xabc?buy=10&from=alice&chain=elysium')).toBe('/token/0xabc?chain=elysium');
    expect(withoutCopyParams('https://app.rushr.trade/token/0xabc?buy=10')).toBe('/token/0xabc');
  });
});
