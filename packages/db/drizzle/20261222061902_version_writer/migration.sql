-- Who wrote each version, for who may delete it (src/deletes.ts). Set by the server from here on.
-- Hand-edited: the comments and lock_timeout.
-- Rows from before stay null, "not known", which only the drive's owner or a family manager may delete:
-- a version's signer may be whoever ran a key change or moved the file, not who wrote it.
-- Locks: ACCESS EXCLUSIVE on "file_versions" for a moment, no row read or rewritten. lock_timeout bounds
-- the wait behind a long transaction.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "file_versions" ADD COLUMN "written_by" uuid;
