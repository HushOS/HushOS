-- A sent file's box comes with the end of its upload, not its beginning (docs/editable-links-design.md 17), so a file still
-- being sent has none, and every other has one.
-- Hand-edited: this header, and the UPDATE. It empties the box that uploads still open brought at their beginning, which the
-- new check refuses. Nobody loses anything by it: the links are off everywhere (DRIVE_ADD_LINKS_ENABLED).
ALTER TABLE "drive_sent_files" ALTER COLUMN "key_envelope" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "drive_sent_files" ALTER COLUMN "body" DROP NOT NULL;--> statement-breakpoint
UPDATE "drive_sent_files" SET "key_envelope" = null, "body" = null WHERE "status" = 'open';--> statement-breakpoint
ALTER TABLE "drive_sent_files" DROP CONSTRAINT "drive_sent_files_sealed", ADD CONSTRAINT "drive_sent_files_sealed" CHECK (case when "status" = 'open' then num_nonnulls("key_envelope", "body") = 0 else num_nulls("key_envelope", "body") = 0 and octet_length("key_envelope") = 1704 and octet_length("body") between 296 and 4392 end);