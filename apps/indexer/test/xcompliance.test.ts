import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import { freshDb, pgAvailable } from '../../../packages/agents/test/pg';
import { complianceTick, lastCompliance } from '../src/xcompliance';

const T1 = '0x1111111111111111111111111111111111111111';
const T2 = '0x2222222222222222222222222222222222222222';
const env = { X_BEARER_TOKEN: 'test-bearer' };

/** A fake X compliance API: records calls; the job reports `status` until set to complete. */
function fakeX(state: { status: string; results: string; lookup?: unknown }) {
  const calls: { method: string; url: string; body?: string }[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ method, url, body: typeof init?.body === 'string' ? init.body : undefined });
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test-bearer');
    if (method === 'POST' && url.endsWith('/2/compliance/jobs'))
      return Response.json({ data: { id: 'job1', upload_url: 'https://up.example/job1', download_url: 'https://down.example/job1' } });
    if (method === 'PUT') return new Response(null, { status: 200 });
    if (url.endsWith('/2/compliance/jobs/job1')) return Response.json({ data: { id: 'job1', status: state.status, download_url: 'https://down.example/job1' } });
    if (url.startsWith('https://down.example/')) return new Response(state.results);
    if (url.includes('/2/tweets?')) return Response.json(state.lookup ?? {});
    return new Response('unexpected', { status: 500 });
  }) as typeof fetch;
  return { fetcher, calls };
}

describe.runIf(await pgAvailable())('x compliance', () => {
  let sql: Sql;
  let drop: () => Promise<void>;

  beforeAll(async () => {
    ({ sql, drop } = await freshDb('xcompliance'));
    const post = (id: string, token: string, text: string) => sql`
      insert into x_posts (id, token, author_id, author_username, text, created_at) values (${id}, ${token}, 'u1', 'alice', ${text}, now())`;
    await post('100', T1, 'aped early'); // deleted on X, and stored under two tokens
    await post('100', T2, 'aped early');
    await post('101', T1, 'holding'); // fine
    await post('102', T1, 'old text'); // edited, still on X
    await post('103', T1, 'will be edited'); // edited, then gone by the lookup
  });
  afterAll(async () => drop?.());

  it('does nothing without a bearer token', async () => {
    expect(await complianceTick(sql, {})).toEqual({ step: 'off' });
  });

  it('creates a job and uploads every stored post id once', async () => {
    const state = { status: 'in_progress', results: '' };
    const x = fakeX(state);
    const r = await complianceTick(sql, env, { fetcher: x.fetcher });
    expect(r).toEqual({ step: 'created', job: 'job1', ids: 4 });
    const put = x.calls.find((c) => c.method === 'PUT')!;
    expect(put.body!.split('\n').sort()).toEqual(['100', '101', '102', '103']);
    expect(JSON.parse(x.calls[0]!.body!)).toMatchObject({ type: 'tweets' });
  });

  it('waits while X is still working on it', async () => {
    const x = fakeX({ status: 'in_progress', results: '' });
    expect(await complianceTick(sql, env, { fetcher: x.fetcher })).toEqual({ step: 'waiting', job: 'job1', status: 'in_progress' });
  });

  it('removes deleted posts everywhere, refreshes edited ones, and drops edits X no longer returns', async () => {
    const results = [
      JSON.stringify({ id: '100', action: 'delete', reason: 'deleted', redacted_at: '2026-12-01T00:00:00Z' }),
      JSON.stringify({ id: '102', action: 'rehydrate', reason: 'tweet_edited' }),
      JSON.stringify({ id: '103', action: 'rehydrate', reason: 'tweet_edited' }),
      JSON.stringify({ id: 'abc', error: 'invalid_id' }),
      '',
    ].join('\n');
    const lookup = { data: [{ id: '102', text: 'claim your airdrop now', public_metrics: { like_count: 9, retweet_count: 1, reply_count: 0 } }] };
    const x = fakeX({ status: 'complete', results, lookup });
    expect(await complianceTick(sql, env, { fetcher: x.fetcher })).toEqual({ step: 'applied', job: 'job1', removed: 3, refreshed: 1 });

    const rows = await sql<{ id: string; token: string; text: string; likes: number; hidden_reason: string | null }[]>`
      select id, token, text, likes, hidden_reason from x_posts order by id, token`;
    expect(rows.map((r) => r.id)).toEqual(['101', '102']);
    expect(rows[1]).toMatchObject({ text: 'claim your airdrop now', likes: 9, hidden_reason: 'filter: claim' });
    expect(await lastCompliance(sql)).toMatchObject({ id: 'job1', status: 'complete', ids: 4, removed: 3, refreshed: 1, error: null });
  });

  it("doesn't start another job within a day, unless forced", async () => {
    const x = fakeX({ status: 'in_progress', results: '' });
    expect(await complianceTick(sql, env, { fetcher: x.fetcher })).toEqual({ step: 'idle' });
    expect(x.calls).toHaveLength(0);
    await sql`delete from x_compliance_jobs`;
    expect(await complianceTick(sql, env, { fetcher: x.fetcher, force: true })).toMatchObject({ step: 'created', ids: 2 });
  });

  it('marks a job X reports as failed', async () => {
    const x = fakeX({ status: 'failed', results: '' });
    expect(await complianceTick(sql, env, { fetcher: x.fetcher })).toMatchObject({ step: 'failed', job: 'job1' });
    expect(await lastCompliance(sql)).toMatchObject({ status: 'failed', error: 'x: failed' });
  });
});
