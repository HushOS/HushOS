-- For files with many versions (docs/version-history-design.md 4, 5): a file's earlier versions by when they
-- were replaced, and what the database itself looks up for every version and every object that is deleted, which
-- read all of "drive_uploads" each time.
-- And how often a file's present version changed, which deleting its whole history asks for (discardHistory):
-- counted here, so that a server from before this counts too while the new one starts.
-- Hand-edited: this header, the lock timeout, and the function and trigger, which Drizzle can't describe.
-- Locks: ACCESS EXCLUSIVE on "drive_nodes", "file_versions" and "drive_uploads", all three before anything is done,
-- and held while the indexes are made, which reads the last two once: 1.3 s with a million and a half rows in each.
-- They are taken together or not at all: requests take them in no one order (a history reads the item and then
-- its versions, an upload that begins the item and then the uploads, one that ends the upload and then the item),
-- so waiting for one while holding another could end in a deadlock, and a failed deploy. It waits holding none.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
DO $$
DECLARE
    "until" timestamptz := clock_timestamp() + interval '30 seconds';
BEGIN
    LOOP
        BEGIN
            LOCK TABLE "drive_nodes" IN ACCESS EXCLUSIVE MODE;
            LOCK TABLE "file_versions", "drive_uploads" IN ACCESS EXCLUSIVE MODE NOWAIT;
            EXIT;
        EXCEPTION WHEN lock_not_available THEN
            -- Whatever this try had is let go of here.
            IF clock_timestamp() > "until" THEN
                RAISE;
            END IF;
        END;
        PERFORM pg_sleep(0.05);
    END LOOP;
END $$;--> statement-breakpoint
DROP INDEX "drive_uploads_edit_version_idx";--> statement-breakpoint
DROP INDEX "file_versions_node_idx";--> statement-breakpoint
CREATE INDEX "file_versions_node_idx" ON "file_versions" ("node_id","superseded_at");--> statement-breakpoint
CREATE INDEX "drive_uploads_version_idx" ON "drive_uploads" ("version_id");--> statement-breakpoint
CREATE INDEX "drive_uploads_object_idx" ON "drive_uploads" ("object_id") WHERE object_id is not null;--> statement-breakpoint
ALTER TABLE "drive_nodes" ADD COLUMN "version_changes" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE FUNCTION "drive_nodes_version_changes"() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    NEW.version_changes := OLD.version_changes + 1;
    RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER "drive_nodes_version_changes"
    BEFORE UPDATE OF "current_version_id" ON "drive_nodes"
    FOR EACH ROW WHEN (NEW.current_version_id IS DISTINCT FROM OLD.current_version_id)
    EXECUTE FUNCTION "drive_nodes_version_changes"();
