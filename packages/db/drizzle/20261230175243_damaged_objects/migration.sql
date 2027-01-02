-- What the worker knows of the stored bytes of a file in content suite 4 (docs/drive-design.md, Backups): when the primary
-- copy was found not to be what its writer signed, what a compared copy found the replica's to be, and of a deleted one
-- which suite it was.
-- Hand-edited: this header, the locks, and "drive_objects" before the outbox.
-- Locks: ACCESS EXCLUSIVE on "drive_objects" and "drive_object_deletions", in the order whatever deletes a file takes them,
-- while the first is read once for the index, which is empty. No row is rewritten. They are asked for without waiting, both
-- or neither, so that nobody queues behind them, with the locks before them that end an autovacuum, as in
-- 20261230034905_content_suite_4.
-- A server or worker from before this can run beside it: it leaves the columns empty, and no file is in suite 4 yet.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
LOCK TABLE "drive_objects", "drive_object_deletions" IN SHARE UPDATE EXCLUSIVE MODE;--> statement-breakpoint
DO $$
DECLARE
    "until" timestamptz := clock_timestamp() + interval '30 seconds';
BEGIN
    LOOP
        BEGIN
            LOCK TABLE "drive_objects", "drive_object_deletions" IN ACCESS EXCLUSIVE MODE NOWAIT;
            EXIT;
        EXCEPTION WHEN lock_not_available THEN
            IF clock_timestamp() > "until" THEN
                RAISE;
            END IF;
        END;
        PERFORM pg_sleep(0.05);
    END LOOP;
END $$;--> statement-breakpoint
ALTER TABLE "drive_objects" ADD COLUMN "damaged_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "drive_objects" ADD COLUMN "copy_fits" boolean;--> statement-breakpoint
CREATE INDEX "drive_objects_damaged_idx" ON "drive_objects" ("damaged_at") WHERE damaged_at is not null;--> statement-breakpoint
ALTER TABLE "drive_object_deletions" ADD COLUMN "content_suite" smallint;
