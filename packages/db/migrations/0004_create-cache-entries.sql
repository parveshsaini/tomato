CREATE EXTENSION IF NOT EXISTS vector;
--> statement-breakpoint
CREATE TABLE "cache_entries" (
	"team_id" uuid NOT NULL,
	"context" text NOT NULL,
	"question_hash" text NOT NULL,
	"question" text,
	"vector" vector(384),
	"model" text NOT NULL,
	"answer" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cache_entries_team_id_context_question_hash_pk" PRIMARY KEY("team_id","context","question_hash")
);
--> statement-breakpoint
ALTER TABLE "teams" ADD COLUMN "cache_threshold" double precision DEFAULT 0.8 NOT NULL;--> statement-breakpoint
ALTER TABLE "teams" ADD COLUMN "cache_ttl_seconds" integer DEFAULT 3600 NOT NULL;--> statement-breakpoint
ALTER TABLE "traces" ADD COLUMN "cache" text;--> statement-breakpoint
ALTER TABLE "cache_entries" ADD CONSTRAINT "cache_entries_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "traces_team_started_at" ON "traces" USING btree ("team_id","started_at");--> statement-breakpoint
ALTER TABLE "teams" ADD CONSTRAINT "teams_cache_threshold_in_range" CHECK ("teams"."cache_threshold" BETWEEN 0 AND 1);--> statement-breakpoint
ALTER TABLE "teams" ADD CONSTRAINT "teams_cache_ttl_not_negative" CHECK ("teams"."cache_ttl_seconds" >= 0);