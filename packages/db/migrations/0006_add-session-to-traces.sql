ALTER TABLE "traces" ADD COLUMN "session" uuid;--> statement-breakpoint
CREATE INDEX "traces_session" ON "traces" USING btree ("session");