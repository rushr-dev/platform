import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseEther } from 'viem';
import { ROBINHOOD_CHAIN } from '@rushr/core/chain/robinhood';
import { ELYSIUM } from '@rushr/core/chain/elysium';

/** The chains this server trades on, by the name tools take (`chain: 'robinhood' | 'elysium'`). */
export const CHAIN_NAMES = ['robinhood', 'elysium'] as const;
export type ChainName = (typeof CHAIN_NAMES)[number];
/**
 * Chains the read tools (scan, token, holders, search) take. Solana (pump.fun, PumpSwap) is view only: no wallet,
 * no trades, no callouts from this server yet, so it isn't a ChainName.
 */
export const VIEW_CHAIN_NAMES = ['robinhood', 'elysium', 'solana'] as const;
export type ViewChainName = (typeof VIEW_CHAIN_NAMES)[number];
export const CHAIN_IDS: Readonly<Record<ChainName, number>> = { robinhood: ROBINHOOD_CHAIN.id, elysium: ELYSIUM.id };

/**
 * One chain's settings. Robinhood Chain (4663) pays gas in ETH, Elysium (99901) in HYPE; amounts named `wei` are the
 * native token's base units (18 decimals) on either chain.
 */
export interface ChainConfig {
  name: ChainName;
  chainId: number;
  /** 'ETH' or 'HYPE'. */
  nativeSymbol: string;
  rpcUrl: string;
  explorerUrl: string;
  /**
   * The chain's own Rushr API: market data (`/tokens`, `/tokens/:a`, holders, bubble map, wallets) and trading
   * (`/v1/trade/quote|build`, `/v1/tokens/:a/safety`). Accounts, the trade ledger, callouts, feeds and the
   * leaderboard always live on the home API (`Config.apiUrl`), whatever the chain.
   */
  apiUrl: string;
  /** Native token always left in the wallet for gas. */
  gasReserveWei: bigint;
}

/**
 * Everything the server reads from its environment, parsed once at start-up. Caps can only be set
 * through the environment (the MCP client's config), never by a tool call, so a model can't raise them.
 */
export interface Config {
  /** The home API (https://api.rushr.trade): auth, `/v1/trades`, callouts, feeds, leaderboard, cashback. */
  apiUrl: string;
  /** The chain a tool uses when its call doesn't name one (RUSHR_CHAIN, default robinhood). */
  chain: ChainName;
  chains: Readonly<Record<ChainName, ChainConfig>>;
  /** Solana's Rushr API (view only): pump.fun and PumpSwap tokens, safety verdicts, holders, search. */
  solanaApiUrl: string;
  /** Largest single buy, in USD. */
  maxTradeUsd: number;
  /** Total USD put into buys over any rolling 24 hours. */
  dailyUsd: number;
  /** Build and simulate, never sign or send. */
  dryRun: boolean;
  /** Price impact caused by the trade's size (total minus the pool's fixed tax). */
  maxSizeImpactBps: number;
  /** Total price impact, the pool's fixed tax included. */
  maxTotalImpactBps: number;
  slippageBps: number;
  /** Where the API key (for RUSHR_PRIVATE_KEY wallets) and the daily spend ledger are kept. */
  stateDir: string;
  /** Where create_wallet writes a new keyfile, and where the server looks when no wallet is set: <stateDir>/agent-wallet.json. */
  defaultWalletFile: string;
  privateKey?: string;
  walletFile?: string;
  apiKey?: string;
}

export class ConfigError extends Error {}

const DEFAULTS = {
  apiUrl: 'https://api.rushr.trade',
  elysiumApiUrl: 'https://api-elysium.rushr.trade',
  solanaApiUrl: 'https://api-solana.rushr.trade',
  maxTradeUsd: 10,
  dailyUsd: 50,
  gasReserveEth: '0.001',
  /** HYPE is worth far less than ETH per unit; 0.05 HYPE covers many Elysium transactions. */
  gasReserveHype: '0.05',
  minGasReserveHype: '0.01',
  maxSizeImpactBps: 300,
  maxTotalImpactBps: 500,
  slippageBps: 150,
};

/** Hard ceilings: an env var can lower the impact caps and slippage but not raise them past these. */
export const CEILINGS = { maxSizeImpactBps: 300, maxTotalImpactBps: 500, slippageBps: 500 } as const;

function positive(env: Record<string, string | undefined>, name: string, def: number, max?: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new ConfigError(`${name} must be a positive number (got "${raw}")`);
  if (max !== undefined && n > max) throw new ConfigError(`${name} can't be above ${max} (got ${n})`);
  return n;
}

const truthy = (v: string | undefined) => v !== undefined && /^(1|true|yes|on)$/i.test(v.trim());

/** Parses a native-token reserve, refusing anything below the floor. */
function reserve(env: Record<string, string | undefined>, name: string, def: string, floor: string, symbol: string): bigint {
  const raw = env[name] || def;
  let wei: bigint;
  try {
    wei = parseEther(raw);
  } catch {
    throw new ConfigError(`${name} must be a ${symbol} amount like ${def} (got "${raw}")`);
  }
  if (wei < parseEther(floor)) throw new ConfigError(`${name} can't be below ${floor}`);
  return wei;
}

const trimSlash = (u: string) => u.replace(/\/$/, '');

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const chain = (env.RUSHR_CHAIN?.trim().toLowerCase() || 'robinhood') as ChainName;
  if (!CHAIN_NAMES.includes(chain)) throw new ConfigError(`RUSHR_CHAIN must be ${CHAIN_NAMES.join(' or ')} (got "${env.RUSHR_CHAIN}")`);
  const privateKey = env.RUSHR_PRIVATE_KEY?.trim() || undefined;
  const stateDir = env.RUSHR_STATE_DIR || join(homedir(), '.rushr');
  const defaultWalletFile = join(stateDir, 'agent-wallet.json');
  let walletFile = env.RUSHR_WALLET_FILE?.trim() || undefined;
  if (privateKey && walletFile) throw new ConfigError('Set RUSHR_PRIVATE_KEY or RUSHR_WALLET_FILE, not both');
  // No wallet configured (e.g. installed as a Codex or Claude Code plugin): use the keyfile create_wallet writes, if it exists.
  if (!privateKey && !walletFile && existsSync(defaultWalletFile)) walletFile = defaultWalletFile;
  // RUSHR_API_URL moves the home API, which is also Robinhood Chain's own API.
  const apiUrl = trimSlash(env.RUSHR_API_URL || DEFAULTS.apiUrl);
  return {
    apiUrl,
    chain,
    chains: {
      robinhood: {
        name: 'robinhood',
        chainId: CHAIN_IDS.robinhood,
        nativeSymbol: 'ETH',
        rpcUrl: env.RUSHR_RPC_URL || ROBINHOOD_CHAIN.publicRpc,
        explorerUrl: ROBINHOOD_CHAIN.explorer,
        apiUrl,
        gasReserveWei: reserve(env, 'RUSHR_GAS_RESERVE_ETH', DEFAULTS.gasReserveEth, DEFAULTS.gasReserveEth, 'ETH'),
      },
      elysium: {
        name: 'elysium',
        chainId: CHAIN_IDS.elysium,
        nativeSymbol: 'HYPE',
        rpcUrl: env.RUSHR_ELYSIUM_RPC_URL || ELYSIUM.publicRpc,
        explorerUrl: ELYSIUM.explorer,
        apiUrl: trimSlash(env.RUSHR_ELYSIUM_API_URL || DEFAULTS.elysiumApiUrl),
        gasReserveWei: reserve(env, 'RUSHR_GAS_RESERVE_HYPE', DEFAULTS.gasReserveHype, DEFAULTS.minGasReserveHype, 'HYPE'),
      },
    },
    solanaApiUrl: trimSlash(env.RUSHR_SOLANA_API_URL || DEFAULTS.solanaApiUrl),
    maxTradeUsd: positive(env, 'RUSHR_MAX_TRADE_USD', DEFAULTS.maxTradeUsd),
    dailyUsd: positive(env, 'RUSHR_DAILY_USD', DEFAULTS.dailyUsd),
    dryRun: truthy(env.RUSHR_DRY_RUN),
    maxSizeImpactBps: positive(env, 'RUSHR_MAX_SIZE_IMPACT_BPS', DEFAULTS.maxSizeImpactBps, CEILINGS.maxSizeImpactBps),
    maxTotalImpactBps: positive(env, 'RUSHR_MAX_TOTAL_IMPACT_BPS', DEFAULTS.maxTotalImpactBps, CEILINGS.maxTotalImpactBps),
    slippageBps: positive(env, 'RUSHR_SLIPPAGE_BPS', DEFAULTS.slippageBps, CEILINGS.slippageBps),
    stateDir,
    defaultWalletFile,
    privateKey,
    walletFile,
    apiKey: env.RUSHR_API_KEY?.trim() || undefined,
  };
}

/** What the server tells a client about its configuration. No keys, no paths to key files. */
export function publicConfig(c: Config) {
  return {
    dryRun: c.dryRun,
    maxTradeUsd: c.maxTradeUsd,
    dailyUsd: c.dailyUsd,
    maxSizeImpactBps: c.maxSizeImpactBps,
    maxTotalImpactBps: c.maxTotalImpactBps,
    slippageBps: c.slippageBps,
    defaultChain: c.chain,
    gasReserveEth: Number(c.chains.robinhood.gasReserveWei) / 1e18,
    gasReserveHype: Number(c.chains.elysium.gasReserveWei) / 1e18,
  };
}
