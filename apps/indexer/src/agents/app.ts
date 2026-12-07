// /v1: members, social, leaderboard and agents. Mounted by index.ts as `app.route('/v1', v1)`.
// Everything is off unless AGENTS_ENABLED=1. Rushr never holds keys, never signs, never trades for anyone.
import { Hono } from 'hono';
import { auth, body, db, errorResponse, flag, ip, limit, type Ctx } from './http';
import { members } from './members';
import { social } from './social';
import { beta } from './beta';
import { leaderboard } from './board';
import { rush } from './rush';
import { agents } from './agents';
import { media } from './media';
import { LLMS_TXT } from '@rushr/agents/llms-txt';
export { adminV1 } from './admin';

export const v1 = new Hono<Ctx>();

v1.onError((e, c) => errorResponse(c, e));
v1.notFound((c) => c.json({ error: { code: 'not_found', message: 'No such endpoint.', docs: 'https://rushr.trade/llms.txt' } }, 404));
/**
 * Trade-only mode (AGENT_TRADE_ONLY=1, a non-home chain's indexer such as api-elysium.rushr.trade): only this chain's
 * agent trade API. Everything else (sign-up, keys, members, social, the trade ledger) is on the home API.
 */
export const TRADE_ONLY_PATHS = /^\/v1\/(trade\/(quote|build)|tokens\/0x[0-9a-fA-F]{40}\/safety|llms\.txt)$/;
v1.use('*', async (c, next) => {
  if (c.env.AGENT_TRADE_ONLY === '1' && !TRADE_ONLY_PATHS.test(c.req.path)) {
    const home = c.env.HOME_API_URL ?? 'https://api.rushr.trade';
    return c.json({ error: { code: 'not_on_this_api', message: `This API serves quotes, builds and token safety only. Use ${home}${c.req.path} for this endpoint.`, docs: 'https://rushr.trade/llms.txt' } }, 404);
  }
  await next();
});
v1.use('*', flag('AGENTS_ENABLED', 'The members API'), db, ip, body, auth);
// The documented read limit for agents: every GET with an API key counts (60/min per key). Expensive
// public reads are limited for everyone in their handlers (expensiveRead).
v1.use('*', async (c, next) => {
  if (c.req.method === 'GET' && c.var.viewer.keyId) await limit(c, 'read');
  await next();
});

v1.route('/', members);
v1.route('/', social);
v1.route('/', beta);
v1.route('/', leaderboard);
v1.route('/', rush);
v1.route('/', agents);
v1.route('/', media);

/** The agent instructions, also at /llms.txt on the API and the website. */
v1.get('/llms.txt', (c) => c.body(LLMS_TXT, 200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=300, s-maxage=300' }));
