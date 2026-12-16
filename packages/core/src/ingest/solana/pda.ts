import { ed25519 } from '@noble/curves/ed25519';
import { sha256 } from '@noble/hashes/sha2';
import { base58Decode, base58Encode } from '../../chain/address';
import { SOLANA_PROGRAMS } from '../../chain/solana';

const PDA_MARKER = new TextEncoder().encode('ProgramDerivedAddress');

function onCurve(bytes: Uint8Array): boolean {
  try {
    ed25519.ExtendedPoint.fromHex(bytes);
    return true;
  } catch {
    return false;
  }
}

/** Solana's findProgramAddress: the first bump (255 down) whose hash is off the ed25519 curve. */
export function findProgramAddress(seeds: Uint8Array[], programId: string): { address: string; bump: number } {
  const program = base58Decode(programId);
  if (!program || program.length !== 32) throw new Error(`bad program id ${programId}`);
  for (let bump = 255; bump >= 0; bump--) {
    const parts = [...seeds, Uint8Array.of(bump), program, PDA_MARKER];
    const buf = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of parts) {
      buf.set(p, o);
      o += p.length;
    }
    const h = sha256(buf);
    if (!onCurve(h)) return { address: base58Encode(h), bump };
  }
  throw new Error('no viable bump');
}

const curveCache = new Map<string, string>();
const BONDING_CURVE = new TextEncoder().encode('bonding-curve');

/** The pump.fun bonding-curve account of a mint (PDA ["bonding-curve", mint]). Cached: it never changes. */
export function pumpBondingCurve(mint: string): string {
  let c = curveCache.get(mint);
  if (!c) {
    const m = base58Decode(mint);
    if (!m || m.length !== 32) throw new Error(`bad mint ${mint}`);
    c = findProgramAddress([BONDING_CURVE, m], SOLANA_PROGRAMS.pump).address;
    if (curveCache.size > 100_000) curveCache.clear();
    curveCache.set(mint, c);
  }
  return c;
}
