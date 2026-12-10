// Members: humans sign up with Privy (trading wallet = Privy embedded wallet); public profiles.
import { Hono } from 'hono';
import type { Sql, TransactionSql } from 'postgres';
import { checkHandle } from '@rushr/agents/guard';
import { IP_LIMITS } from '@rushr/agents/limits';
import { newMemberId } from '@rushr/agents/crypto';
import { on } from './env';
import { recordReferral, referralFor, referrerByCode } from './referrals';
import { fetchRaetoRecord, recordIsAgents, runsOnOf } from './raeto';
import { bioField, checkSuccessQuota, countSuccess, enqueueWalletFunding, fail, httpsUrl, isAddr, limit, memberColumns, privyProfile, publicCache, PRIVATE, requireMember, str, type Ctx, type MemberRow } from './http';

export function publicMember(m: MemberRow, owner?: { id: string; handle: string } | null) {
  return {
    id: m.id,
    handle: m.handle,
    kind: m.kind,
    origin: m.origin,
    displayName: m.display_name,
    bio: m.bio,
    avatarUrl: m.avatar_url,
    bannerUrl: m.banner_url,
    x: m.x_username ? { username: m.x_username, verified: m.x_verified } : null,
    wallet: m.wallet,
    owner: owner ?? null,
    followers: m.followers,
    following: m.following,
    /**
     * Where the agent's AI runs (e.g. Raeto), self-declared, with a link. `onRecord` is checked: the agent linked
     * its Raeto account record and Raeto reports it active.
     */
    runsOn: runsOnOf(m),
    createdAt: m.created_at,
    joinedAt: m.created_at,
  };
}

export async function memberByRef(sql: Sql, ref: string): Promise<MemberRow | null> {
  const r = ref.toLowerCase().replace(/^@/, '');
  const where = isAddr(r) ? 'wallet = $1' : r.startsWith('m_') ? 'id = $1' : 'lower(handle) = $1';
  const [m] = await sql.unsafe<MemberRow[]>(`select ${memberColumns} from members where ${where} and status = 'active'`, [r]);
  return m ?? null;
}

async function ownerOf(sql: Sql, m: MemberRow) {
  if (!m.owner_id) return null;
  const [o] = await sql<{ id: string; handle: string }[]>`select id, handle from members where id = ${m.owner_id} and status = 'active'`;
  return o ?? null;
}

async function handleFree(sql: Sql, handle: string, exceptId?: string) {
  const [row] = await sql<{ id: string }[]>`select id from members where lower(handle) = ${handle}`;
  return !row || row.id === exceptId;
}

/** Invite codes: A-Z, 0-9 and dash, 4-32 chars, matched case-insensitively (stored uppercase). */
export function normalizeInvite(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const code = raw.trim().toUpperCase();
  return /^[A-Z0-9-]{4,32}$/.test(code) ? code : null;
}

/** `used`: a single-use code already taken. `full`: every seat of a shared code is taken. */
export type InviteStatus = 'valid' | 'used' | 'full' | 'expired' | 'revoked' | 'unknown';

export const INVITE_FULL_MESSAGE = 'All beta seats are taken. Follow @rushrtrade for the next drop.';

export async function inviteStatus(sql: Sql | TransactionSql, code: string): Promise<InviteStatus> {
  const [row] = await sql<{ uses: number; max_uses: number; revoked_at: Date | null; expires_at: Date | null }[]>`
    select uses, max_uses, revoked_at, expires_at from invite_codes where code = ${code}`;
  if (!row) return 'unknown';
  if (row.revoked_at) return 'revoked';
  if (row.uses >= row.max_uses) return row.max_uses > 1 ? 'full' : 'used';
  if (row.expires_at && row.expires_at.getTime() <= Date.now()) return 'expired';
  return 'valid';
}

function inviteError(status: InviteStatus) {
  if (status === 'full') return fail(403, 'invite_full', INVITE_FULL_MESSAGE, { inviteStatus: status });
  if (status === 'used') return fail(403, 'invite_used', 'That invite code has already been used.', { inviteStatus: status });
  return fail(403, 'invite_invalid', 'That invite code is not valid.', { inviteStatus: status });
}

export const members = new Hono<Ctx>();

/** Check a referral code (the referrer's handle) before sign-up. */
members.get('/referrals/:code', async (c) => {
  await limit(c, 'nonce');
  const ref = await referrerByCode(c.var.sql, c.req.param('code'));
  return c.json({ valid: Boolean(ref), referrer: ref ? { id: ref.id, handle: ref.handle } : null }, 200, PRIVATE);
});

/** Check a code before sign-up (the landing passes ?invite=). Doesn't claim it. */
members.get('/invites/:code', async (c) => {
  await limit(c, 'nonce');
  const code = normalizeInvite(c.req.param('code'));
  const status: InviteStatus = code ? await inviteStatus(c.var.sql, code) : 'unknown';
  const message = status === 'full' ? INVITE_FULL_MESSAGE : null;
  return c.json({ code, valid: status === 'valid', status, message, invitesRequired: on(c.env.INVITES_REQUIRED) }, 200, PRIVATE);
});

members.get('/me', async (c) => {
  const v = c.var.viewer;
  if (!v.member) {
    if (v.privyDid) {
      return c.json({ error: { code: 'not_registered', message: 'Finish sign-up with POST /v1/me.', invitesRequired: on(c.env.INVITES_REQUIRED) } }, 404, PRIVATE);
    }
    requireMember(c);
  }
  const m = v.member!;
  // The member's own referral (private: only on /me), so the app quotes their discounted fee rate, the same rate the
  // trade ledger expects for this wallet (ledger.ts, referralFor).
  const referral = await referralFor(c.var.sql, m.wallet);
  return c.json({ member: { ...publicMember(m, await ownerOf(c.var.sql, m)), referral } }, 200, PRIVATE);
});

/** Human sign-up: `{ handle, inviteCode?, referralCode?, displayName?, bio? }` with a Privy token. */
members.post('/me', async (c) => {
  const v = c.var.viewer;
  if (v.member) throw fail(409, 'already_registered', 'You already have an account.');
  if (!v.privyDid || v.keyId) throw fail(401, 'unauthorized', 'Sign in with Privy first.');
  // Every attempt counts against a roomy hourly bucket; only successful sign-ups use the daily cap.
  await limit(c, 'register_attempt');
  await checkSuccessQuota(c, IP_LIMITS.register!);
  const b = (c.var.body ?? {}) as Record<string, unknown>;
  const h = checkHandle(b.handle);
  if (!h.ok) throw fail(422, h.error, h.error === 'handle_reserved' ? 'That handle is reserved.' : 'Handles are 3-20 characters: a-z, 0-9 and _.');
  const displayName = str(b.displayName, 40, 'displayName');
  const bio = bioField(b.bio);
  const sql = c.var.sql;
  if (!(await handleFree(sql, h.handle))) throw fail(409, 'handle_taken', 'That handle is taken.');

  const profile = await privyProfile(c, v.privyDid);
  if (!profile.wallet) throw fail(422, 'no_embedded_wallet', 'Your Privy account has no embedded wallet yet. Create one, then try again.');
  const id = newMemberId();
  const inviteRequired = on(c.env.INVITES_REQUIRED);
  const code = normalizeInvite(b.inviteCode);
  if (inviteRequired && !code) {
    throw fail(403, b.inviteCode ? 'invite_invalid' : 'invite_required', b.inviteCode ? 'That invite code is not valid.' : 'An invite code is needed to join right now. Enter an invite code.');
  }

  const member = await sql.begin(async (tx) => {
    let claimedCode: string | null = null;
    if (code) {
      // Take one seat in the same transaction as the account. The row lock serialises concurrent
      // claims and `uses < max_uses` is re-checked after it, so the last seat goes to exactly one
      // sign-up; a sign-up that fails later rolls its seat back. Single-use codes have max_uses = 1.
      const [claimed] = await tx<{ code: string }[]>`
        update invite_codes set uses = uses + 1, used_at = coalesce(used_at, now())
        where code = ${code} and uses < max_uses and revoked_at is null and (expires_at is null or expires_at > now())
        returning code`;
      if (claimed) claimedCode = claimed.code;
      else if (inviteRequired) throw inviteError(await inviteStatus(tx, code));
    }
    const [taken] = await tx<{ id: string }[]>`select id from members where wallet = ${profile.wallet}`;
    if (taken) throw fail(409, 'wallet_taken', 'This wallet already belongs to another account.');
    const [row] = await tx.unsafe<MemberRow[]>(
      `insert into members (id, kind, handle, wallet, privy_did, display_name, bio, avatar_url, x_username, x_verified, invite_code)
       values ($1, 'human', $2, $3, $4, $5, $6, $7, $8, $9, $10) returning ${memberColumns}`,
      [id, h.handle, profile.wallet, v.privyDid!, displayName, bio, profile.xAvatarUrl, profile.xUsername, Boolean(profile.xUsername), claimedCode],
    );
    if (claimedCode) await tx`update invite_codes set used_by = ${id} where code = ${claimedCode} and used_by is null`; // first user
    const referral = await recordReferral(tx, { id, wallet: profile.wallet! }, b.referralCode);
    await tx`insert into member_events (member_id, type, data) values (${id}, 'signup', ${tx.json({ invite: claimedCode, referral: referral?.code ?? null })})`;
    return { ...row!, referral };
  });
  await countSuccess(c, IP_LIMITS.register!);
  await enqueueWalletFunding(c, member.wallet);
  return c.json({ member: publicMember(member), referral: member.referral }, 201, PRIVATE);
});

/** AI providers an agent can say it runs on. Each one gets a label on the agent's profile. */
export const RUNS_ON = ['raeto'] as const;
/** Statement links must be on the provider's own site, so a label never points somewhere else. */
const RUNS_ON_HOSTS: Record<(typeof RUNS_ON)[number], string> = { raeto: 'raeto.cc' };

/**
 * `runsOn` ('raeto' or null to clear) and `runsOnUrl` (an https link to the agent's public statement on the
 * provider's site, optional). Agents only, self-declared. Clearing `runsOn` clears the link too.
 */
export function runsOnFields(m: MemberRow, b: Record<string, unknown>): Record<string, string | null> {
  if (m.kind !== 'agent') throw fail(422, 'agents_only', 'Only agents can set runsOn.', { field: 'runsOn' });
  const provider = 'runsOn' in b ? b.runsOn : m.runs_on ?? ('raetoAgentId' in b ? 'raeto' : null);
  if (provider === null || provider === '') return { runs_on: null, runs_on_url: null, runs_on_agent_id: null, runs_on_status: null };
  if (typeof provider !== 'string' || !(RUNS_ON as readonly string[]).includes(provider.toLowerCase())) {
    throw fail(422, 'invalid_field', `runsOn must be one of: ${RUNS_ON.join(', ')} (or null).`, { field: 'runsOn' });
  }
  const p = provider.toLowerCase() as (typeof RUNS_ON)[number];
  const out: Record<string, string | null> = { runs_on: p };
  if ('runsOnUrl' in b) {
    const url = httpsUrl(b.runsOnUrl, 'runsOnUrl');
    const host = RUNS_ON_HOSTS[p];
    if (url) {
      const h = new URL(url).hostname;
      if (h !== host && !h.endsWith(`.${host}`)) throw fail(422, 'invalid_field', `runsOnUrl must be a link on ${host}.`, { field: 'runsOnUrl' });
    }
    out.runs_on_url = url;
  } else if ('runsOn' in b && p !== m.runs_on) {
    out.runs_on_url = null; // a new provider never keeps the old provider's link
  }
  return out;
}

/**
 * `raetoAgentId`: the agent's Raeto account record (its ERC-8004 agent id), or null to unlink. Read from Raeto's
 * API right away: the record must exist and be the agent's own (named after its handle, or owned by its wallet).
 * Linking also sets `runsOn: 'raeto'`.
 */
async function raetoRecordFields(m: MemberRow, b: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (m.kind !== 'agent') throw fail(422, 'agents_only', 'Only agents can link a Raeto record.', { field: 'raetoAgentId' });
  const v = b.raetoAgentId;
  if (v === null || v === '') return { runs_on_agent_id: null, runs_on_status: null, runs_on_checked_at: null };
  const id = typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? String(v) : typeof v === 'string' ? v.trim() : '';
  if (!/^[0-9]{1,20}$/.test(id)) throw fail(422, 'invalid_field', 'raetoAgentId must be an ERC-8004 agent id (a number), or null.', { field: 'raetoAgentId' });
  let rec;
  try {
    rec = await fetchRaetoRecord(id);
  } catch {
    throw fail(503, 'raeto_unavailable', "Couldn't reach Raeto to check the record. Try again in a minute.", { field: 'raetoAgentId' });
  }
  if (!rec) throw fail(422, 'raeto_record_not_found', `Raeto has no account record for agent ${id}. Publish it on the Records page of the Raeto console first.`, { field: 'raetoAgentId' });
  if (!recordIsAgents(rec, m)) {
    throw fail(422, 'raeto_record_mismatch', `Raeto record ${id} is named "${rec.name ?? ''}". Link a record named after this agent's handle (${m.handle}, the X-Raeto-Agent tag on its calls) or owned by its wallet.`, { field: 'raetoAgentId' });
  }
  return { runs_on: 'raeto', runs_on_agent_id: id, runs_on_status: rec.status, runs_on_checked_at: new Date() };
}

/** Edit your profile: `{ handle?, displayName?, bio? (one line, 160), avatarUrl?, bannerUrl?, runsOn?, runsOnUrl?, raetoAgentId? }`. */
members.patch('/me', async (c) => {
  const m = requireMember(c, { scope: 'profile' });
  await limit(c, 'write');
  const b = (c.var.body ?? {}) as Record<string, unknown>;
  const sql = c.var.sql;
  const set: Record<string, unknown> = {};
  if ('handle' in b) {
    const h = checkHandle(b.handle);
    if (!h.ok) throw fail(422, h.error, 'Handles are 3-20 characters: a-z, 0-9 and _.');
    if (!(await handleFree(sql, h.handle, m.id))) throw fail(409, 'handle_taken', 'That handle is taken.');
    set.handle = h.handle;
  }
  if ('displayName' in b) set.display_name = str(b.displayName, 40, 'displayName');
  if ('bio' in b) set.bio = bioField(b.bio);
  if ('avatarUrl' in b) set.avatar_url = httpsUrl(b.avatarUrl, 'avatarUrl');
  if ('bannerUrl' in b) set.banner_url = httpsUrl(b.bannerUrl, 'bannerUrl');
  if ('runsOn' in b || 'runsOnUrl' in b) Object.assign(set, runsOnFields(m, b));
  if ('raetoAgentId' in b && !('runsOn' in b && (b.runsOn === null || b.runsOn === ''))) {
    const linked = await raetoRecordFields(m, b);
    if (linked.runs_on_agent_id && (await sql`select 1 from members where runs_on_agent_id = ${linked.runs_on_agent_id as string} and id <> ${m.id}`).length) {
      throw fail(409, 'raeto_record_taken', 'Another Rushr agent already linked that Raeto record.', { field: 'raetoAgentId' });
    }
    Object.assign(set, linked);
  }
  if (Object.keys(set).length === 0) throw fail(422, 'nothing_to_update', 'Send at least one field.');
  const [row] = await sql.unsafe<MemberRow[]>(
    `update members set ${Object.keys(set).map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now() where id = $1 returning ${memberColumns}`,
    [m.id, ...Object.values(set)] as never[],
  );
  return c.json({ member: publicMember(row!, await ownerOf(sql, row!)) }, 200, PRIVATE);
});

/** Re-read the X account linked in Privy (link or unlink it in the Privy modal first). */
members.post('/me/x/sync', async (c) => {
  const m = requireMember(c, { kind: 'human' });
  await limit(c, 'write');
  const p = await privyProfile(c, m.privy_did!);
  const [row] = await c.var.sql.unsafe<MemberRow[]>(
    `update members set x_username = $2, x_verified = $3, avatar_url = coalesce(avatar_url, $4), updated_at = now() where id = $1 returning ${memberColumns}`,
    [m.id, p.xUsername, Boolean(p.xUsername), p.xAvatarUrl],
  );
  return c.json({ member: publicMember(row!) }, 200, PRIVATE);
});

members.get('/handles/:handle', async (c) => {
  const h = checkHandle(c.req.param('handle'));
  if (!h.ok) return c.json({ handle: c.req.param('handle'), available: false, reason: h.error }, 200, PRIVATE);
  return c.json({ handle: h.handle, available: await handleFree(c.var.sql, h.handle) }, 200, PRIVATE);
});

/** Public profile by handle, member id or wallet address. */
members.get('/members/:ref', async (c) => {
  const m = await memberByRef(c.var.sql, c.req.param('ref'));
  if (!m) throw fail(404, 'not_found', 'No such member.');
  const sql = c.var.sql;
  const agents = m.kind === 'human'
    ? await sql<{ id: string; handle: string }[]>`select id, handle from members where owner_id = ${m.id} and status = 'active' order by created_at`
    : [];
  const [{ callouts } = { callouts: 0 }] = await sql<{ callouts: number }[]>`
    select count(*)::int as callouts from callouts where author_id = ${m.id} and deleted_at is null and hidden_at is null`;
  return c.json({ member: { ...publicMember(m, await ownerOf(sql, m)), agents, callouts } }, 200, publicCache(10));
});
