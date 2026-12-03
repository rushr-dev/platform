'use client';

import { useEffect, useRef, useState } from 'react';
import { CaretDown, Check } from '@phosphor-icons/react';
import { LIVE_CHAINS, switchChain } from '@/lib/chain';
import { useChain } from '@/lib/chain-context';

/**
 * The chain picker in the trenches header: every chain's trenches on one site. Picking one stores it in a
 * cookie and reloads, so every feed, socket and cache starts fresh on the new chain's API.
 */
export function ChainMenu() {
  const chain = useChain();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);

  // One chain in this build: nothing to pick.
  if (LIVE_CHAINS.length < 2) return null;

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        className="flex items-center gap-1.5 rounded-lg border border-white/[0.08] bg-white/[0.04] px-2.5 py-1 text-xs text-ink transition hover:bg-white/[0.08] active:scale-[0.98]"
      >
        <span className="size-2 rounded-full" style={{ background: chain.color }} aria-hidden />
        {chain.short}
        <CaretDown size={12} className={`text-muted transition ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div role="menu" aria-label="Chain" className="absolute left-0 top-full z-50 mt-1.5 w-48 rounded-xl border border-white/[0.08] bg-surface p-1 shadow-xl shadow-black/40">
          {LIVE_CHAINS.map((c) => {
            const on = c.slug === chain.slug;
            return (
              <button
                key={c.slug}
                type="button"
                role="menuitemradio"
                aria-checked={on}
                onClick={() => (on ? setOpen(false) : switchChain(c.slug))}
                className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm transition ${on ? 'bg-white/[0.06] text-ink' : 'text-muted hover:bg-white/[0.04] hover:text-ink'}`}
              >
                <span className="size-2 rounded-full" style={{ background: c.color }} aria-hidden />
                <span className="flex-1">{c.name}</span>
                {c.readOnly && <span className="text-[10px] uppercase tracking-wide text-muted">View only</span>}
                {on && <Check size={14} className="text-brand" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
