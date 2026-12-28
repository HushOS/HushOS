-- That the replica may hold a copy of an object, said before the copy's first byte, so that the object's
-- deletion covers it whatever became of the worker (beginCopy, markPrimaryDeleted in src/drive.ts); and
-- its size on the outbox row; and when a copy or a deletion last failed, so that those that never did go
-- first. The indexes find what each step of the outbox can do now.
-- Hand-edited: this header, the locks, their timeouts and the DELETE.
-- The DELETE: an object's id is used once from now on (src/object-ids.ts), but could be used again once
-- its deletion was over. Such a row is about bytes that are gone, and opened again it would delete the
-- file that has the id now. One that is still open for another key stays.
-- Rows from before say neither: null in the outbox, false on an object. A version from before the
-- columns neither reads nor writes them, and rows it closes too early are opened again (reopenDeletions).
-- Locks: files can't be listed, opened, saved or deleted while this runs. Both tables are locked against
-- reading and writing from the start to the commit; meanwhile the DELETE compares them once, and the three
-- indexes of "drive_object_deletions" are made, each reading that table once: 0.8 to 1.7 s for a million
-- rows in each on a busy laptop. No other row is rewritten. The commit comes right after, unless later
-- migrations run in the same go.
-- "drive_objects" first, as what deletes a file takes them, and nothing is held while it is waited for.
-- The purge of a family's folders of versions before this takes them the other way round. So the second is
-- waited for only half a second, less than the second after which Postgres looks for a deadlock: this
-- gives way, never the purge. A lock that isn't there in time undoes all of it, and the
-- migration has to be started again.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
LOCK TABLE "drive_objects" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
SET LOCAL lock_timeout = '500ms';--> statement-breakpoint
LOCK TABLE "drive_object_deletions" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
DELETE FROM "drive_object_deletions" d USING "drive_objects" o
    WHERE o."id" = d."object_id" AND (o."object_key" = d."object_key" OR d."done_at" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "drive_objects" ADD COLUMN "copy_begun" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "drive_objects" ADD COLUMN "copy_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "drive_object_deletions" ADD COLUMN "copy_begun" boolean;--> statement-breakpoint
ALTER TABLE "drive_object_deletions" ADD COLUMN "ciphertext_size" bigint;--> statement-breakpoint
ALTER TABLE "drive_object_deletions" ADD COLUMN "failed_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "drive_object_deletions_primary_idx" ON "drive_object_deletions" ("failed_at" NULLS FIRST,"created_at") WHERE done_at is null and primary_deleted_at is null;--> statement-breakpoint
CREATE INDEX "drive_object_deletions_replica_idx" ON "drive_object_deletions" ("failed_at" NULLS FIRST,"delete_replica_after") WHERE done_at is null and primary_deleted_at is not null;--> statement-breakpoint
CREATE INDEX "drive_object_deletions_unasked_idx" ON "drive_object_deletions" ("object_id") WHERE done_at is not null and delete_replica_after is null and (replicated or copy_begun is distinct from false);
