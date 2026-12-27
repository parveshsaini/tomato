-- Postgres would keep them apart from their rows, and a search would have to fetch each one.
-- New rows only. Saved answers are deleted after an hour anyway.
ALTER TABLE "cache_entries" ALTER COLUMN "vector" SET STORAGE PLAIN;
