CREATE TABLE "datasets" (
	"team_id" uuid NOT NULL,
	"name" text NOT NULL,
	"version" integer NOT NULL,
	"content" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "datasets_team_id_name_version_pk" PRIMARY KEY("team_id","name","version")
);
--> statement-breakpoint
CREATE TABLE "eval_results" (
	"run_id" uuid NOT NULL,
	"case_name" text NOT NULL,
	"prompt_version" integer NOT NULL,
	"model" text NOT NULL,
	"request_id" uuid,
	"passed" boolean,
	"output" text,
	"error" text,
	CONSTRAINT "eval_results_run_id_case_name_prompt_version_model_pk" PRIMARY KEY("run_id","case_name","prompt_version","model")
);
--> statement-breakpoint
CREATE TABLE "eval_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"team_id" uuid NOT NULL,
	"dataset" text NOT NULL,
	"dataset_version" integer NOT NULL,
	"prompt" text NOT NULL,
	"prompt_versions" integer[] NOT NULL,
	"models" text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"claimed_until" timestamp with time zone,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "api_keys" ADD COLUMN "eval_run_id" uuid;--> statement-breakpoint
ALTER TABLE "datasets" ADD CONSTRAINT "datasets_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eval_results" ADD CONSTRAINT "eval_results_run_id_eval_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."eval_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eval_runs" ADD CONSTRAINT "eval_runs_dataset_fk" FOREIGN KEY ("team_id","dataset","dataset_version") REFERENCES "public"."datasets"("team_id","name","version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "eval_runs_team_created_at" ON "eval_runs" USING btree ("team_id","created_at");--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_eval_run_id_eval_runs_id_fk" FOREIGN KEY ("eval_run_id") REFERENCES "public"."eval_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- Written by hand, as for prompts.
CREATE TRIGGER "datasets_never_change" BEFORE UPDATE OR DELETE ON "datasets" FOR EACH ROW EXECUTE FUNCTION refuse_change();
