import { keccak256, toHex, type Address, type Hex } from 'viem';
import { BURN_ADDRESSES_COMMON, type ChainConfig, type Launchpad } from './config';

/**
 * Elysium (Kinetiq's L2 settling to HyperEVM), chain id 99901. Arbitrum Orbit (Nitro), gas token HYPE.
 * Chain facts from Kinetiq's docs (elysium.kinetiq.xyz/docs/connecting-to-elysium, /docs/contract-addresses);
 * every DEX and launchpad address below was confirmed on-chain on 2026-11-30.
 * Trading on Elysium goes through Uniswap's official Universal Router v2.1.2 (developers.uniswap.org/deployments.json,
 * 'labs-supported', checked 2026-12-05: same bytecode as Robinhood Chain's v2.1.2, with Elysium's PoolManager and WHYPE
 * compiled in). Trades are built by @rushr/trade (TRADE_CHAINS) and verified by the home indexer's ledger, so the Elysium
 * indexer itself keeps features.trading off: that flag runs the trade backend (ledger sweep, X calls) in this worker.
 */

export const ELYSIUM_TOKENS = {
  WHYPE: '0xba876237b0f021a6c6d852d6c26e107997cc5e81',
  /** Canonical USDC per Kinetiq (6 decimals). Look-alikes exist: match the address, never the symbol. */
  USDC: '0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65',
  /** Kinetiq token; a few Montra launches pair against it. */
  KNTQ: '0xe45a355d9e9cad2ad85f2d03e3ee3102a036acf0',
  /** Montra's token; a few Montra launches pair against it. */
  MONTRA: '0x063f7cc5339f92a5fd7baf3d22233044fda1f327',
} as const satisfies Record<string, Address>;

/**
 * Busiest native-HYPE/USDC v4 pools (currency0 = HYPE, currency1 = USDC), measured 2026-11-30.
 * Hookless pools first: a hook can't skew their price.
 */
export const HYPE_USD_REFERENCE_POOLS: Hex[] = [
  '0x66076fe9d84d5676971f38f4f06c2bbe5eda12ea99a2651b0e659ab6675a2c07', // 0.20%, no hook, ~240 swaps/h
  '0xb3032695ffb0a66e6342876dd2386835471466cb2bb70f341947d98a69e265cc', // 0.30%, no hook, ~190 swaps/h
  '0x1ae8edbaa10136b36eb039dd179de678b11893a16265fece7a56f41cfe0ecd42', // dynamic fee, hook 0x0559ef6b…, ~320 swaps/h
];

export const ELYSIUM_LAUNCHPADS: Launchpad[] = [
  {
    id: 'montra',
    name: 'Montra',
    launcher: '0x38d3ef3a06d18fa3286fb5deafe611be725fcd15',
    hooks: ['0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec'], // the hook's factory() is the launcher
    launchesPer12h: 3200,
    trades: 'v4-swap',
    notes:
      'montramarkets.xyz (montraxyz.xyz is a copycat). One-tx launch: the launcher clones a 1B-supply token with no owner, ' +
      'the hook registers the pool (PoolRegistered) and seeds the whole supply as one-sided LP (PoolSeeded), and the ' +
      "creator's optional buy is a normal v4 Swap in the same tx. Pools use the dynamic-fee flag (0x800000) and tick " +
      'spacing 200, ~95% paired with native HYPE (others MONTRA, KNTQ or another token). The launcher emits ' +
      'TokenLaunched; launch() calldata carries name, symbol, ipfs image, banner, description and socials. ' +
      'The hook emits Graduated(poolId) inside a normal swap: liquidity does not move, the pool stays the same.',
  },
  {
    id: 'uniswap-v4',
    name: 'Uniswap v4 (manual / other hooks)',
    launchesPer12h: 0,
    trades: 'v4-swap',
    notes:
      'Pools with no hook or an unmapped hook. Not mapped yet: Ascend (hook 0xe0def422…, same PoolManager) and ' +
      'Eleos (its own PoolManager 0x5c54a729…, hook 0x86809655…).',
  },
];

/**
 * Montra market caps in HYPE (measured 3 Dec 2026): launches start around 42 HYPE (start tick ~169800) and the
 * hook emits Graduated at ~690 HYPE (8 graduations: 690.6-762.7, the overshoot is the crossing swap).
 * Bonding progress = (cap - start) / (graduation - start).
 */
export const MONTRA_START_MCAP_NATIVE = 42;
export const MONTRA_GRADUATION_MCAP_NATIVE = 690;

/** Montra events (decoded by layout; no verified ABI). */
export const ELYSIUM_TOPICS = {
  /**
   * Montra launcher. topics: [sig, token, creator, third (believed poolId, unconfirmed)];
   * data: preset, flag, flag, supply, startTick, creator, flag, quoteIn (dev buy, 18 dp), tokensOut.
   * Signature: TokenLaunched(address,address,bytes32,uint256,address,bool,uint256,int24,address,bool,uint256,uint256)
   */
  montraTokenLaunched: keccak256(
    toHex('TokenLaunched(address,address,bytes32,uint256,address,bool,uint256,int24,address,bool,uint256,uint256)'),
  ),
  /** Montra hook, emitted inside a normal swap when a pool graduates. topics: [sig, poolId]. */
  montraGraduated: keccak256(toHex('Graduated(bytes32)')),
} as const satisfies Record<string, Hex>;

export const ELYSIUM: ChainConfig = {
  id: 99901,
  slug: 'elysium',
  name: 'Elysium',
  nativeSymbol: 'HYPE',
  nativeDecimals: 18,
  publicRpc: 'https://rpc.elysium.kinetiq.xyz', // shared; production uses Alchemy (ELYSIUM_RPC_URL)
  explorer: 'https://elysium.kinetiq.xyz/explorer',
  blockTimeSeconds: 0.107, // measured over 20,000 blocks on 2026-11-30
  confirmations: 20,
  wrappedNative: ELYSIUM_TOKENS.WHYPE,
  stable: { address: ELYSIUM_TOKENS.USDC, symbol: 'USDC', decimals: 6 },
  priceQuotes: ['0x0000000000000000000000000000000000000000', ELYSIUM_TOKENS.WHYPE, ELYSIUM_TOKENS.USDC],
  nativeUsdReferencePools: HYPE_USD_REFERENCE_POOLS,
  nativeUsdRange: [1, 10_000], // HYPE, not ETH
  uniswap: {
    v4: {
      poolManagers: ['0xe2e105d3f7209a9da11f83ccf3e7398a753823f1'],
      positionManager: '0x1d1c51b9d07fd27d36412a2b66cc23d19eb3e518', // "Uniswap v4 Positions NFT"
      universalRouter: '0xa13f7611115752deb2b13813bdde16a5073e4b45', // Uniswap's UniversalRouter v2.1.2
      quoter: '0x379f556c5a748bd7cc9baf0f7a344094ac1814f5', // Uniswap's V4Quoter
    },
    v3Factories: ['0x29cd8852ff040cfe74fb20277a121ed1293afb41'], // factory() of the busiest USDC v3 pool; venue unconfirmed
    v2Factories: [],
    permit2: '0x000000000022d473030f116ddee9f6b43ac78ba3',
  },
  pairFactories: {
    '0x29cd8852ff040cfe74fb20277a121ed1293afb41': { venue: 'other', kind: 'v3' },
  },
  launchpads: ELYSIUM_LAUNCHPADS,
  v4Platforms: {},
  infraAddresses: [
    '0xe2e105d3f7209a9da11f83ccf3e7398a753823f1', // v4 PoolManager
    '0x1d1c51b9d07fd27d36412a2b66cc23d19eb3e518', // v4 Positions NFT
    '0xa13f7611115752deb2b13813bdde16a5073e4b45', // Uniswap Universal Router v2.1.2 (Rushr's Elysium router): never the trader
    '0x000000000022d473030f116ddee9f6b43ac78ba3', // Permit2
    '0x4337084d9e255ff0702461cf8895ce9e3b5ff108', // ERC-4337 EntryPoint (smart-wallet trades arrive through it)
    '0x8f10b468b06c6fd214b65f87778827f7d113f996', // FOMO router (same address as on Robinhood Chain)
    '0x0000000000000000000000000000000000000000',
    '0x000000000000000000000000000000000000dead',
  ],
  burnAddresses: BURN_ADDRESSES_COMMON,
  features: { stocks: false, trading: false, ponsTax: false, qhooks: false, liftfun: false, fomo: false, x402: false },
};
