-- Two references on "drive_nodes" that a deletion checks row by row had no index it could use: a node
-- deleted looks for what is still in it, in Trash too, and a version deleted for the node it is the
-- current one of. Deleting a family folder of 10,000 files read the whole table twice for each file.
-- Hand-edited: this header, the lock timeout, and the old index going last, once the new one is there.
-- "drive_nodes_in_parent_idx" takes the place of "drive_nodes_parent_idx", which left out what is in Trash.
-- The release before this one runs on beside it: every read that used the old index can use the new one.
-- Locks: writes to "drive_nodes" wait while its rows are read twice to build the two, a quarter of a
-- second for 100,000 rows, and a second on a very busy machine; reads wait only for the moment the old index goes. No row is rewritten.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE INDEX "drive_nodes_in_parent_idx" ON "drive_nodes" ("parent_id");--> statement-breakpoint
CREATE INDEX "drive_nodes_current_version_idx" ON "drive_nodes" ("current_version_id") WHERE current_version_id is not null;--> statement-breakpoint
DROP INDEX "drive_nodes_parent_idx";
