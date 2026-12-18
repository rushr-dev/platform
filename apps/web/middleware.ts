import { NextResponse, type NextRequest } from 'next/server';
import { buildCsp, newNonce } from '@/components/trade/csp';
import { CHAIN_COOKIE, LIVE_CHAINS, isEvmAddress, isSolanaAddress } from '@/lib/chain';

/** Terminal routes: served on app.rushr.trade, with the strict per-request-nonce CSP (see components/trade/csp.ts). */
const APP_ROUTES = /^\/(trenches|token|stocks|feed|swap|settings|me|u|leaderboard|agents)(\/|$)/;
/** Landing, legal, whitepaper and transparency pages: served on rushr.trade. */
const SITE_ROUTES = /^\/(terms|privacy|risk|whitepaper|transparency)(\/|$)/;
const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
const SITE_HOST = 'rushr.trade';
/** The terminal's host (every chain is served here; lib/chain.ts). */
const APP_HOST = new URL(process.env.NEXT_PUBLIC_APP_URL ?? 'https://app.rushr.trade').host;
/** Browsers remember to use https for a year (no includeSubDomains/preload until every subdomain is https-only). */
const HSTS = 'max-age=31536000';

function isHttp(req: NextRequest): boolean {
  if (req.nextUrl.protocol === 'http:') return true;
  if (req.headers.get('x-forwarded-proto') === 'http') return true;
  return (req.headers.get('cf-visitor') ?? '').includes('"http"');
}

function redirect(req: NextRequest, host: string, pathname = req.nextUrl.pathname) {
  const url = req.nextUrl.clone();
  url.protocol = 'https:';
  url.host = host;
  url.port = '';
  url.pathname = pathname;
  return NextResponse.redirect(url, 301);
}

/**
 * 1. Plain http → https (301). Privy's embedded wallet refuses to run over http.
 * 2. Hosts: the terminal lives on app.rushr.trade, the landing and legal pages on rushr.trade. Old
 *    rushr.trade/trenches, /token/… links move to the app host (301), legal links on the app host move
 *    back, and app.rushr.trade/ opens the trenches. Locally one dev server serves everything.
 * 3. Strict CSP with a per-request nonce on the terminal pages. Next.js reads the nonce from the request's
 *    CSP header and puts it on its own scripts; these routes render dynamically.
 * 4. `?chain=elysium` on a terminal link picks that chain: it's stored in the chain cookie (lib/chain.ts) and
 *    applied to this very request, so a shared link opens on the right chain.
 *    A token link's address picks the chain too, when its format says which: a base58 mint opens on Solana (when
 *    Solana is live), and a 0x address opened while the cookie says Solana goes back to Robinhood Chain.
 */
export function middleware(req: NextRequest) {
  const host = (req.headers.get('host') ?? req.nextUrl.host).toLowerCase();
  const local = LOCAL.test(host);
  const path = req.nextUrl.pathname;
  if (!local) {
    const onApp = host === APP_HOST;
    if (onApp && path === '/') return redirect(req, APP_HOST, '/trenches');
    if (onApp && SITE_ROUTES.test(path)) return redirect(req, SITE_HOST);
    if (!onApp && APP_ROUTES.test(path)) return redirect(req, APP_HOST);
    if (host === `www.${SITE_HOST}`) return redirect(req, SITE_HOST);
    if (isHttp(req)) return redirect(req, host);
  }

  let res: NextResponse;
  if (APP_ROUTES.test(path)) {
    const nonce = newNonce();
    const csp = buildCsp({ nonce, dev: process.env.NODE_ENV !== 'production', apiUrls: LIVE_CHAINS.map((c) => c.apiUrl) });
    const headers = new Headers(req.headers);
    headers.set('x-nonce', nonce);
    headers.set('content-security-policy', csp);
    const picked = req.nextUrl.searchParams.get('chain') ?? chainOfTokenPath(path, req.cookies.get(CHAIN_COOKIE)?.value);
    const chain = picked && LIVE_CHAINS.some((c) => c.slug === picked) ? picked : null;
    if (chain) {
      const others = (req.headers.get('cookie') ?? '').split(/;\s*/).filter((c) => c && !c.startsWith(`${CHAIN_COOKIE}=`));
      headers.set('cookie', [...others, `${CHAIN_COOKIE}=${chain}`].join('; '));
    }
    res = NextResponse.next({ request: { headers } });
    res.headers.set('content-security-policy', csp);
    // Readable by the page's scripts on purpose: lib/chain.ts reads it to pick the chain's API.
    if (chain) res.cookies.set(CHAIN_COOKIE, chain, { path: '/', maxAge: 31_536_000, sameSite: 'lax', secure: !local, httpOnly: false });
  } else {
    res = NextResponse.next();
  }
  if (!local) res.headers.set('strict-transport-security', HSTS);
  return res;
}

/** The chain a /token/<address> path implies, when the address format and the current cookie disagree. */
function chainOfTokenPath(path: string, cookie: string | undefined): string | null {
  const m = path.match(/^\/token\/([^/]+)/);
  if (!m) return null;
  const a = decodeURIComponent(m[1]!);
  if (isSolanaAddress(a) && !isEvmAddress(a) && cookie !== 'solana') return 'solana';
  if (isEvmAddress(a) && cookie === 'solana') return 'robinhood';
  return null;
}

export const config = {
  // Every page; static files and Next's own assets are served without running this.
  matcher: ['/((?!_next/static|_next/image|favicon.ico|.*\\.(?:png|jpg|jpeg|webp|gif|svg|ico|mp4|webm|woff2?|txt|xml|json)$).*)'],
};
