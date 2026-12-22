-- Files sent through links, taken into the drive: which link a version came through, so that what a link
-- brought counts towards its limit while it is stored (src/schema/drive.ts). Null for everything there is.
-- Hand-edited: this header and the lock timeout.
-- Locks: both kinds of access to "file_versions" wait until this commits, while its rows are read once for
-- the index, which starts empty: 0.17 seconds for a million rows in memory. No row is rewritten.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "file_versions" ADD COLUMN "writer_link" uuid;--> statement-breakpoint
CREATE INDEX "drive_add_links_maker_waiting_idx" ON "drive_add_links" ("maker_user_id") WHERE waiting > 0;--> statement-breakpoint
CREATE INDEX "file_versions_writer_link_idx" ON "file_versions" ("writer_link") WHERE writer_link is not null;