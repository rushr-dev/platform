'use client';

import { useRouter } from 'next/navigation';
import { CopySimple } from '@phosphor-icons/react';
import { tradingAvailable } from '@/components/trade/flag';
import { useChain } from '@/lib/chain-context';
import { chainById, copyHref } from '@/lib/copy';
import { useSettings } from '@/lib/settings';

/**
 * "Copy": opens the token page with a buy of your default quick-buy size prefilled (lib/copy.ts). You confirm it in
 * the trade box, with the same safety checks and limits as any trade; nothing is sent from here. Hidden where trading
 * isn't available on the token's chain, and for tokens flagged high risk. Never triggers the card or row around it.
 */
export function CopyButton({ chainId, token, from, risk, className = '' }: {
  chainId?: number | null;
  token: string;
  /** Handle of the member being copied, shown on the trade box. */
  from?: string | null;
  /** The token's risk level, when the caller knows it. */
  risk?: string | null;
  className?: string;
}) {
  const router = useRouter();
  const here = useChain();
  const { quickBuyUsd } = useSettings();
  const target = chainById(chainId);
  if (!tradingAvailable() || target.readOnly || risk === 'high') return null;
  const href = copyHref({ chainId, token, usd: quickBuyUsd, from });
  const go = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    // Another chain: a full load, so the middleware switches the chain cookie first.
    if (target.slug === here.slug) router.push(href);
    else window.location.assign(href);
  };
  return (
    <button
      type="button"
      onClick={go}
      title={`Copy: buy $${quickBuyUsd} of this token. You confirm before anything is sent.`}
      className={`inline-flex items-center gap-1 rounded-lg border border-white/10 px-2 py-1 text-xs font-medium text-ink/85 transition hover:border-brand/50 hover:text-brand ${className}`}
    >
      <CopySimple size={13} weight="bold" /> Copy
    </button>
  );
}
