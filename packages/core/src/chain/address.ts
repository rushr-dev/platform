/**
 * Address and transaction-id helpers that work on every chain family.
 *
 * EVM addresses are hex and case-insensitive: Rushr stores them lowercase. Solana addresses are base58 and
 * case-sensitive: lowercasing one turns it into a different (usually invalid) key. Code that accepts an address
 * from a URL or a user should go through `normAddress` / `isAddressOn` instead of `toLowerCase()` and a 0x regex.
 */

export type ChainKind = 'evm' | 'solana';

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const B58_MAP: Record<string, number> = Object.fromEntries([...B58].map((c, i) => [c, i]));

/** Base58 (Bitcoin alphabet) encode. */
export function base58Encode(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  const digits: number[] = [];
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i]!;
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j]! << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let out = '1'.repeat(zeros);
  for (let i = digits.length - 1; i >= 0; i--) out += B58[digits[i]!];
  return out;
}

/** Base58 decode; null on a character outside the alphabet. */
export function base58Decode(s: string): Uint8Array | null {
  let zeros = 0;
  while (zeros < s.length && s[zeros] === '1') zeros++;
  const bytes: number[] = [];
  for (let i = zeros; i < s.length; i++) {
    const v = B58_MAP[s[i]!];
    if (v === undefined) return null;
    let carry = v;
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j]! * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  const out = new Uint8Array(zeros + bytes.length);
  for (let i = 0; i < bytes.length; i++) out[out.length - 1 - i] = bytes[i]!;
  return out;
}

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const EVM_TX = /^0x[0-9a-fA-F]{64}$/;
const B58_RE = /^[1-9A-HJ-NP-Za-km-z]+$/;

export const isEvmAddress = (a: string): boolean => EVM_ADDRESS.test(a);

/** A base58 string that decodes to exactly 32 bytes (a Solana public key: wallet, mint, program or PDA). */
export function isSolanaAddress(a: string): boolean {
  if (a.length < 32 || a.length > 44 || !B58_RE.test(a)) return false;
  return base58Decode(a)?.length === 32;
}

/** A Solana transaction signature: base58 of 64 bytes. */
export function isSolanaSignature(s: string): boolean {
  if (s.length < 64 || s.length > 88 || !B58_RE.test(s)) return false;
  return base58Decode(s)?.length === 64;
}

export function isAddressOn(kind: ChainKind, a: string): boolean {
  return kind === 'solana' ? isSolanaAddress(a) : isEvmAddress(a);
}

/** The stored form of an address: lowercase on EVM, unchanged (trimmed) on Solana. */
export function normAddress(kind: ChainKind, a: string): string {
  const t = a.trim();
  return kind === 'solana' ? t : t.toLowerCase();
}

/** Is `s` a transaction id on this chain family (0x + 64 hex, or a base58 signature)? */
export function isTxId(kind: ChainKind, s: string): boolean {
  return kind === 'solana' ? isSolanaSignature(s) : EVM_TX.test(s);
}
