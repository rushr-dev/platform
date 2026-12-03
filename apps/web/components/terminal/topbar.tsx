'use client';

import Image from 'next/image';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ChartLineUp, ChatCircleText, Fire, Lightning, MagnifyingGlass, Robot, Trophy, type Icon } from '@phosphor-icons/react';
import { useTokenSearch } from '@/lib/search';
import { usd } from '@/lib/format';
import { TokenAvatar, RiskDot } from './bits';
import { AccountMenu } from './auth/account-menu';
import { FeedbackButton } from './feedback';
import { RushrPill } from './rushr-pill';
import { useRushLive } from '@/lib/rush-live';
import { CHAIN, CHAINS } from '@/lib/chain';

/** `phone: false`: left out of the phone tab bar (five tabs fit a phone; the leaderboard is linked from Rush). */
const ALL_NAV: { href: string; label: string; phone?: boolean }[] = [
  { href: '/trenches', label: 'Trenches' },
  // Robinhood's tokenized stocks, $ANT featured.
  { href: '/stocks', label: 'Stocks' },
  { href: '/feed', label: 'Feed' },
  { href: '/agents', label: 'Agents' },
  { href: '/leaderboard', label: 'Leaderboard', phone: false },
  // Rush the Trenches (the Season 0 trading event): its rules and live standings.
  { href: '/rush', label: 'Rush' },
];
/** A read-only chain (Elysium for now) has market data only: no stocks, feed, agents, leaderboard or Rush there yet. */
const NAV = CHAIN.readOnly ? ALL_NAV.filter((n) => n.href === '/trenches') : ALL_NAV;

/** Robinhood | Elysium: each chain's terminal is its own site (lib/chain.ts); this links between them. */
function ChainSwitch() {
  return (
    <div className="flex items-center rounded-lg border border-white/[0.08] p-0.5 text-xs" role="navigation" aria-label="Chain">
      {Object.values(CHAINS).map((c) => {
        const on = c.slug === CHAIN.slug;
        return (
          <a
            key={c.slug}
            href={on ? '/trenches' : `${c.appUrl}/trenches`}
            aria-current={on ? 'page' : undefined}
            className={`rounded-md px-2 py-1 transition ${on ? 'bg-white/[0.08] text-ink' : 'text-muted hover:text-ink'}`}
          >
            {c.slug === 'robinhood' ? 'Robinhood' : c.name}
          </a>
        );
      })}
    </div>
  );
}

/** A small green dot on the Rush tab while the event is live. */
function LiveDot({ className = '' }: { className?: string }) {
  return (
    <span className={`relative inline-flex size-2 ${className}`} aria-label="Live">
      <span className="absolute inline-flex size-full animate-ping rounded-full bg-brand opacity-60" />
      <span className="relative inline-flex size-2 rounded-full bg-brand" />
    </span>
  );
}

export function TopBar() {
  const path = usePathname();
  const rushLive = useRushLive();
  return (
    <header className="sticky top-0 z-40 flex h-14 items-center gap-2 border-b border-white/[0.06] bg-bg/90 px-3 backdrop-blur-md sm:gap-3 md:gap-6 md:px-4">
      {path.startsWith('/token/') && <BackButton />}
      <Link href="/" className="flex items-center gap-2">
        <Image src="/logo-mark.png" alt="" width={22} height={22} priority />
        {/* Phones show the mark alone: the top bar is tight there. */}
        <span className="hidden text-lg font-semibold tracking-[-0.04em] sm:inline">rushr</span>
        {/* Same dashed chip as the landing's, in the dark theme. */}
        <span className="hidden rounded-full border border-dashed border-white/20 px-1.5 py-px font-mono text-[9px] uppercase tracking-wider text-muted md:inline">Beta</span>
      </Link>
      <nav className="hidden items-center gap-1 text-sm md:flex">
        {NAV.map((n) => (
          <Link
            key={n.label}
            href={n.href}
            className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 transition ${path.startsWith(n.href) ? 'bg-white/[0.07] text-ink' : 'text-muted hover:text-ink'}`}
          >
            {n.label}
            {n.href === '/rush' && rushLive && <LiveDot />}
          </Link>
        ))}
      </nav>
      <Search />
      <div className="ml-auto flex items-center gap-1.5 sm:gap-2">
        <ChainSwitch />
        {!CHAIN.readOnly && (
          <>
            <RushrPill />
            <FeedbackButton />
            <AccountMenu />
          </>
        )}
      </div>
    </header>
  );
}

/** Phone tab icons, by route. */
const NAV_ICONS: Record<string, Icon> = { '/trenches': Fire, '/stocks': ChartLineUp, '/feed': ChatCircleText, '/agents': Robot, '/leaderboard': Trophy, '/rush': Lightning };

/**
 * Phones: the sections as a floating tab bar at the bottom, where thumbs reach (and how the installed app
 * feels native). It's the last row of the app column rather than position: fixed, so pages end above it with no
 * padding to manage. Token pages hide it: they pin their own Buy/Sell bar to the bottom and get a back arrow in
 * the top bar instead.
 */
export function MobileNav() {
  const path = usePathname();
  const rushLive = useRushLive();
  if (path.startsWith('/token/')) return null;
  return (
    <div className="shrink-0 px-3 pt-1.5 [padding-bottom:max(0.5rem,env(safe-area-inset-bottom))] md:hidden">
      <nav
        aria-label="Sections"
        className="grid grid-cols-5 rounded-2xl border border-white/[0.08] bg-surface-2/95 px-1 py-1 shadow-[0_12px_32px_-12px_rgba(0,0,0,0.8)] backdrop-blur-md"
      >
        {NAV.filter((n) => n.phone !== false).map((n) => {
          const on = path.startsWith(n.href);
          const Ico = NAV_ICONS[n.href] ?? Fire;
          return (
            <Link
              key={n.label}
              href={n.href}
              aria-current={on ? 'page' : undefined}
              className={`flex flex-col items-center gap-0.5 rounded-xl py-1.5 text-[10.5px] transition active:scale-[0.96] ${on ? 'bg-white/[0.07] font-medium text-ink' : 'text-muted'}`}
            >
              <span className="relative">
                <Ico size={20} weight={on ? 'fill' : 'regular'} className={on ? 'text-brand' : ''} />
                {n.href === '/rush' && rushLive && (
                  <span
                    aria-label="Live"
                    className="absolute -right-0.5 -top-0.5 size-2 rounded-full bg-brand ring-2 ring-surface-2"
                  />
                )}
              </span>
              {n.label}
            </Link>
          );
        })}
      </nav>
    </div>
  );
}

/** Phones, on a token page (no tab bar there): back to wherever the token was opened from, else the trenches. */
function BackButton() {
  const router = useRouter();
  return (
    <button
      type="button"
      aria-label="Back"
      onClick={() => (window.history.length > 1 ? router.back() : router.push('/trenches'))}
      className="-ml-1 rounded-lg p-1.5 text-muted active:text-ink md:hidden"
    >
      <ArrowLeft size={20} />
    </button>
  );
}

function Search() {
  const router = useRouter();
  const [q, setQ] = useState('');
  const results = useTokenSearch(q);
  const [open, setOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  // "/" focuses search, like most terminals.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === '/' && document.activeElement?.tagName !== 'INPUT') {
        e.preventDefault();
        input.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const go = (address: string) => {
    setOpen(false);
    setQ('');
    router.push(`/token/${address}`);
  };

  return (
    <div className="relative hidden w-full max-w-md lg:block">
      <MagnifyingGlass size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
      <input
        ref={input}
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            const v = q.trim();
            if (/^0x[0-9a-fA-F]{40}$/.test(v)) go(v.toLowerCase());
            else if (results[0]) go(results[0].address);
          }
        }}
        placeholder="Search token, contract or ticker"
        className="w-full rounded-xl border border-white/[0.06] bg-surface py-2 pl-9 pr-10 text-sm outline-none placeholder:text-muted focus:border-white/15"
      />
      <kbd className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded border border-white/10 px-1.5 font-mono text-[10px] text-muted">/</kbd>
      {open && q.trim().length >= 2 && results.length > 0 && (
        <ul className="absolute inset-x-0 top-full mt-2 max-h-96 overflow-auto rounded-xl border border-white/10 bg-surface-2 p-1 shadow-2xl">
          {results.map((t) => (
            <li key={t.address}>
              <button
                type="button"
                onMouseDown={() => go(t.address)}
                className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left hover:bg-white/[0.05]"
              >
                <TokenAvatar t={t} size={28} />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5 text-sm font-semibold">
                    {t.symbol} <RiskDot risk={t.risk} />
                  </span>
                  <span className="block truncate text-xs text-muted">{t.name}</span>
                </span>
                <span className="font-mono text-xs">{usd(t.market_cap_usd)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
