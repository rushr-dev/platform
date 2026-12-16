import { describe, expect, it } from 'vitest';
import {
  ALL_CHAINS,
  CHAINS,
  ELYSIUM,
  ROBINHOOD,
  SOLANA,
  base58Decode,
  base58Encode,
  chainKind,
  getAnyChain,
  getChain,
  isAddressOn,
  isEvmAddress,
  isSolanaAddress,
  isSolanaChainId,
  isTxId,
  normAddress,
} from '../src/index';

describe('Solana in the chain registry', () => {
  it('keeps CHAINS and getChain EVM-only', () => {
    expect(Object.keys(CHAINS).map(Number).sort()).toEqual([4663, 99901]);
    expect(() => getChain(SOLANA.id)).toThrow(/Unknown chain/);
    expect(() => getChain('solana')).toThrow(/Unknown chain/);
  });

  it('finds every chain by id or slug through getAnyChain', () => {
    expect(getAnyChain(792703809)).toBe(SOLANA);
    expect(getAnyChain('solana')).toBe(SOLANA);
    expect(getAnyChain('elysium')).toBe(ELYSIUM);
    expect(getAnyChain()).toBe(ROBINHOOD);
    expect(Object.keys(ALL_CHAINS)).toHaveLength(3);
    expect(() => getAnyChain('base')).toThrow(/Unknown chain/);
  });

  it('tells chain families apart', () => {
    expect(chainKind(SOLANA.id)).toBe('solana');
    expect(chainKind('792703809')).toBe('solana');
    expect(chainKind(4663)).toBe('evm');
    expect(chainKind(undefined)).toBe('evm');
    expect(isSolanaChainId(99901)).toBe(false);
  });
});

describe('addresses across chain families', () => {
  const MINT = '2tBf8X2ji87GGxuddXZKabbaR6FEonXnSuDwTXaDG1XY';
  const EVM = '0x0BD7D308F8E1639FAB988DF18A8011F41EACAD73';

  it('round-trips base58', () => {
    const bytes = base58Decode(MINT)!;
    expect(bytes).toHaveLength(32);
    expect(base58Encode(bytes)).toBe(MINT);
    expect(base58Encode(new Uint8Array(32))).toBe('11111111111111111111111111111111');
    expect(base58Decode('0OIl')).toBeNull();
  });

  it('never lowercases a Solana address, and still lowercases EVM ones', () => {
    expect(normAddress('solana', ` ${MINT} `)).toBe(MINT);
    expect(normAddress('evm', EVM)).toBe(EVM.toLowerCase());
    // Lowercased base58 still parses, but as a different key: the bug lowercasing would cause, silently.
    expect(Buffer.from(base58Decode(MINT.toLowerCase())!).equals(Buffer.from(base58Decode(MINT)!))).toBe(false);
  });

  it('validates by family', () => {
    expect(isSolanaAddress(MINT)).toBe(true);
    expect(isSolanaAddress('So11111111111111111111111111111111111111112')).toBe(true);
    expect(isSolanaAddress(EVM)).toBe(false);
    expect(isEvmAddress(EVM)).toBe(true);
    expect(isAddressOn('solana', MINT)).toBe(true);
    expect(isAddressOn('evm', MINT)).toBe(false);
  });

  it('recognises transaction ids', () => {
    expect(isTxId('solana', '2tvnoL17RYFKxWQc5HKd6NrdDyiBRrvQKAxXZz27omRXVeHhowc6mvVz2rALzdMTbTY4oZMedzWTENqwKxBsueGm')).toBe(true);
    expect(isTxId('solana', MINT)).toBe(false);
    expect(isTxId('evm', `0x${'ab'.repeat(32)}`)).toBe(true);
  });
});
