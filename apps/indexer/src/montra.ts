import type { Sql } from 'postgres';
import { MONTRA_GRADUATION_MCAP_NATIVE, MONTRA_START_MCAP_NATIVE } from '@rushr/core';

/**
 * Montra bonding progress (Elysium). Montra has no curve contract: the whole supply sits in the token's v4
 * pool from launch, and the hook emits Graduated once the market cap passes ~690 HYPE (the decoder turns
 * that into a migration). Until then progress is the market cap in HYPE between the start (~42) and that mark.
 * Only tokens from the last 3 days that aren't graduated; older ones don't show in New or Almost bonded.
 */
export async function updateMontraProgress(sql: Sql): Promise<number> {
  const span = MONTRA_GRADUATION_MCAP_NATIVE - MONTRA_START_MCAP_NATIVE;
  const rows = await sql`
    update tokens t set bonding_progress = least(1, greatest(0, (t.market_cap_usd / n.usd - ${MONTRA_START_MCAP_NATIVE}) / ${span}))
    from (select (value->>'usd')::float8 as usd from indexer_state where key = 'eth_usd') n
    where t.launchpad = 'montra' and t.status <> 'migrated' and t.market_cap_usd is not null and n.usd > 0
      and t.created_at > now() - interval '3 days'
      and t.bonding_progress is distinct from least(1, greatest(0, (t.market_cap_usd / n.usd - ${MONTRA_START_MCAP_NATIVE}) / ${span}))
    returning 1`;
  // At the mark the hook has graduated the pool (Graduated fires on the crossing swap). Tokens whose event we
  // never saw (graduated before Rushr indexed them, or a missed range) are marked here, so they leave Almost bonded.
  const graduated = await sql`
    update tokens set status = 'migrated', migrated_at = coalesce(migrated_at, now())
    where launchpad = 'montra' and status <> 'migrated' and bonding_progress >= 1
    returning 1`;
  return rows.length + graduated.length;
}
