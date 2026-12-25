-- Who began an upload that ends with nobody watching, kept once it ended: when its file was deleted for
-- good, that person alone is told that it had landed (hadLanded in src/drive.ts).
-- Hand-edited: this header and the lock timeout.
-- Rows from before are null: their uploader is told "not found", as by a server from before the column,
-- which neither reads nor writes it.
-- Locks: ACCESS EXCLUSIVE on "drive_uploads" for an instant. No row is read or rewritten.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "drive_uploads" ADD COLUMN "begun_by" uuid;
