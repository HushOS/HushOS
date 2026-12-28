-- That the replica may hold a copy of an object, said before the copy's first byte, so that the object's
-- deletion covers it whatever became of the worker (beginCopy, markPrimaryDeleted in src/drive.ts); and
-- its size on the outbox row. The indexes find what each step of the outbox can do now.
-- Hand-edited: this header, the locks and their timeouts.
-- Rows from before say neither: null in the outbox, false on an object. A version from before the
-- columns neither reads nor writes them, and rows it closes too early are opened again (reopenDeletions).
-- Locks: files can't be listed, opened, saved or deleted while this runs. Both tables are locked against
-- reading and writing from the start to the commit, and the three indexes of "drive_object_deletions" are
-- made meanwhile, each reading that table once: 0.4 to 0.7 s for a million rows on a busy laptop. No row
-- of either is rewritten. The commit comes right after, unless later migrations run in the same go.
-- "drive_objects" first, as what deletes a file takes them, and nothing is held while it is waited for.
-- The purge of a family's folders of versions before this takes them the other way round. So the second is
-- waited for only half a second, less than the second after which Postgres looks for a deadlock: this
-- gives way, never the purge. A lock that isn't there in time undoes all of it, and the
-- migration has to be started again.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
LOCK TABLE "drive_objects" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
SET LOCAL lock_timeout = '500ms';--> statement-breakpoint
LOCK TABLE "drive_object_deletions" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
ALTER TABLE "drive_objects" ADD COLUMN "copy_begun" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "drive_object_deletions" ADD COLUMN "copy_begun" boolean;--> statement-breakpoint
ALTER TABLE "drive_object_deletions" ADD COLUMN "ciphertext_size" bigint;--> statement-breakpoint
CREATE INDEX "drive_object_deletions_primary_idx" ON "drive_object_deletions" ("created_at") WHERE done_at is null and primary_deleted_at is null;--> statement-breakpoint
CREATE INDEX "drive_object_deletions_replica_idx" ON "drive_object_deletions" ("delete_replica_after") WHERE done_at is null and primary_deleted_at is not null;--> statement-breakpoint
CREATE INDEX "drive_object_deletions_unasked_idx" ON "drive_object_deletions" ("object_id") WHERE done_at is not null and delete_replica_after is null and (replicated or copy_begun is distinct from false);
