import { DurableObject } from 'cloudflare:workers';
import postgres, { type Sql } from 'postgres';
import { SOLANA_PROGRAMS, type SolanaTxLogs } from '@rushr/core';
import { solanaDbUrl, type SolanaEnv } from './env';
import { SolanaPipeline, resolveSolanaMetadata, type SolanaBatchStats } from './pipeline';
import { SolanaRpc, solUsd } from './rpc';
import { TrendWindow } from './trending';
import { SignalsThrottle, ensureSolanaIndexes, refreshSolanaSignals } from './signals';

/**
 * The Solana deployment's poller (bound as CHAIN_POLLER in the solana env; its own worker and Durable Object class).
 *
 * Live path: one `logsSubscribe` per program (pump.fun, PumpSwap) on SOLANA_WS_URL. Each notification is a
 * transaction's signature, slot and logs; they're batched for ~1s, decoded and written (solana/pipeline.ts).
 * Gap fill: after a (re)connect, page `getSignaturesForAddress` back to the last signature written for each program
 * and fetch those transactions (bounded: follow-head only, like Elysium's first deploy).
 *
 * The alarm runs every ~2s: it reopens a dropped socket, flushes, and refreshes SOL/USD once a minute.
 * After each batch, the safety signals of the tokens it touched are refreshed in the background (solana/signals.ts:
 * each token at most every few minutes, one run at a time). Token metadata (icon, socials) that couldn't be
 * loaded at launch is retried with backoff from Durable Object storage (`meta:<mint>` keys), not the database.
 * Nothing runs unless SOLANA_INGEST=1 (the feature flag) and the poller isn't paused.
 */

const PROGRAMS = [SOLANA_PROGRAMS.pump, SOLANA_PROGRAMS.pumpAmm] as const;
const ALARM_MS = 2_000;
const FLUSH_MS = 1_000;
/** Most transactions one gap fill fetches per program (~1-2 minutes of pump.fun at peak). */
const GAP_MAX_TXS = 800;
const SOL_USD_EVERY_MS = 60_000;
/** How often the in-memory 1h trending list is saved for /tokens/trending (solana/trending.ts). */
const TRENDING_EVERY_MS = 60_000;
/** Metadata retries: wait 30s, 2m, 8m, 32m after each failure, then give up (the IPFS document never appeared). */
const META_RETRY_BASE_MS = 30_000;
const META_MAX_TRIES = 4;
const META_RETRIES_PER_ALARM = 8;

type MetaRetry = { uri: string; name: string; symbol: string; tries: number; next: number };

type Cursor = Record<string, { signature: string; slot: number }>;

export class SolanaPoller extends DurableObject<SolanaEnv> {
  private sql?: Sql;
  private pipeline?: SolanaPipeline;
  private ws?: WebSocket;
  private connected = false;
  private subs = new Map<number, string>();
  private buffer = new Map<string, SolanaTxLogs>();
  private flushTimer?: ReturnType<typeof setTimeout>;
  private queue: Promise<unknown> = Promise.resolve();
  private solUsdAt = 0;
  private needGapFill = true;
  private indexesReady = false;
  private signalsBusy = false;
  private signalsThrottle = new SignalsThrottle();
  private trend = new TrendWindow();
  private trendAt = 0;
  private stats = {
    notifications: 0,
    batches: 0,
    swaps: 0,
    launches: 0,
    migrations: 0,
    skippedSwaps: 0,
    truncated: 0,
    reconnects: 0,
    signals: 0,
    metaRetries: 0,
    gapTxs: 0,
    lastBatch: null as SolanaBatchStats | null,
    lastError: null as string | null,
  };

  private init(): SolanaPipeline {
    if (!this.pipeline) {
      // Short-lived connections, as in the EVM poller (Neon / Hyperdrive drop idle sockets).
      this.sql = postgres(solanaDbUrl(this.env), { max: 3, fetch_types: false, prepare: false, idle_timeout: 15, max_lifetime: 300, connect_timeout: 10 });
      this.pipeline = new SolanaPipeline(this.sql, new SolanaRpc(this.env.SOLANA_RPC_URL));
    }
    return this.pipeline;
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  async start(): Promise<void> {
    if (this.env.SOLANA_INGEST !== '1') return;
    if (await this.ctx.storage.get<boolean>('paused')) return;
    await this.ctx.storage.put('enabled', true);
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + 100);
  }

  async stop(): Promise<void> {
    await this.ctx.storage.put('enabled', false);
    await this.ctx.storage.deleteAlarm();
    this.ws?.close();
    this.ws = undefined;
  }

  async status() {
    return {
      flag: this.env.SOLANA_INGEST === '1',
      enabled: (await this.ctx.storage.get<boolean>('enabled')) ?? false,
      connected: this.connected,
      subscriptions: [...this.subs.values()],
      buffered: this.buffer.size,
      cursor: (await this.ctx.storage.get<Cursor>('cursor')) ?? null,
      solUsd: this.pipeline?.solUsd ?? null,
      ...this.stats,
    };
  }

  override async alarm(): Promise<void> {
    if (this.env.SOLANA_INGEST !== '1' || !(await this.ctx.storage.get<boolean>('enabled'))) return;
    try {
      const pipeline = this.init();
      if (Date.now() - this.solUsdAt > SOL_USD_EVERY_MS) {
        this.solUsdAt = Date.now();
        await pipeline.setSolUsd(await solUsd(this.env.PYTH_HERMES_URL));
      }
      if (!this.indexesReady) {
        await ensureSolanaIndexes(this.sql!);
        this.indexesReady = true;
      }
      this.openSocket();
      if (this.needGapFill && this.connected) {
        this.needGapFill = false;
        await this.serial(() => this.gapFill());
      }
      await this.retryMetadata();
      if (Date.now() - this.trendAt > TRENDING_EVERY_MS) {
        this.trendAt = Date.now();
        await this.trend.save(this.sql!);
      }
    } catch (err) {
      this.stats.lastError = `${new Date().toISOString()} ${String(err).slice(0, 300)}`;
      console.error('solana poller', err);
    } finally {
      await this.ctx.storage.setAlarm(Date.now() + ALARM_MS);
    }
  }

  private openSocket() {
    if (this.ws) return;
    const url = this.env.SOLANA_WS_URL.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:');
    // Workers open outbound sockets with fetch + Upgrade; the handshake runs inside the alarm.
    this.ctx.waitUntil(
      (async () => {
        try {
          const res = await fetch(url, { headers: { Upgrade: 'websocket' } });
          const ws = res.webSocket;
          if (!ws) throw new Error(`no websocket (HTTP ${res.status})`);
          ws.accept();
          this.ws = ws;
          this.subs.clear();
          ws.addEventListener('message', (e) => this.onMessage(e.data));
          const drop = () => {
            if (this.ws === ws) this.ws = undefined;
            this.connected = false;
            this.needGapFill = true;
            this.stats.reconnects++;
          };
          ws.addEventListener('close', drop);
          ws.addEventListener('error', drop);
          PROGRAMS.forEach((program, i) =>
            ws.send(JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'logsSubscribe', params: [{ mentions: [program] }, { commitment: 'confirmed' }] })),
          );
          this.connected = true;
        } catch (err) {
          this.ws = undefined;
          this.stats.lastError = `${new Date().toISOString()} socket: ${String(err).slice(0, 300)}`;
        }
      })(),
    );
  }

  private onMessage(data: unknown) {
    let msg: {
      id?: number;
      result?: number;
      method?: string;
      params?: { subscription: number; result: { context: { slot: number }; value: { signature: string; err: unknown; logs: string[] | null } } };
    };
    try {
      msg = JSON.parse(typeof data === 'string' ? data : new TextDecoder().decode(data as ArrayBuffer));
    } catch {
      return;
    }
    if (msg.id && typeof msg.result === 'number') {
      this.subs.set(msg.result, PROGRAMS[msg.id - 1] ?? 'unknown');
      return;
    }
    if (msg.method !== 'logsNotification' || !msg.params) return;
    const { context, value } = msg.params.result;
    this.stats.notifications++;
    // A transaction touching both programs arrives once per subscription: keep one.
    if (value.err) return;
    this.buffer.set(value.signature, { signature: value.signature, slot: context.slot, blockTime: null, logs: value.logs, err: value.err });
    const program = this.subs.get(msg.params.subscription);
    if (program) this.ctx.waitUntil(this.noteCursor(program, value.signature, context.slot));
    this.flushTimer ??= setTimeout(() => {
      this.flushTimer = undefined;
      this.ctx.waitUntil(this.serial(() => this.flush()));
    }, FLUSH_MS);
  }

  private pendingCursor: Cursor = {};
  private async noteCursor(program: string, signature: string, slot: number) {
    const cur = this.pendingCursor[program];
    if (!cur || slot >= cur.slot) this.pendingCursor[program] = { signature, slot };
  }

  private async flush() {
    if (!this.buffer.size) return;
    const txs = [...this.buffer.values()];
    this.buffer.clear();
    const cursor = { ...this.pendingCursor };
    const s = await this.init().process(txs);
    this.record(s);
    // Only move the per-program cursor once the batch that contains it is written.
    const stored = (await this.ctx.storage.get<Cursor>('cursor')) ?? {};
    await this.ctx.storage.put('cursor', { ...stored, ...cursor });
    this.queueMetadata(s.newLaunches);
  }

  private record(s: SolanaBatchStats) {
    this.stats.batches++;
    this.stats.swaps += s.swaps;
    this.stats.launches += s.launches;
    this.stats.migrations += s.migrations;
    this.stats.skippedSwaps += s.skippedSwaps;
    this.stats.truncated += s.truncated;
    this.stats.lastBatch = s;
    this.trend.add(s.touched);
    this.refreshSignals(s.touched);
  }

  /**
   * Signals of the tokens a batch touched, in the background. One run at a time: while one is going, later
   * batches' tokens are skipped (they come back on their next trade), so this never queues up behind a slow DB.
   */
  private refreshSignals(touched: SolanaBatchStats['touched']) {
    const sql = this.sql;
    if (this.signalsBusy || !sql || !touched.size) return;
    const tokens = this.signalsThrottle.pick(touched);
    if (!tokens.length) return;
    this.signalsBusy = true;
    this.ctx.waitUntil(
      (async () => {
        try {
          for (const t of tokens) {
            await refreshSolanaSignals(sql, t);
            this.stats.signals++;
          }
        } catch (err) {
          this.stats.lastError = `${new Date().toISOString()} signals: ${String(err).slice(0, 300)}`;
        } finally {
          this.signalsBusy = false;
        }
      })(),
    );
  }

  /** Transactions the socket missed while it was down, back to the last signature written per program. */
  private async gapFill() {
    const stored = (await this.ctx.storage.get<Cursor>('cursor')) ?? {};
    const rpc = new SolanaRpc(this.env.SOLANA_RPC_URL);
    for (const program of PROGRAMS) {
      const until = stored[program]?.signature;
      if (!until) continue; // First start: follow head only.
      const sigs: string[] = [];
      let before: string | undefined;
      while (sigs.length < GAP_MAX_TXS) {
        const page = await rpc.getSignaturesForAddress(program, { until, before, limit: 1000 });
        if (!page.length) break;
        for (const p of page) if (!p.err) sigs.push(p.signature);
        before = page.at(-1)!.signature;
        if (page.length < 1000) break;
      }
      const todo = sigs.slice(0, GAP_MAX_TXS).reverse();
      for (let i = 0; i < todo.length; i += 20) {
        const txs = (await Promise.all(todo.slice(i, i + 20).map((sig) => rpc.getTransactionLogs(sig).catch(() => null)))).filter(
          (t): t is SolanaTxLogs => !!t,
        );
        if (!txs.length) continue;
        const s = await this.init().process(txs);
        this.record(s);
        this.stats.gapTxs += txs.length;
        this.queueMetadata(s.newLaunches);
      }
    }
  }

  /** Icons and socials for new tokens, from their CreateEvent metadata URI (background, best effort). */
  private queueMetadata(launches: SolanaBatchStats['newLaunches']) {
    const sql = this.sql;
    if (!launches.length || !sql) return;
    this.ctx.waitUntil(
      (async () => {
        for (let i = 0; i < launches.length; i += 4) {
          await Promise.all(
            launches.slice(i, i + 4).map(async (l) => {
              if (await resolveSolanaMetadata(sql, l.token, l.uri, l).catch(() => false)) return;
              const retry: MetaRetry = { uri: l.uri, name: l.name, symbol: l.symbol, tries: 1, next: Date.now() + META_RETRY_BASE_MS };
              await this.ctx.storage.put(`meta:${l.token}`, retry);
            }),
          );
        }
      })(),
    );
  }

  /** Retry metadata that wasn't loadable at launch (IPFS documents often appear seconds after the create tx). */
  private async retryMetadata() {
    const sql = this.sql;
    if (!sql) return;
    const now = Date.now();
    const pending = await this.ctx.storage.list<MetaRetry>({ prefix: 'meta:', limit: 200 });
    const due = [...pending].filter(([, r]) => r.next <= now).slice(0, META_RETRIES_PER_ALARM);
    await Promise.all(
      due.map(async ([key, r]) => {
        this.stats.metaRetries++;
        const ok = await resolveSolanaMetadata(sql, key.slice(5), r.uri, r).catch(() => false);
        if (ok || r.tries >= META_MAX_TRIES) await this.ctx.storage.delete(key);
        else await this.ctx.storage.put(key, { ...r, tries: r.tries + 1, next: now + META_RETRY_BASE_MS * 4 ** r.tries });
      }),
    );
  }
}
