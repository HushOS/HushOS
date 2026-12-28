-- That the replica may hold a copy of an object, said before the copy's first byte, so that the object's
-- deletion covers it whatever became of the worker (beginCopy, markPrimaryDeleted in src/drive.ts); and
-- its size on the outbox row. The indexes find what each step of the outbox can do now.
-- Hand-edited: this header and the lock timeout.
-- Rows from before say neither: null in the outbox, false on an object. A version from before the
-- columns neither reads nor writes them, and rows it closes too early are opened again (reopenDeletions).
-- Locks: ACCESS EXCLUSIVE on both tables for an instant, then writes of "drive_object_deletions" while its
-- indexes are made, which read the table three times. No row is rewritten.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "drive_object_deletions" ADD COLUMN "copy_begun" boolean;--> statement-breakpoint
ALTER TABLE "drive_object_deletions" ADD COLUMN "ciphertext_size" bigint;--> statement-breakpoint
ALTER TABLE "drive_objects" ADD COLUMN "copy_begun" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "drive_object_deletions_primary_idx" ON "drive_object_deletions" ("created_at") WHERE done_at is null and primary_deleted_at is null;--> statement-breakpoint
CREATE INDEX "drive_object_deletions_replica_idx" ON "drive_object_deletions" ("delete_replica_after") WHERE done_at is null and primary_deleted_at is not null;--> statement-breakpoint
CREATE INDEX "drive_object_deletions_unasked_idx" ON "drive_object_deletions" ("object_id") WHERE done_at is not null and delete_replica_after is null and (replicated or copy_begun or (copy_begun is null and not published));