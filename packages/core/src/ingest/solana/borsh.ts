import { base58Encode } from '../../chain/address';

/** Thrown when an event is shorter than its layout: older program versions emit fewer trailing fields. */
export class ShortRead extends Error {}

/** A minimal little-endian Borsh reader for Anchor event payloads (only the types Rushr's events use). */
export class BorshReader {
  private o = 0;
  private view: DataView;
  constructor(private buf: Uint8Array) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  get offset(): number {
    return this.o;
  }
  get remaining(): number {
    return this.buf.length - this.o;
  }
  private need(n: number) {
    if (this.o + n > this.buf.length) throw new ShortRead(`need ${n} bytes at ${this.o}, have ${this.remaining}`);
  }
  u8(): number {
    this.need(1);
    return this.buf[this.o++]!;
  }
  bool(): boolean {
    return this.u8() !== 0;
  }
  u16(): number {
    this.need(2);
    const v = this.view.getUint16(this.o, true);
    this.o += 2;
    return v;
  }
  u32(): number {
    this.need(4);
    const v = this.view.getUint32(this.o, true);
    this.o += 4;
    return v;
  }
  u64(): bigint {
    this.need(8);
    const v = this.view.getBigUint64(this.o, true);
    this.o += 8;
    return v;
  }
  i64(): bigint {
    this.need(8);
    const v = this.view.getBigInt64(this.o, true);
    this.o += 8;
    return v;
  }
  bytes(n: number): Uint8Array {
    this.need(n);
    const v = this.buf.subarray(this.o, this.o + n);
    this.o += n;
    return v;
  }
  /** A 32-byte public key, as base58. */
  pubkey(): string {
    return base58Encode(this.bytes(32));
  }
  /** Borsh string: u32 length + UTF-8 bytes. */
  string(): string {
    const n = this.u32();
    return new TextDecoder().decode(this.bytes(n));
  }
  /** Borsh Vec<T>: u32 length + items. */
  vec<T>(item: (r: BorshReader) => T): T[] {
    const n = this.u32();
    const out: T[] = [];
    for (let i = 0; i < n; i++) out.push(item(this));
    return out;
  }
  /** Reads `f`, or returns `fallback` if the payload ends first (fields added in later program versions). */
  optional<T>(f: (r: BorshReader) => T, fallback: T): T {
    const at = this.o;
    try {
      return f(this);
    } catch (e) {
      if (!(e instanceof ShortRead)) throw e;
      this.o = at;
      return fallback;
    }
  }
}

/** Base64 to bytes, without Node's Buffer (runs in Workers and browsers). */
export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
