-- X compliance (apps/indexer/src/xcompliance.ts): once a day the stored X post ids go to X's batch compliance API,
-- which answers with the ones deleted on X, made protected, from suspended or deactivated accounts, or edited.
-- Those are removed (or refreshed, when edited). One row per job. Additive only.
CREATE TABLE IF NOT EXISTS "x_compliance_jobs" (
  "id" text PRIMARY KEY NOT NULL,
  "status" text NOT NULL,
  "ids" integer NOT NULL,
  "download_url" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "finished_at" timestamp with time zone,
  "removed" integer DEFAULT 0 NOT NULL,
  "refreshed" integer DEFAULT 0 NOT NULL,
  "error" text
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "x_compliance_jobs_created_idx" ON "x_compliance_jobs" ("created_at" DESC);
