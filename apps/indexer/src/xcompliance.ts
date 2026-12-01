import type { Sql } from 'postgres';
import { addSpend, scamReason, type XEnv } from './xcalls';

/**
 * X compliance: posts deleted on X, made protected, or from suspended or deactivated accounts must not stay on
 * Rushr, and edited posts must show their current text. X's batch compliance API answers that for a list of ids.
 *
 * Once a day (EVERY_HOURS), the hourly cron:
 * 1. creates a "tweets" job, and uploads every stored post id (hidden ones too) within the 15 minutes X allows;
 * 2. on later runs, polls the job until X marks it complete (usually well under an hour; X gives up after 36 hours);
 * 3. downloads the results (one JSON object per line, listing only the ids that need action) and applies them:
 *    `delete` removes the post from every token it was stored under; `rehydrate` (edited) looks the post up again
 *    and stores its new text, rerunning the scam filter, or removes it if X no longer returns it.
 * X allows one open job per type at a time, so a job is only created when none is open.
 */

export const EVERY_HOURS = 24;
const JOB_TIMEOUT_HOURS = 36;
const API = 'https://api.x.com/2';

type JobRow = { id: string; status: string; ids: number; download_url: string | null; created_at: Date; finished_at: Date | null; removed: number; refreshed: number; error: string | null };
type Result = { id?: string; action?: string; reason?: string; error?: string };

export type ComplianceStep =
  | { step: 'off' | 'idle' | 'nothing-stored' }
  | { step: 'created'; job: string; ids: number }
  | { step: 'waiting'; job: string; status: string }
  | { step: 'applied'; job: string; removed: number; refreshed: number }
  | { step: 'failed'; job: string | null; error: string };

const auth = (env: XEnv) => ({ authorization: `Bearer ${env.X_BEARER_TOKEN}` });

async function fail(sql: Sql, job: string, error: string): Promise<ComplianceStep> {
  await sql`update x_compliance_jobs set status = 'failed', finished_at = now(), error = ${error.slice(0, 300)} where id = ${job}`;
  return { step: 'failed', job, error };
}

/** One cron step: finish the open job if X is done with it, otherwise start a new one when the last is a day old. */
export async function complianceTick(sql: Sql, env: XEnv, opts: { force?: boolean; fetcher?: typeof fetch } = {}): Promise<ComplianceStep> {
  if (!env.X_BEARER_TOKEN) return { step: 'off' };
  const f = opts.fetcher ?? fetch;

  const [open] = await sql<JobRow[]>`select * from x_compliance_jobs where status = 'uploaded' order by created_at desc limit 1`;
  if (open) return checkJob(sql, env, f, open);

  if (!opts.force) {
    const [recent] = await sql`select 1 from x_compliance_jobs where created_at > now() - make_interval(hours => ${EVERY_HOURS}) limit 1`;
    if (recent) return { step: 'idle' };
  }
  return startJob(sql, env, f);
}

async function startJob(sql: Sql, env: XEnv, f: typeof fetch): Promise<ComplianceStep> {
  const ids = (await sql<{ id: string }[]>`select distinct id from x_posts`).map((r) => r.id);
  if (!ids.length) return { step: 'nothing-stored' };

  const res = await f(`${API}/compliance/jobs`, { method: 'POST', headers: { ...auth(env), 'content-type': 'application/json' }, body: JSON.stringify({ type: 'tweets', name: `rushr-${new Date().toISOString().slice(0, 10)}` }) });
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 200);
    // 409: X already has an open tweets job for this app (e.g. created by hand); try again next hour.
    return { step: 'failed', job: null, error: `create ${res.status}: ${detail}` };
  }
  const job = ((await res.json()) as { data?: { id: string; upload_url: string; download_url: string } }).data;
  if (!job?.id || !job.upload_url) return { step: 'failed', job: null, error: 'create: no job in the response' };
  await sql`insert into x_compliance_jobs (id, status, ids, download_url) values (${job.id}, 'uploading', ${ids.length}, ${job.download_url ?? null})`;

  const up = await f(job.upload_url, { method: 'PUT', headers: { ...auth(env), 'content-type': 'text/plain' }, body: ids.join('\n') });
  if (!up.ok) {
    const detail = (await up.text().catch(() => '')).slice(0, 200);
    return fail(sql, job.id, `upload ${up.status}: ${detail}`);
  }
  await up.body?.cancel().catch(() => undefined);
  await sql`update x_compliance_jobs set status = 'uploaded' where id = ${job.id}`;
  return { step: 'created', job: job.id, ids: ids.length };
}

async function checkJob(sql: Sql, env: XEnv, f: typeof fetch, job: JobRow): Promise<ComplianceStep> {
  if (Date.now() - job.created_at.getTime() > JOB_TIMEOUT_HOURS * 3600_000) return fail(sql, job.id, 'timed out');
  const res = await f(`${API}/compliance/jobs/${encodeURIComponent(job.id)}`, { headers: auth(env) });
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 200);
    return { step: 'failed', job: job.id, error: `status ${res.status}: ${detail}` }; // transient: keep it open
  }
  const data = ((await res.json()) as { data?: { status?: string; download_url?: string } }).data;
  const status = data?.status ?? 'unknown';
  if (status === 'failed' || status === 'expired') return fail(sql, job.id, `x: ${status}`);
  if (status !== 'complete') return { step: 'waiting', job: job.id, status };

  const url = data?.download_url ?? job.download_url;
  if (!url) return fail(sql, job.id, 'no download url');
  const dl = await f(url, { headers: auth(env) });
  if (!dl.ok) {
    const detail = (await dl.text().catch(() => '')).slice(0, 200);
    return { step: 'failed', job: job.id, error: `download ${dl.status}: ${detail}` }; // retry next hour
  }
  const results = (await dl.text())
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l) as Result;
      } catch {
        return {} as Result;
      }
    })
    .filter((r) => r.id && !r.error);

  const remove = results.filter((r) => r.action === 'delete').map((r) => r.id!);
  const edited = results.filter((r) => r.action === 'rehydrate').map((r) => r.id!);
  // scrub_geo needs nothing: Rushr never stores a post's location.
  const refreshed = await refreshEdited(sql, env, f, edited, remove);
  const removed = remove.length ? (await sql`delete from x_posts where id in ${sql(remove)} returning 1`).length : 0;
  await sql`update x_compliance_jobs set status = 'complete', finished_at = now(), removed = ${removed}, refreshed = ${refreshed} where id = ${job.id}`;
  return { step: 'applied', job: job.id, removed, refreshed };
}

/**
 * Edited posts: look each up again (100 per request, billed as post reads) and store the current text and metrics,
 * hiding it if the new text trips the scam filter. Posts X no longer returns are added to `remove`.
 */
async function refreshEdited(sql: Sql, env: XEnv, f: typeof fetch, ids: string[], remove: string[]): Promise<number> {
  let refreshed = 0;
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const params = new URLSearchParams({ ids: chunk.join(','), 'tweet.fields': 'text,public_metrics' });
    const res = await f(`${API}/tweets?${params}`, { headers: auth(env) });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      continue; // keep the old text this time; the next daily job reports them again
    }
    const body = (await res.json()) as { data?: { id: string; text: string; public_metrics?: { like_count?: number; retweet_count?: number; reply_count?: number } }[] };
    const found = new Map((body.data ?? []).map((p) => [p.id, p]));
    await addSpend(sql, found.size, 0);
    for (const id of chunk) {
      const p = found.get(id);
      if (!p) {
        remove.push(id);
        continue;
      }
      const scam = scamReason(p.text);
      await sql`
        update x_posts set text = ${p.text}, likes = ${p.public_metrics?.like_count ?? 0}, reposts = ${p.public_metrics?.retweet_count ?? 0},
          replies = ${p.public_metrics?.reply_count ?? 0}, fetched_at = now(),
          hidden_at = case when ${scam !== null} and hidden_at is null then now() else hidden_at end,
          hidden_reason = case when ${scam !== null} and hidden_at is null then ${scam ? `filter: ${scam}` : null} else hidden_reason end
        where id = ${id}`;
      refreshed++;
    }
  }
  return refreshed;
}

/** The latest job, for /admin/x/usage. */
export async function lastCompliance(sql: Sql) {
  const [j] = await sql<JobRow[]>`select * from x_compliance_jobs order by created_at desc limit 1`;
  return j ? { id: j.id, status: j.status, ids: j.ids, createdAt: j.created_at, finishedAt: j.finished_at, removed: j.removed, refreshed: j.refreshed, error: j.error } : null;
}
