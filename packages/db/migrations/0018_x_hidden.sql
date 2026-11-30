-- X calls moderation (apps/indexer/src/xcalls.ts): posts that look like scams (fake allocation/claim/airdrop pages,
-- "connect wallet") are hidden when stored, and an admin can hide or unhide any post. Hidden posts are never served.
ALTER TABLE "x_posts" ADD COLUMN IF NOT EXISTS "hidden_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "x_posts" ADD COLUMN IF NOT EXISTS "hidden_reason" text;
