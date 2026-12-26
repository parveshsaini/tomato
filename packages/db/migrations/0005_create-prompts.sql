CREATE TABLE "prompt_promotions" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "prompt_promotions_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"team_id" uuid NOT NULL,
	"name" text NOT NULL,
	"version" integer NOT NULL,
	"promoted_by" text NOT NULL,
	"promoted_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "prompt_versions" (
	"team_id" uuid NOT NULL,
	"name" text NOT NULL,
	"version" integer NOT NULL,
	"text" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prompt_versions_team_id_name_version_pk" PRIMARY KEY("team_id","name","version")
);
--> statement-breakpoint
ALTER TABLE "traces" ADD COLUMN "prompt" text;--> statement-breakpoint
ALTER TABLE "traces" ADD COLUMN "prompt_version" integer;--> statement-breakpoint
ALTER TABLE "prompt_promotions" ADD CONSTRAINT "prompt_promotions_version_fk" FOREIGN KEY ("team_id","name","version") REFERENCES "public"."prompt_versions"("team_id","name","version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prompt_versions" ADD CONSTRAINT "prompt_versions_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "prompt_promotions_newest" ON "prompt_promotions" USING btree ("team_id","name","id");--> statement-breakpoint
-- Drizzle has no words for a trigger, so this part is written by hand.
CREATE FUNCTION refuse_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Rows of % are never changed', TG_TABLE_NAME;
END $$;--> statement-breakpoint
CREATE TRIGGER "prompt_versions_never_change" BEFORE UPDATE OR DELETE ON "prompt_versions" FOR EACH ROW EXECUTE FUNCTION refuse_change();--> statement-breakpoint
CREATE TRIGGER "prompt_promotions_never_change" BEFORE UPDATE OR DELETE ON "prompt_promotions" FOR EACH ROW EXECUTE FUNCTION refuse_change();
