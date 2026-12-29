-- Whose space earlier versions use (docs/version-history-design.md 3): how much of a drive its files are now, the room
-- that uploads wait for, and how long the replica keeps what a limit took.
-- "present_bytes" is kept by a trigger, so that a server from before this, beside the new one, can't make it wrong. It
-- is null for every drive there is until the worker has counted it, and nothing goes by it meanwhile: null plus
-- anything stays null. A drive made from now on begins at 0, whichever server makes it.
-- "file_versions_retained" learns two more reasons. For "room" it asks again what making room never takes; "crowded" is
-- past twice the space, where only what a link's save replaced stays.
-- "drive_room" names a family without a foreign key (schema/storage.ts). "family_space" is what a family's plan gave
-- somebody who left it. The UPDATE: for whoever has left one already that isn't known, and nothing is deleted for space
-- there. So too for whoever accepted again since, whose membership doesn't say any more that they left. Somebody who
-- only withdrew and accepted again looks the same, and is taken for unknown too: in doubt nothing goes.
-- Hand-edited: this header, the locks, the default set apart from the column, the UPDATE, and the functions and the
-- trigger, which Drizzle can't describe.
-- Locks: SHARE ROW EXCLUSIVE on "workspaces" (the new table's key to it) and on "drive_nodes" (its new trigger), ACCESS
-- EXCLUSIVE on "workspace_storage" and "drive_object_deletions" (their columns), together or not at all, as in
-- 20261229101652_keep_versions. Nothing is rewritten but the rows of those who left a family; the one index and the new
-- check read a row for each drive.
-- Before that a lock no request waits for, SHARE UPDATE EXCLUSIVE: Postgres ends an autovacuum that is in its way, which
-- it doesn't for a lock taken with NOWAIT, and begins no other.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
LOCK TABLE "workspaces", "drive_nodes", "workspace_storage", "drive_object_deletions" IN SHARE UPDATE EXCLUSIVE MODE;--> statement-breakpoint
DO $$
DECLARE
    "until" timestamptz := clock_timestamp() + interval '30 seconds';
BEGIN
    LOOP
        BEGIN
            LOCK TABLE "workspaces" IN SHARE ROW EXCLUSIVE MODE;
            LOCK TABLE "drive_nodes" IN SHARE ROW EXCLUSIVE MODE NOWAIT;
            LOCK TABLE "workspace_storage", "drive_object_deletions" IN ACCESS EXCLUSIVE MODE NOWAIT;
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
CREATE TABLE "drive_room" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid UNIQUE,
	"group_id" uuid UNIQUE,
	"keep_to" bigint NOT NULL,
	"wanted" bigint,
	"wanted_at" timestamp with time zone,
	"asked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"look_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "drive_room_valid" CHECK (num_nonnulls("workspace_id", "group_id") = 1 and "keep_to" > 0 and ("wanted" is null) = ("wanted_at" is null) and ("wanted" is null or "wanted" > 0))
);--> statement-breakpoint
ALTER TABLE "drive_object_deletions" ADD COLUMN "replica_days" smallint;--> statement-breakpoint
ALTER TABLE "workspace_storage" ADD COLUMN "present_bytes" bigint;--> statement-breakpoint
ALTER TABLE "workspace_storage" ALTER COLUMN "present_bytes" SET DEFAULT 0;--> statement-breakpoint
ALTER TABLE "workspace_storage" ADD COLUMN "counted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workspace_storage" ADD COLUMN "family_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workspace_storage" ADD COLUMN "family_space" bigint;--> statement-breakpoint
UPDATE "workspace_storage" s SET "family_until" = gone."at"
FROM (
    SELECT p."workspace_id", max(coalesce(m."left_at", m."accepted_at")) AS "at"
    FROM "group_memberships" m
    JOIN "personal_workspaces" p ON p."user_id" = m."user_id"
    WHERE m."group_kind" = 'family'
      AND ((m."left_at" IS NOT NULL AND m."admitted_at" IS NOT NULL)
          OR m."accepted_at" > m."created_at" + interval '1 minute')
      AND EXISTS (SELECT 1 FROM "group_billing_subscriptions" b WHERE b."group_id" = m."group_id")
    GROUP BY p."workspace_id"
) gone
WHERE s."workspace_id" = gone."workspace_id";--> statement-breakpoint
ALTER TABLE "workspace_storage" ADD CONSTRAINT "workspace_storage_family_valid" CHECK ("family_space" is null or ("family_space" > 0 and "family_until" is not null));--> statement-breakpoint
CREATE INDEX "drive_room_look_idx" ON "drive_room" ("look_at");--> statement-breakpoint
CREATE INDEX "workspace_storage_uncounted_idx" ON "workspace_storage" ("workspace_id") WHERE present_bytes is null;--> statement-breakpoint
ALTER TABLE "drive_room" ADD CONSTRAINT "drive_room_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
CREATE FUNCTION "drive_nodes_present_bytes"() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    "was" bigint := 0;
    "now_is" bigint := 0;
BEGIN
    -- Null where the version or its bytes are gone already, and then so is the count: not known.
    IF OLD.purged_at IS NULL AND OLD.current_version_id IS NOT NULL THEN
        "was" := (SELECT o."ciphertext_size" FROM public."file_versions" v
            JOIN public."drive_objects" o ON o."id" = v."object_id" WHERE v."id" = OLD.current_version_id);
    END IF;
    IF NEW.purged_at IS NULL AND NEW.current_version_id IS NOT NULL THEN
        "now_is" := (SELECT o."ciphertext_size" FROM public."file_versions" v
            JOIN public."drive_objects" o ON o."id" = v."object_id" WHERE v."id" = NEW.current_version_id);
    END IF;
    IF "was" IS DISTINCT FROM "now_is" OR "was" IS NULL THEN
        UPDATE public."workspace_storage" SET "present_bytes" = "present_bytes" + "now_is" - "was"
            WHERE "workspace_id" = NEW.workspace_id AND "present_bytes" IS NOT NULL;
    END IF;
    RETURN NULL;
END $$;--> statement-breakpoint
CREATE TRIGGER "drive_nodes_present_bytes"
    AFTER UPDATE OF "current_version_id", "purged_at" ON "drive_nodes"
    FOR EACH ROW WHEN (NEW.kind = 'file' AND (NEW.current_version_id IS DISTINCT FROM OLD.current_version_id
        OR (NEW.purged_at IS NULL) <> (OLD.purged_at IS NULL)))
    EXECUTE FUNCTION "drive_nodes_present_bytes"();--> statement-breakpoint
CREATE OR REPLACE FUNCTION "file_versions_retained"() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    "why" text := coalesce(current_setting('drive.version_reason', true), '');
    "guarded" boolean := coalesce(OLD.guard_until > now(), false);
BEGIN
    -- A person deleted it, or the file itself is deleted for good. A clean-up leaves what waits for a manager's device.
    IF why IN ('person', 'item')
        OR (NOT OLD.key_id_waits AND (
            (why = 'age' AND NOT guarded AND OLD.superseded_at <= now() - interval '30 days')
            OR (why = 'size' AND NOT guarded)
            -- For a week not a file's newest earlier version.
            OR (why = 'room' AND NOT guarded AND (OLD.superseded_at <= now() - interval '7 days'
                OR EXISTS (SELECT 1 FROM public."file_versions" v WHERE v."node_id" = OLD.node_id AND v."status" = 'ready'
                    AND (v."superseded_at", v."id") > (OLD.superseded_at, OLD.id))))
            OR (why IN ('count', 'crowded') AND NOT (guarded AND OLD.link_replaced))))
    THEN
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'An earlier version that is kept can''t be deleted for this.'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'file_versions_retained';
END $$;
