-- Elysium trading (2026-12-05): the home database keeps one community across chains (members, calls, referrals,
-- cashback), so rows that depend on the chain say which. Existing rows are all Robinhood Chain (4663). Additive only.
-- Cashback payouts: fee token 0x0 is ETH on 4663 and HYPE on 99901, so a payout row needs its chain.
ALTER TABLE "cashback_payouts" ADD COLUMN IF NOT EXISTS "chain_id" integer DEFAULT 4663 NOT NULL;--> statement-breakpoint
-- Calls: a call can be on a Robinhood Chain or an Elysium token; its prices come from that chain's API.
ALTER TABLE "callouts" ADD COLUMN IF NOT EXISTS "chain_id" integer DEFAULT 4663 NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "callouts_chain_created_idx" ON "callouts" ("chain_id", "created_at" DESC);
