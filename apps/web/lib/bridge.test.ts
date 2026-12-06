import { describe, expect, it } from 'vitest';
import { encodeFunctionData, erc20Abi, type Address } from 'viem';
import { BridgeError, checkSteps, RELAY_CONTRACTS } from './bridge';

const WALLET: Address = '0x00000000000000000000000000000000b0b0b0b0';
const NATIVE: Address = '0x0000000000000000000000000000000000000000';
const USDG: Address = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
const DEPOSITORY = RELAY_CONTRACTS[0]!;
const EVIL: Address = '0x000000000000000000000000000000000000beef';
const AMOUNT = 3_000_000_000_000_000n;

const deposit = (o: { to?: string; value?: bigint; chainId?: number; from?: string } = {}) => ({
  id: 'deposit',
  items: [{ data: { from: o.from ?? WALLET, to: o.to ?? DEPOSITORY, data: '0x49290c1c', value: String(o.value ?? AMOUNT), chainId: o.chainId ?? 4663 } }],
});
const approve = (spender: Address, amount: bigint, token: Address = USDG) => ({
  id: 'approve',
  items: [{ data: { from: WALLET, to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, amount] }), value: '0', chainId: 4663 } }],
});

describe('checkSteps: what the Rushr wallet will sign for a bridge', () => {
  const native = { chainId: 4663, wallet: WALLET, token: NATIVE, amount: AMOUNT };
  const token = { chainId: 4663, wallet: WALLET, token: USDG, amount: 5_000_000n };

  it('accepts a native deposit to Relay for exactly the amount', () => {
    const txs = checkSteps([deposit()], native);
    expect(txs).toHaveLength(1);
    expect(txs[0]).toMatchObject({ kind: 'deposit', value: AMOUNT, chainId: 4663 });
  });

  it('accepts a token bridge: approve Relay for the amount, then deposit with no value', () => {
    const txs = checkSteps([approve(DEPOSITORY, 5_000_000n), deposit({ value: 0n })], token);
    expect(txs.map((t) => t.kind)).toEqual(['approve', 'deposit']);
  });

  it('refuses a deposit to a contract that is not Relay', () => {
    expect(() => checkSteps([deposit({ to: EVIL })], native)).toThrow(BridgeError);
  });

  it('refuses a deposit for a different amount', () => {
    expect(() => checkSteps([deposit({ value: AMOUNT + 1n })], native)).toThrow(/different amount/);
    expect(() => checkSteps([approve(DEPOSITORY, 5_000_000n), deposit({ value: 1n })], token)).toThrow(/different amount/);
  });

  it('refuses a transaction on another chain or from another wallet', () => {
    expect(() => checkSteps([deposit({ chainId: 1 })], native)).toThrow(/another chain/);
    expect(() => checkSteps([deposit({ from: EVIL })], native)).toThrow(/another wallet/);
  });

  it('refuses an approval that is too big, to a stranger, or of another token', () => {
    expect(() => checkSteps([approve(DEPOSITORY, 2n ** 255n), deposit({ value: 0n })], token)).toThrow(/approval/);
    expect(() => checkSteps([approve(EVIL, 5_000_000n), deposit({ value: 0n })], token)).toThrow(/approval/);
    expect(() => checkSteps([approve(DEPOSITORY, 5_000_000n, EVIL), deposit({ value: 0n })], token)).toThrow(/wrong token/);
  });

  it('refuses unknown steps and quotes with no deposit', () => {
    expect(() => checkSteps([{ id: 'swap', items: [{ data: { to: DEPOSITORY, data: '0x', value: '0', chainId: 4663 } }] }], native)).toThrow(/doesn't support/);
    expect(() => checkSteps([], native)).toThrow(/no deposit/);
  });
});
