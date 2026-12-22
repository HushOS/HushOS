-- A file's name record, sent with the end of its upload and published with the file
-- (startCompleting and nameToPublish in src/drive.ts; docs/photos-design.md section 11).
-- Hand-edited: this header, the lock timeout and NOT VALID.
-- Rows from before are null: an upload without one, which lands under the name it began with.
-- A server from before these columns never writes them, and settles an upload that has them without
-- looking: the file lands under the name it began with, and the sealed record stays on the settled
-- row, where nothing reads it, until this server's hourly expiry job clears it (clearSettledNames).
-- So the check says nothing of the status, or that server could not finish such an upload at all.
-- Locks: ACCESS EXCLUSIVE on "drive_uploads" while its rows are read once for the index, which
-- starts empty: milliseconds for thousands of uploads. No row is rewritten.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "drive_uploads" ADD COLUMN "name_version" integer;--> statement-breakpoint
ALTER TABLE "drive_uploads" ADD COLUMN "name_key_epoch" integer;--> statement-breakpoint
ALTER TABLE "drive_uploads" ADD COLUMN "name_envelope" bytea;--> statement-breakpoint
ALTER TABLE "drive_uploads" ADD COLUMN "name_signature" bytea;--> statement-breakpoint
ALTER TABLE "drive_uploads" ADD COLUMN "name_change_seq" bigint;--> statement-breakpoint
CREATE INDEX "drive_uploads_named_idx" ON "drive_uploads" ("id") WHERE name_version is not null;--> statement-breakpoint
ALTER TABLE "drive_uploads" ADD CONSTRAINT "drive_uploads_name_whole" CHECK (("name_version" is null and "name_key_epoch" is null and "name_envelope" is null and "name_signature" is null and "name_change_seq" is null) or ("name_version" is not null and "name_key_epoch" is not null and "name_envelope" is not null and "name_signature" is not null and "name_version" >= 1 and "name_key_epoch" >= 1 and octet_length("name_envelope") between 42 and 4136 and octet_length("name_signature") = 64)) NOT VALID;
