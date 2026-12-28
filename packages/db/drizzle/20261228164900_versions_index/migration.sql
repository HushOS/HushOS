-- For files with many versions (docs/version-history-design.md 4, 5): a file's earlier versions by when they
-- were replaced, and what the database itself looks up for every version and every object that is deleted, which
-- read all of "drive_uploads" each time.
-- Hand-edited: this header and the lock timeout.
-- Locks: ACCESS EXCLUSIVE on "drive_uploads" and "file_versions" while the indexes are made, which reads both
-- once: 1.3 s with a million and a half rows in each.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
DROP INDEX "drive_uploads_edit_version_idx";--> statement-breakpoint
DROP INDEX "file_versions_node_idx";--> statement-breakpoint
CREATE INDEX "file_versions_node_idx" ON "file_versions" ("node_id","superseded_at");--> statement-breakpoint
CREATE INDEX "drive_uploads_version_idx" ON "drive_uploads" ("version_id");--> statement-breakpoint
CREATE INDEX "drive_uploads_object_idx" ON "drive_uploads" ("object_id") WHERE object_id is not null;