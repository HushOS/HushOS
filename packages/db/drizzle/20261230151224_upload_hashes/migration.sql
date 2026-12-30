-- Uploads in content suite 4 (docs/identity-v3-design.md 5): "drive_upload_hashes" has the hash of each part, written down
-- before its address is given, and its MD5 where the store checks parts by that; "hashed_parts" on the upload is how many
-- are there, and "part_check" how the store is made to check the parts. Nothing begins one yet.
-- Hand-edited: this header, the lock, and the changes of "drive_uploads" in one statement, so that it is read once.
-- Locks: ACCESS EXCLUSIVE on "drive_uploads" alone, while it is read once for its new check. No row is rewritten.
-- A server from before this can run beside it: it writes none of them, and its uploads leave "part_check" empty.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "drive_uploads" ADD COLUMN "part_check" text,
    ADD COLUMN "hashed_parts" integer DEFAULT 0 NOT NULL,
    ADD CONSTRAINT "drive_uploads_part_check_valid" CHECK ("part_check" is null or "part_check" in ('sha256-checksum', 'sha256-payload', 'md5', 'off'));--> statement-breakpoint
CREATE TABLE "drive_upload_hashes" (
	"upload_id" uuid,
	"part" integer,
	"hash" bytea NOT NULL,
	"md5" bytea,
	CONSTRAINT "drive_upload_hashes_pkey" PRIMARY KEY("upload_id","part"),
	CONSTRAINT "drive_upload_hashes_valid" CHECK ("part" >= 1 and octet_length("hash") = 32 and ("md5" is null or octet_length("md5") = 16)),
	CONSTRAINT "drive_upload_hashes_upload_id_drive_uploads_id_fkey" FOREIGN KEY ("upload_id") REFERENCES "drive_uploads"("id") ON DELETE CASCADE
);
