-- X calls (apps/indexer/src/xcalls.ts): public X posts that contain a token's contract address, found with X's
-- recent search and shown on the token page next to Rushr calls. Additive only.
-- One row per post and token (a post can name several contract addresses).
CREATE TABLE IF NOT EXISTS "x_posts" (
  "id" text NOT NULL,
  "token" text NOT NULL,
  "author_id" text NOT NULL,
  "author_username" text NOT NULL,
  "author_name" text,
  "author_avatar_url" text,
  "author_followers" integer,
  "author_verified" boolean DEFAULT false NOT NULL,
  "text" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL,
  "likes" integer DEFAULT 0 NOT NULL,
  "reposts" integer DEFAULT 0 NOT NULL,
  "replies" integer DEFAULT 0 NOT NULL,
  "price_at_post_usd" numeric,
  "mcap_at_post_usd" numeric,
  "fetched_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "x_posts_pk" PRIMARY KEY ("id", "token")
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "x_posts_token_time_idx" ON "x_posts" ("token", "created_at" DESC);--> statement-breakpoint
-- Search cursor per token: the newest post id seen (X's since_id), so each search only returns (and bills) new posts.
CREATE TABLE IF NOT EXISTS "x_search_state" (
  "token" text PRIMARY KEY NOT NULL,
  "since_id" text,
  "searched_at" timestamp with time zone DEFAULT now() NOT NULL,
  "last_found" integer DEFAULT 0 NOT NULL
);--> statement-breakpoint
-- What X reads cost per UTC day, in thousandths of a US dollar, against the daily cap (X_DAILY_CAP_USD).
CREATE TABLE IF NOT EXISTS "x_spend" (
  "day" date PRIMARY KEY NOT NULL,
  "posts" integer DEFAULT 0 NOT NULL,
  "users" integer DEFAULT 0 NOT NULL,
  "searches" integer DEFAULT 0 NOT NULL,
  "mills" integer DEFAULT 0 NOT NULL
);
