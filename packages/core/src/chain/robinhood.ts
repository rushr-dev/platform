import { parseAbi, type Address, type Hex } from 'viem';
import type { ChainConfig, Launchpad, LaunchpadId } from './config';

/**
 * Robinhood Chain contract registry for the indexer.
 * Every entry was confirmed on-chain on 2026-11-11 — see docs/chain-recon.md for decoded examples.
 * Addresses are lowercase.
 */

export const ROBINHOOD_CHAIN = {
  id: 4663,
  name: 'Robinhood Chain',
  nativeSymbol: 'ETH',
  publicRpc: 'https://rpc.mainnet.chain.robinhood.com',
  explorer: 'https://robinhoodchain.blockscout.com',
  /** Measured average over 10,000 blocks. Arbitrum Orbit (Nitro). */
  blockTimeSeconds: 0.11,
  /** Nitro L2 blocks don't reorg in practice before L1 posting; keep a small safety margin. */
  confirmations: 20,
} as const;

export const NATIVE_ETH: Address = '0x0000000000000000000000000000000000000000';

export const QUOTES = {
  WETH: '0x0bd7d308f8e1639fab988df18a8011f41eacad73',
  USDG: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', // Global Dollar, 6 decimals
} as const satisfies Record<string, Address>;

/** Quotes we price memecoins against. Doppler also pairs agent coins with tokenized stocks (see STOCK_QUOTES). */
export const PRICE_QUOTES: Address[] = [NATIVE_ETH, QUOTES.WETH, QUOTES.USDG];

/** Robinhood stock tokens seen as Doppler numeraires. Not exhaustive: the indexer should treat
 *  any token emitting TransferWithScaledUI as a stock token. */
export const STOCK_QUOTES = {
  SPCX: '0x4a0e65a3eccec6dbe60ae065f2e7bb85fae35eea',
  TTWO: '0x5e81213613b6b86eab4c6c50d718d34359459786',
  NVDA: '0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec',
} as const satisfies Record<string, Address>;

/** Most active native-ETH/USDG v4 pools (currency0 = ETH). Swaps here give the on-chain ETH/USD price. */
export const ETH_USD_REFERENCE_POOLS: Hex[] = [
  '0xa791e5169faf703c0b63fd9552c33ec1128a773a00f5dc33a640da62a022cd35', // dynamic fee, ~1,000 swaps/h
  '0x24107d152f14a76d292123265ae3f3c71f863fc2f4ef7ba49d64e78d28ea379e', // 0.01%
  '0x387bf619da4d3fb62bb276482693dba1b9b3520f573cabdfe033384a24125982', // 0.05%
];

export const UNISWAP = {
  v4: {
    poolManager: '0x8366a39cc670b4001a1121b8f6a443a643e40951',
    positionManager: '0x58daec3116aae6d93017baaea7749052e8a04fa7',
    universalRouter: '0x8876789976decbfcbbbe364623c63652db8c0904',
    quoter: '0x8dc178efb8111bb0973dd9d722ebeff267c98f94',
  },
  v3: {
    factories: ['0x1f7d7550b1b028f7571e69a784071f0205fd2efa', '0xe7fef2bc860b25bbdeb6f6ab96d88baaa77ddad7'],
  },
  v2: {
    factories: ['0x8bceaa40b9acdfaedf85adf4ff01f5ad6517937f', '0x0d1ebb179cdbca88d74c923c4255cb2b17474afd'],
  },
  permit2: '0x000000000022d473030f116ddee9f6b43ac78ba3',
} as const;

/**
 * Factories of v3-style (concentrated liquidity) and v2-style pools, mapped to the venue name
 * DexScreener uses. Confirmed 2026-11-12 from PONS pools (token0/token1/factory on each pool).
 * Pools of unlisted factories are still indexed (venue 'other'): every Uniswap v3 fork emits the
 * same Swap event, so discovery goes by the event and the pool's token0()/token1(), not the factory.
 */
export const PAIR_FACTORIES: Record<Address, { venue: string; kind: 'v3' | 'v2' }> = {
  '0x1f7d7550b1b028f7571e69a784071f0205fd2efa': { venue: 'uniswap', kind: 'v3' },
  '0xe7fef2bc860b25bbdeb6f6ab96d88baaa77ddad7': { venue: 'uniswap', kind: 'v3' },
  '0x8bceaa40b9acdfaedf85adf4ff01f5ad6517937f': { venue: 'uniswap', kind: 'v2' },
  '0x0d1ebb179cdbca88d74c923c4255cb2b17474afd': { venue: 'uniswap', kind: 'v2' },
  '0xe0c4ceb92d08ca985bb70fe0a22feb121a9854a8': { venue: 'ramses', kind: 'v3' },
  '0xc63d7338c178e805c544b8f897066bd3bbcbe136': { venue: 'aero', kind: 'v3' }, // Slipstream-style CL
  '0x1ac9db4a2608ba45d6127b1737949b51bb54b7f3': { venue: 'up', kind: 'v3' },
  '0xaa5865dc3a60b25d305226d66fd573021f0d8ffb': { venue: 'topaz', kind: 'v3' },
  '0xdedb80903df19f9db9b393eb66e07511cb9abda2': { venue: 'nami', kind: 'v3' },
  '0xece6ecd61177336ea6fb9b17937ac439d85ee20b': { venue: 'giga', kind: 'v3' }, // PancakeSwap v3 events
  '0xea561e058313b96011e5070ca7d0f027a44e3748': { venue: 'robinswap', kind: 'v3' },
};

export const ABIS = {
  erc20: parseAbi([
    'event Transfer(address indexed from, address indexed to, uint256 value)',
    'function name() view returns (string)',
    'function symbol() view returns (string)',
    'function decimals() view returns (uint8)',
    'function totalSupply() view returns (uint256)',
  ]),
  v4PoolManager: parseAbi([
    'event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)',
    'event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)',
    'event ModifyLiquidity(bytes32 indexed id, address indexed sender, int24 tickLower, int24 tickUpper, int256 liquidityDelta, bytes32 salt)',
  ]),
  v3: parseAbi([
    'event PoolCreated(address indexed token0, address indexed token1, uint24 indexed fee, int24 tickSpacing, address pool)',
    'event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)',
  ]),
  /** PancakeSwap v3 forks add protocol fees to the Swap event (same first words as Uniswap v3). */
  pancakeV3: parseAbi([
    'event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint128 protocolFeesToken0, uint128 protocolFeesToken1)',
  ]),
  v2: parseAbi([
    'event PairCreated(address indexed token0, address indexed token1, address pair, uint256)',
    'event Swap(address indexed sender, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out, address indexed to)',
    'event Sync(uint112 reserve0, uint112 reserve1)',
  ]),
  dopplerAirlock: parseAbi([
    'event Create(address asset, address indexed numeraire, address initializer, address poolOrHook)',
    'event Migrate(address indexed asset, address indexed pool)',
  ]),
} as const;

/** Event topics for launchpads without public ABIs (decoded by layout, see docs/chain-recon.md). */
export const TOPICS = {
  /** lift.fun launch. topics: [sig, token, creator, poolId]; data: quote, ..., name, symbol, metadataUri */
  liftLaunch: '0x6f0c466814ca3040318951d80aafb489060ae72ecdfc7cd1d5678ca5d8038c0e',
  /** lift.fun creator's initial buy, same tx as launch. topics: [sig, token, creator]; data: ethIn, tokensOut */
  liftDevBuy: '0x34b6bd41bb4087aa5e8294323c3f441554c538e0b5107fc056bd9ce45654083d',
  /** PONS launch. topics: [sig, token, curve, creator?]; data: creator?, ethIn (dev buy), tokensOut */
  ponsLaunch: '0xdcacba5e347ae7abd91cb519eb877af8fa7774e347b85dd3ddcd24a2ba8cdf37',
  /**
   * PONS v2 launch (PonsV2LaunchDeployer 0x3711cea4…, emitted by the migrator 0x7ed598bc…). Same topics as
   * ponsLaunch [sig, token, curve, creator]; data: 0, 0, graduation threshold. The curve emits ponsBuy/ponsSell.
   */
  ponsV2Launch: '0x8d4aad4953d0ca700d468f3753aa14432d1b35b43ec6409f051fb6aa43a89607',
  /** PONS curve buy (emitted by the per-token curve). topics: [sig, buyer, recipient]; data: ethIn, tokensOut, fee, fee */
  ponsBuy: '0xec36bf571f136799e8dc0b0b8bea4b04d8bd3d43de838aab0d5fc21d4cbfc455',
  /** PONS curve sell. topics: [sig, seller, recipient]; data: tokensIn, ethOut, fee, fee */
  ponsSell: '0x8113d738abdcb6b38357e9d53a54a7157861a09031b453651f0fe7fe151f59df',
  /** PONS curve graduation (emitted by the curve). data: [ponsMigrator, ethRaised, tokensMigrated]. Liquidity moves to a v4 pool with the PONS v2 hook in the same tx. */
  ponsGraduate: '0xf8d37a90738ae063b8b8058b66f5880cf3cf7ab0c5d4fa78219696591dfbfb67',
  /** Uniswap v3 Swap, also emitted by Ramses, Aero CL, up, Topaz, Nami and other v3 forks. topics: [sig, sender, recipient]; data: amount0, amount1 (int256, pool side), sqrtPrice, liquidity, tick */
  v3Swap: '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67',
  /** PancakeSwap v3 Swap (v3 layout plus two protocol-fee words). */
  pancakeV3Swap: '0x19b47279256b2a23a1665c810c8d55a1758940ee09377d4f8d26497a3577dc83',
  /** Uniswap v2 Swap. topics: [sig, sender, to]; data: amount0In, amount1In, amount0Out, amount1Out */
  v2Swap: '0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822',
  /** Robinhood stock tokens emit this alongside Transfer. */
  transferWithScaledUI: '0x37e7f0db430edc9dd31bc66f25f8449353aa0818f503b906747dd8f286cd3802',
} as const satisfies Record<string, Hex>;

export type { Launchpad, LaunchpadId } from './config';

export const LAUNCHPADS: Launchpad[] = [
  {
    id: 'doppler',
    name: 'Doppler (Orbofi and other frontends)',
    launcher: '0xeb7c034704ef8dcd2d32324c1545f62fb4ad0862', // Airlock; calls arrive via proxy 0x1eef016f…
    hooks: ['0x4e3468951d49f2eea976ed0d6e75ffcb44a9a544'], // DopplerHookInitializer
    launchesPer12h: 251,
    trades: 'v4-swap',
    notes:
      'Airlock emits Create(asset, numeraire, initializer, poolOrHook) and Migrate on graduation. Numeraire can be WETH, USDG or a stock token. Liquidity is a ladder of v4 positions (curve).',
  },
  {
    id: 'pons',
    name: 'PONS',
    launcher: '0xe33e9e479df8802cb0866d5d05258bec4cf62948',
    // PONS v2 hook: graduated tokens trade in a v4 pool with this hook (curve graduates at ~4.2 ETH).
    hooks: ['0xe5e702641ea86f4ae6cc3cdaed2b886f976be044'],
    launchesPer12h: 215,
    trades: 'pons-curve',
    notes:
      'Each token gets its own curve contract (ponsLaunch topic[2]); trades are ponsBuy/ponsSell from that curve. At ~4.2 ETH the curve emits ponsGraduate and liquidity moves to a v4 pool with the PONS v2 hook (migrator 0x7ed598bc…).',
  },
  {
    id: 'pons-v3',
    name: 'PONS v3',
    // PONS v3 (2 Dec 2026): no bonding curve. The launcher creates the token, initializes a v4 pool on this hook
    // (0% LP fee, tick spacing 200, quoted in ETH, USDG or a stock token) and locks the liquidity, all in one tx.
    // Same owner as the PONS v2 contracts (0x263ed295…). Tokens trade on that v4 pool from their first block.
    launcher: '0x134216de473810945cd63d6c874e7a5c42e64ced',
    hooks: ['0xb496109611aafb4f4b3792fff19f7bc80e5d65cc'],
    launchesPer12h: 90,
    trades: 'v4-swap',
    notes:
      'Direct-to-Uniswap launches: never on a curve, never "migrated". The hook takes the creator fee in the quote token. Kept apart from `pons` because code treats an unmigrated `pons` token as curve-traded.',
  },
  {
    id: 'liftfun',
    name: 'lift.fun',
    launcher: '0xc739229dc490ee67f3472604f4addd57178489c6',
    hooks: ['0x2c668601193e4a081dd82604785e436aff6a2acc'],
    launchesPer12h: 84,
    trades: 'v4-swap',
    notes: 'Paired with WETH. Launch event carries name, symbol and metadata URI (api.lift.fun).',
  },
  {
    id: 'qhooks',
    name: 'QHooks',
    // Each QHooks launch factory is also its pools' hook (from QHooks' list_launches: `factory` = `key.hooks`).
    launcher: '0x023623568f41c032ec2f4bba368dbafc123160cc',
    hooks: ['0x023623568f41c032ec2f4bba368dbafc123160cc', '0x34ac8c4e6ca3d5b70a5321b648d0db9451c060cc'],
    launchesPer12h: 2,
    trades: 'v4-swap',
    notes:
      'qhooks.com. Launch pools are WETH-priced v4 pools with a QHooks hook; a launch bonds at a target price (progressBps / targetBps from list_launches). Rushr routes their trades through the QHooks fee router (packages/trade/src/qhooks.ts) and reads progress in apps/indexer/src/qhooks-sync.ts.',
  },
  {
    id: 'vorta',
    name: 'Vorta (single deployer bot)',
    launcher: '0xa24bcd15e71d46ea8c14adcad6eb2232f041105a',
    hooks: ['0x177dff3c65266de4f22e57221944154628be28c4'],
    launchesPer12h: 73,
    trades: 'v4-swap',
    notes: 'All launches from one deployer (0xd0f555a7…). Likely spam; flag as serial launcher.',
  },
  {
    id: 'uniswap-v4',
    name: 'Uniswap v4 (manual / other hooks)',
    launchesPer12h: 781,
    trades: 'v4-swap',
    notes: 'Pools with no hook or an unknown hook. Index only when one side is ETH/WETH/USDG and the other is a fresh token.',
  },
];

/** Smaller single-deployer v4 launchers seen (hook → launcher). Classified as 'uniswap-v4' for now. */
export const MINOR_V4_LAUNCHERS: Record<Address, Address> = {
  '0x0af57f62982d03066ef917acad87f771c06528ec': '0xd7e538e98a208fd19e46bc549ff4710c33664e18',
  '0x15e5e7206c661a1e881f5cd33a94eaf2328fa8cc': '0xaa7a943666b72a305a53962dd5b28c5f9d8a37a7',
  '0x48b8f6ad3a1b4aa477314c9a23035b8f84dde8cc': '0xd3f2cc1731b7fd17f28798835c2e02f0a1839a94',
  '0x745d717620052a97a22deee2e5eba59583f3e0cc': '0x16cf6788b762ee8969744586ed16fc5705140dd7',
};

/**
 * Launch platforms that go straight to a v4 pool with their own hook (no curve), identified from the
 * pool's hook (factory names from verified contracts on Blockscout). They stay launchpad 'uniswap-v4' for
 * columns and filters; this only labels them (cards' `platform`).
 */
export const V4_PLATFORMS: Record<Address, { id: string; name: string }> = {
  '0x0af57f62982d03066ef917acad87f771c06528ec': { id: 'fobo', name: 'Fobo' }, // FoboHook, FoboFactory 0xd7e538e9…
  '0x48b8f6ad3a1b4aa477314c9a23035b8f84dde8cc': { id: 'clanker', name: 'Clanker' }, // Clanker 0xd3f2cc17…
  '0x15e5e7206c661a1e881f5cd33a94eaf2328fa8cc': { id: 'uniswap-launch-factory', name: 'UniswapLaunchFactoryV3' }, // single deployer
};

/** Contracts that move tokens on behalf of users; never treat them as the trader or a holder cluster. */
/** Burn addresses: tokens sent here are out of circulation (reported as burntPct, never as a holder). */
export const BURN_ADDRESSES: Address[] = [
  '0x0000000000000000000000000000000000000000',
  '0x000000000000000000000000000000000000dead',
  '0xdead000000000000000042069420694206942069',
];

/**
 * Whether `eth_getCode` output is a real contract (pool, locker, vesting, hook...). EOAs have no code;
 * EIP-7702 delegated EOAs have exactly 23 bytes (0xef0100 + a 20-byte address) and are still people.
 * null = unknown (the call failed).
 */
export function isContractCode(code: string | null | undefined): boolean | null {
  if (code == null) return null;
  return (code.length - 2) / 2 > 23;
}

export const INFRA_ADDRESSES: Address[] = [
  UNISWAP.v4.poolManager,
  UNISWAP.v4.positionManager,
  UNISWAP.v4.universalRouter,
  '0x204faca1764b154221e35c0d20abb3c525710498', // Universal Router (current; the one Rushr builds swaps for)
  UNISWAP.permit2,
  '0x5ff137d4b0fdcd49dca30c7cf57e578a026d2789', // ERC-4337 EntryPoint v0.6
  // Routers the FOMO app trades through (curve and pool trades): they receive the token and forward it to
  // the user in the same tx, so they are never the trader. Seen on NEARL, 24 Nov 2026.
  '0x0005ea38eb0a69d1253508ebdbdb9ea8cb26b5ef',
  '0x8f10b468b06c6fd214b65f87778827f7d113f996',
  '0x0000000000000000000000000000000000000000',
  '0x000000000000000000000000000000000000dead',
];

export function launchpadForHook(hook: Address): LaunchpadId | null {
  const h = hook.toLowerCase();
  for (const lp of LAUNCHPADS) if (lp.hooks?.includes(h as Address)) return lp.id;
  return null;
}

/** Robinhood Chain as a ChainConfig. Built from the constants above, so existing imports keep working. */
export const ROBINHOOD: ChainConfig = {
  id: ROBINHOOD_CHAIN.id,
  slug: 'robinhood',
  name: ROBINHOOD_CHAIN.name,
  nativeSymbol: ROBINHOOD_CHAIN.nativeSymbol,
  nativeDecimals: 18,
  publicRpc: ROBINHOOD_CHAIN.publicRpc,
  explorer: ROBINHOOD_CHAIN.explorer,
  blockTimeSeconds: ROBINHOOD_CHAIN.blockTimeSeconds,
  confirmations: ROBINHOOD_CHAIN.confirmations,
  wrappedNative: QUOTES.WETH,
  stable: { address: QUOTES.USDG, symbol: 'USDG', decimals: 6 },
  priceQuotes: PRICE_QUOTES,
  nativeUsdReferencePools: ETH_USD_REFERENCE_POOLS,
  uniswap: {
    v4: {
      poolManagers: [UNISWAP.v4.poolManager],
      positionManager: UNISWAP.v4.positionManager,
      universalRouter: UNISWAP.v4.universalRouter,
      quoter: UNISWAP.v4.quoter,
    },
    v3Factories: [...UNISWAP.v3.factories],
    v2Factories: [...UNISWAP.v2.factories],
    permit2: UNISWAP.permit2,
  },
  pairFactories: PAIR_FACTORIES,
  launchpads: LAUNCHPADS,
  v4Platforms: V4_PLATFORMS,
  infraAddresses: INFRA_ADDRESSES,
  burnAddresses: BURN_ADDRESSES,
  features: { stocks: true, trading: true, ponsTax: true, qhooks: true, liftfun: true, fomo: true, x402: true },
};
