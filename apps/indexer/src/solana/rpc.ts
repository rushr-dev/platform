import { base64ToBytes, type SolanaTxLogs } from '@rushr/core';

/**
 * Minimal Solana JSON-RPC client for the Solana indexer (plain fetch, no SDK: it runs in a Worker).
 * Works with any provider; production should use a paid one (Helius recommended), set as SOLANA_RPC_URL.
 */
export class SolanaRpc {
  constructor(private url: string) {}

  async call<T>(method: string, params: unknown[], attempts = 3): Promise<T> {
    let last: unknown;
    for (let i = 0; i < attempts; i++) {
      try {
        const res = await fetch(this.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        });
        if (res.status === 429 || res.status >= 500) throw new Error(`${method}: HTTP ${res.status}`);
        const j = (await res.json()) as { result?: T; error?: { message: string } };
        if (j.error) throw new Error(`${method}: ${j.error.message}`);
        return j.result as T;
      } catch (err) {
        last = err;
        await new Promise((r) => setTimeout(r, 400 * (i + 1)));
      }
    }
    throw last instanceof Error ? last : new Error(String(last));
  }

  getSlot(): Promise<number> {
    return this.call<number>('getSlot', [{ commitment: 'confirmed' }]);
  }

  /** Newest first. `until`: stop at (exclusive) this signature; `before`: start below it. */
  getSignaturesForAddress(address: string, opts: { until?: string; before?: string; limit?: number }) {
    return this.call<{ signature: string; slot: number; err: unknown; blockTime: number | null }[]>('getSignaturesForAddress', [
      address,
      { commitment: 'confirmed', limit: opts.limit ?? 1000, ...(opts.until ? { until: opts.until } : {}), ...(opts.before ? { before: opts.before } : {}) },
    ]);
  }

  /** A transaction's logs in the shape the decoder takes; null when the node doesn't have it (yet). */
  async getTransactionLogs(signature: string): Promise<SolanaTxLogs | null> {
    const t = await this.call<{ slot: number; blockTime: number | null; meta: { err: unknown; logMessages: string[] | null } | null } | null>(
      'getTransaction',
      [signature, { commitment: 'confirmed', encoding: 'json', maxSupportedTransactionVersion: 0 }],
    );
    if (!t?.meta) return null;
    return { signature, slot: t.slot, blockTime: t.blockTime, logs: t.meta.logMessages, err: t.meta.err };
  }

  /** Raw account data (base64) for up to 100 accounts; null entries for accounts that don't exist. */
  async getMultipleAccounts(addresses: string[]): Promise<(Uint8Array | null)[]> {
    const out: (Uint8Array | null)[] = [];
    for (let i = 0; i < addresses.length; i += 100) {
      const r = await this.call<{ value: ({ data: [string, string] } | null)[] }>('getMultipleAccounts', [
        addresses.slice(i, i + 100),
        { commitment: 'confirmed', encoding: 'base64' },
      ]);
      for (const a of r.value) out.push(a ? base64ToBytes(a.data[0]) : null);
    }
    return out;
  }
}

/** Pyth's SOL/USD price feed id (hermes.pyth.network). */
const PYTH_SOL_USD = 'ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d';

/**
 * SOL/USD from Pyth's public Hermes API. pump.fun trades are SOL-quoted, so this one number prices every curve trade
 * (the EVM indexers read native/USD from on-chain native/stable pools instead).
 */
/**
 * SOL/USD: Pyth first, then Coinbase, then Kraken. Pyth's public Hermes started answering 401
 * (Dec 2026), and a missing price blanks every USD value on Solana, so one source is not enough.
 */
export async function solUsd(hermes = 'https://hermes.pyth.network'): Promise<number | null> {
  return (await pythSolUsd(hermes)) ?? (await coinbaseSolUsd()) ?? (await krakenSolUsd());
}

async function coinbaseSolUsd(): Promise<number | null> {
  try {
    const res = await fetch('https://api.coinbase.com/v2/prices/SOL-USD/spot');
    if (!res.ok) return null;
    const usd = Number(((await res.json()) as { data?: { amount?: string } }).data?.amount);
    return Number.isFinite(usd) && usd > 0 ? usd : null;
  } catch {
    return null;
  }
}

async function krakenSolUsd(): Promise<number | null> {
  try {
    const res = await fetch('https://api.kraken.com/0/public/Ticker?pair=SOLUSD');
    if (!res.ok) return null;
    const j = (await res.json()) as { result?: Record<string, { c?: string[] }> };
    const usd = Number(Object.values(j.result ?? {})[0]?.c?.[0]);
    return Number.isFinite(usd) && usd > 0 ? usd : null;
  } catch {
    return null;
  }
}

async function pythSolUsd(hermes: string): Promise<number | null> {
  try {
    const res = await fetch(`${hermes}/v2/updates/price/latest?ids[]=${PYTH_SOL_USD}&parsed=true`);
    if (!res.ok) return null;
    const j = (await res.json()) as { parsed?: { price: { price: string; expo: number } }[] };
    const p = j.parsed?.[0]?.price;
    if (!p) return null;
    const usd = Number(p.price) * 10 ** p.expo;
    return Number.isFinite(usd) ? usd : null;
  } catch {
    return null;
  }
}
