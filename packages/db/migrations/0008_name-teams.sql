ALTER TABLE "teams" ADD COLUMN "name" text;--> statement-breakpoint
CREATE INDEX "traces_started_at" ON "traces" USING btree ("started_at");--> statement-breakpoint
CREATE INDEX "usage_ledger_started_at" ON "usage_ledger" USING btree ("started_at");