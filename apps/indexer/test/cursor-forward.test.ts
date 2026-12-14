// The indexer cursor only moves forward (pipeline.ts): after a jump to live (Poller.jump), a polling step that
// was still in flight must not rewind it. Same statement as Pipeline.process.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshDb, pgAvailable } from '../../../packages/agents/test/pg';

describe.skipIf(!(await pgAvailable()))('indexer cursor', () => {
  let db: Awaited<ReturnType<typeof freshDb>>;
  beforeAll(async () => { db = await freshDb('cursor_forward'); });
  afterAll(async () => { await db?.drop(); });

  const write = (block: bigint) => db.sql`insert into indexer_state (key, value) values ('cursor', ${db.sql.json({ block: block.toString() })})
                 on conflict (key) do update set value = excluded.value, updated_at = now()
                 where (indexer_state.value->>'block')::bigint < (excluded.value->>'block')::bigint`;
  const read = async () => (await db.sql<{ value: { block: string } }[]>`select value from indexer_state where key = 'cursor'`)[0]?.value.block;

  it('moves forward and never back', async () => {
    await write(100n);
    expect(await read()).toBe('100');
    await write(137_000_000n);
    expect(await read()).toBe('137000000');
    await write(136_533_621n); // a step that finished after the jump
    expect(await read()).toBe('137000000');
  });
});
