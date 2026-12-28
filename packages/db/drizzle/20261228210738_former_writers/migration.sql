-- Who wrote a name or a version, once their account is deleted: "drive_nodes"."metadata_signer", "file_versions"."signer"
-- and "written_by". A family's folder keeps the account's id, so that its files still say who wrote them, also after the
-- key change that follows. Everywhere else the three are emptied, as the foreign keys did for the first two.
-- Hand-edited: this header, the locks, the two UPDATEs with the table they go by, the functions and the triggers, which
-- take the foreign keys' place:
--   "drive_writer_left" empties them as an account goes, whichever release deletes it.
--   "drive_writer_kept" holds the account's row while a write that names it is under way, as a foreign key does, so that a
--   deletion sees the write or the write sees that the account is gone. It is then left out, and the write goes on.
-- The UPDATEs: "written_by" had no foreign key and named accounts already gone. The folders of families keep theirs.
-- Who they are is read before any lock, which takes reading all of "file_versions" once; whoever goes between that
-- and the locks is found by the index. So under the locks only the versions to change are touched.
-- A server from before this can run beside the new ones: what it deletes and writes goes through the same triggers.
-- Locks: ACCESS EXCLUSIVE on "users" (dropping a key to it takes that), "drive_nodes" and "file_versions", together or
-- not at all, as in 20261228164900_versions_index: requests take them in no one order. Held while the index is made.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TEMP TABLE "former_writers" ON COMMIT DROP AS
    SELECT v."written_by" AS "account", array_agg(v."id") FILTER (WHERE u."id" IS NULL) AS "versions"
    FROM "file_versions" v JOIN "workspaces" w ON w."id" = v."workspace_id" LEFT JOIN "users" u ON u."id" = v."written_by"
    WHERE v."written_by" IS NOT NULL AND w."owner_kind" <> 'group'
    GROUP BY v."written_by";--> statement-breakpoint
DO $$
DECLARE
    "until" timestamptz := clock_timestamp() + interval '30 seconds';
BEGIN
    LOOP
        BEGIN
            LOCK TABLE "users" IN ACCESS EXCLUSIVE MODE;
            LOCK TABLE "drive_nodes", "file_versions" IN ACCESS EXCLUSIVE MODE NOWAIT;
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
ALTER TABLE "drive_nodes" DROP CONSTRAINT "drive_nodes_metadata_signer_users_id_fkey";--> statement-breakpoint
ALTER TABLE "file_versions" DROP CONSTRAINT "file_versions_signer_users_id_fkey";--> statement-breakpoint
UPDATE "file_versions" v SET "written_by" = NULL
    FROM (SELECT unnest("versions") AS "id" FROM "former_writers") f WHERE v."id" = f."id";--> statement-breakpoint
CREATE INDEX "file_versions_written_by_idx" ON "file_versions" ("written_by") WHERE written_by is not null;--> statement-breakpoint
UPDATE "file_versions" v SET "written_by" = NULL FROM "workspaces" w
    WHERE w."id" = v."workspace_id" AND w."owner_kind" <> 'group' AND v."written_by" = ANY (ARRAY(
        SELECT f."account" FROM "former_writers" f WHERE f."versions" IS NULL
            AND NOT EXISTS (SELECT 1 FROM "users" u WHERE u."id" = f."account")));--> statement-breakpoint
CREATE FUNCTION "drive_writer_kept"("account" uuid, "drive" uuid) RETURNS uuid LANGUAGE plpgsql STRICT
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    PERFORM 1 FROM public."users" WHERE "id" = "account" FOR KEY SHARE;
    IF FOUND OR EXISTS (SELECT 1 FROM public."workspaces" WHERE "id" = "drive" AND "owner_kind" = 'group') THEN
        RETURN "account";
    END IF;
    RETURN NULL;
END $$;--> statement-breakpoint
CREATE FUNCTION "drive_nodes_writer"() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    -- OLD is null for a new row.
    IF NEW.metadata_signer IS DISTINCT FROM OLD.metadata_signer THEN
        NEW.metadata_signer := public."drive_writer_kept"(NEW.metadata_signer, NEW.workspace_id);
    END IF;
    RETURN NEW;
END $$;--> statement-breakpoint
CREATE FUNCTION "file_versions_writer"() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF NEW.signer IS DISTINCT FROM OLD.signer THEN
        NEW.signer := public."drive_writer_kept"(NEW.signer, NEW.workspace_id);
    END IF;
    IF NEW.written_by IS DISTINCT FROM OLD.written_by THEN
        NEW.written_by := public."drive_writer_kept"(NEW.written_by, NEW.workspace_id);
    END IF;
    RETURN NEW;
END $$;--> statement-breakpoint
CREATE FUNCTION "drive_writer_left"() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    UPDATE public."drive_nodes" n SET "metadata_signer" = NULL FROM public."workspaces" w
        WHERE n."metadata_signer" = OLD.id AND w."id" = n."workspace_id" AND w."owner_kind" <> 'group';
    UPDATE public."file_versions" v SET "signer" = NULL, "written_by" = nullif(v."written_by", OLD.id) FROM public."workspaces" w
        WHERE v."signer" = OLD.id AND w."id" = v."workspace_id" AND w."owner_kind" <> 'group';
    -- What somebody else has signed since: a key change, or a version put back.
    UPDATE public."file_versions" v SET "written_by" = NULL FROM public."workspaces" w
        WHERE v."written_by" = OLD.id AND w."id" = v."workspace_id" AND w."owner_kind" <> 'group';
    RETURN NULL;
END $$;--> statement-breakpoint
CREATE TRIGGER "drive_nodes_writer" BEFORE INSERT OR UPDATE OF "metadata_signer" ON "drive_nodes"
    FOR EACH ROW EXECUTE FUNCTION "drive_nodes_writer"();--> statement-breakpoint
CREATE TRIGGER "file_versions_writer" BEFORE INSERT OR UPDATE OF "signer", "written_by" ON "file_versions"
    FOR EACH ROW EXECUTE FUNCTION "file_versions_writer"();--> statement-breakpoint
CREATE TRIGGER "drive_writer_left" AFTER DELETE ON "users"
    FOR EACH ROW EXECUTE FUNCTION "drive_writer_left"();
