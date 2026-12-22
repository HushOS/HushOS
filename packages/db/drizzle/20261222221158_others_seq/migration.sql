-- What a link that lets people add files brought, and whether it is still the link's alone, so that it
-- can go to the Trash when the link is turned off and undone (src/undo-link.ts, src/schema/drive.ts).
-- Both columns are null for everything there is: nothing taken in before this can be undone.
-- Hand-edited: this header, the lock timeout, and the functions and triggers, which Drizzle can't describe.
-- Locks: adding a column without a default rewrites and reads nothing. "drive_nodes" is
-- locked for that, and "drive_shares" and "drive_links" for their triggers: milliseconds in all.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "drive_nodes" ADD COLUMN "created_link" uuid;--> statement-breakpoint
ALTER TABLE "drive_nodes" ADD COLUMN "others_seq" bigint;--> statement-breakpoint
-- A new name or colour, a move, the Trash and back, another version. A key change is none of these: it
-- writes the name again at the same version, or puts an older one back under a new key.
CREATE FUNCTION "drive_nodes_others"() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF (NEW.metadata_version <> OLD.metadata_version AND NEW.key_epoch = OLD.key_epoch)
        OR NEW.parent_id IS DISTINCT FROM OLD.parent_id
        OR NEW.trashed_at IS DISTINCT FROM OLD.trashed_at
        OR (OLD.current_version_id IS NOT NULL
            AND NEW.current_version_id IS DISTINCT FROM OLD.current_version_id)
    THEN
        NEW.others_seq := coalesce(NEW.change_seq, 0);
    END IF;
    RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER "drive_nodes_others"
    BEFORE UPDATE OF "metadata_version", "parent_id", "trashed_at", "current_version_id" ON "drive_nodes"
    FOR EACH ROW WHEN (OLD.created_link IS NOT NULL AND NEW.purged_at IS NULL)
    EXECUTE FUNCTION "drive_nodes_others"();--> statement-breakpoint
-- Given to somebody, or a link made to it. "drive_nodes" is the one beside the table written to, wherever
-- these tables are: the search_path is fixed, so that a caller's own never picks another.
CREATE FUNCTION "drive_nodes_others_given"() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    EXECUTE format('UPDATE %I."drive_nodes" SET "others_seq" = coalesce("change_seq", 0)
        WHERE "id" = $1 AND "created_link" IS NOT NULL', TG_TABLE_SCHEMA) USING NEW.node_id;
    RETURN NULL;
END $$;--> statement-breakpoint
CREATE TRIGGER "drive_shares_others" AFTER INSERT ON "drive_shares"
    FOR EACH ROW EXECUTE FUNCTION "drive_nodes_others_given"();--> statement-breakpoint
CREATE TRIGGER "drive_links_others" AFTER INSERT ON "drive_links"
    FOR EACH ROW EXECUTE FUNCTION "drive_nodes_others_given"();
