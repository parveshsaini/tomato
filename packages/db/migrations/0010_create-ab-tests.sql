CREATE TABLE "ab_tests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"team_id" uuid NOT NULL,
	"route" text NOT NULL,
	"model_a" text NOT NULL,
	"model_b" text NOT NULL,
	"percent_b" integer NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "ab_tests_percent_in_range" CHECK ("ab_tests"."percent_b" BETWEEN 1 AND 99)
);
--> statement-breakpoint
ALTER TABLE "traces" ADD COLUMN "ab_test" uuid;--> statement-breakpoint
ALTER TABLE "traces" ADD COLUMN "ab_option" text;--> statement-breakpoint
ALTER TABLE "ab_tests" ADD CONSTRAINT "ab_tests_route_fk" FOREIGN KEY ("team_id","route") REFERENCES "public"."routes"("team_id","name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ab_tests_running" ON "ab_tests" USING btree ("team_id","route") WHERE ended_at IS NULL;--> statement-breakpoint
CREATE INDEX "ab_tests_team_started_at" ON "ab_tests" USING btree ("team_id","started_at");--> statement-breakpoint
CREATE INDEX "traces_ab_test" ON "traces" USING btree ("ab_test") WHERE ab_test IS NOT NULL;