-- Keeping more versions of a file (docs/version-history-design.md 1, 2): what the rule is told of a version, how long a
-- drive or a family keeps them, and what the worker goes by. Nothing is marked by this, and nothing goes by it until a
-- server is set to keep more (DRIVE_KEEP_VERSIONS_ENABLED).
-- "file_versions_retained" refuses to have a marked version deleted, once it was replaced, by anything that doesn't say
-- why. A server from before this deletes all but the newest earlier version as a file is saved, and by age alone: at
-- such a file it fails instead, and nothing is lost. It also asks again what no clean-up may take.
-- "restored_by" is kept and emptied as "written_by" is, once the account is deleted: the two functions of
-- 20261228230500_former_writers again, which know it now.
-- Hand-edited: this header, the locks, and the functions and triggers, which Drizzle can't describe.
-- Locks: ACCESS EXCLUSIVE on "file_versions" and SHARE ROW EXCLUSIVE on "workspaces" and "groups" (the new table's keys
-- to them take that), together or not at all, as in 20261228164900_versions_index: requests take them in no one order.
-- The columns rewrite nothing. Held while four empty indexes and one of the earlier versions there are get made, each
-- of which reads the table once.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
DO $$
DECLARE
    "until" timestamptz := clock_timestamp() + interval '30 seconds';
BEGIN
    LOOP
        BEGIN
            LOCK TABLE "workspaces" IN SHARE ROW EXCLUSIVE MODE;
            LOCK TABLE "groups" IN SHARE ROW EXCLUSIVE MODE NOWAIT;
            LOCK TABLE "file_versions" IN ACCESS EXCLUSIVE MODE NOWAIT;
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
CREATE TABLE "drive_version_settings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid UNIQUE,
	"group_id" uuid UNIQUE,
	"keep" text DEFAULT '1 year' NOT NULL,
	"before" text,
	"changed_at" timestamp with time zone,
	"plan_gone_at" timestamp with time zone,
	CONSTRAINT "drive_version_settings_valid" CHECK (num_nonnulls("workspace_id", "group_id") = 1 and "keep" in ('30 days', '1 year', '10 years') and ("before" is null or "before" in ('30 days', '1 year', '10 years')) and ("before" is null) = ("changed_at" is null))
);--> statement-breakpoint
ALTER TABLE "file_versions" ADD COLUMN "retained" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "file_versions" ADD COLUMN "guard_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "file_versions" ADD COLUMN "link_own" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "file_versions" ADD COLUMN "link_replaced" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "file_versions" ADD COLUMN "month_kept" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "file_versions" ADD COLUMN "weigh" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "file_versions" ADD COLUMN "restored_from" uuid;--> statement-breakpoint
ALTER TABLE "file_versions" ADD COLUMN "restored_from_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "file_versions" ADD COLUMN "restored_by" uuid;--> statement-breakpoint
CREATE INDEX "file_versions_restored_by_idx" ON "file_versions" ("restored_by") WHERE restored_by is not null;--> statement-breakpoint
CREATE INDEX "file_versions_aging_idx" ON "file_versions" ("superseded_at","id") WHERE superseded_at is not null and purged_at is null and not month_kept;--> statement-breakpoint
CREATE INDEX "file_versions_monthly_idx" ON "file_versions" ("workspace_id","superseded_at","id") WHERE month_kept and purged_at is null;--> statement-breakpoint
CREATE INDEX "file_versions_weigh_idx" ON "file_versions" ("node_id") WHERE weigh and purged_at is null;--> statement-breakpoint
CREATE INDEX "file_versions_emptied_idx" ON "file_versions" ("purged_at","id") WHERE purged_at is not null and retained;--> statement-breakpoint
ALTER TABLE "drive_version_settings" ADD CONSTRAINT "drive_version_settings_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "drive_version_settings" ADD CONSTRAINT "drive_version_settings_group_id_groups_id_fkey" FOREIGN KEY ("group_id") REFERENCES "groups"("id") ON DELETE CASCADE;--> statement-breakpoint
CREATE FUNCTION "file_versions_retained"() RETURNS trigger LANGUAGE plpgsql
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
            OR (why = 'count' AND NOT (guarded AND OLD.link_replaced))))
    THEN
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'An earlier version that is kept can''t be deleted for this.'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'file_versions_retained';
END $$;--> statement-breakpoint
CREATE TRIGGER "file_versions_retained"
    BEFORE UPDATE OF "status" ON "file_versions"
    FOR EACH ROW WHEN (OLD.retained AND OLD.status = 'ready' AND NEW.status = 'purged' AND OLD.superseded_at IS NOT NULL)
    EXECUTE FUNCTION "file_versions_retained"();--> statement-breakpoint
CREATE OR REPLACE FUNCTION "file_versions_writer"() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF NEW.signer IS DISTINCT FROM OLD.signer THEN
        NEW.signer := public."drive_writer_kept"(NEW.signer, NEW.workspace_id);
    END IF;
    IF NEW.written_by IS DISTINCT FROM OLD.written_by THEN
        NEW.written_by := public."drive_writer_kept"(NEW.written_by, NEW.workspace_id);
    END IF;
    IF NEW.restored_by IS DISTINCT FROM OLD.restored_by THEN
        NEW.restored_by := public."drive_writer_kept"(NEW.restored_by, NEW.workspace_id);
    END IF;
    RETURN NEW;
END $$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION "drive_writer_left"() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    UPDATE public."drive_nodes" n SET "metadata_signer" = NULL FROM public."workspaces" w
        WHERE n."metadata_signer" = OLD.id AND w."id" = n."workspace_id" AND w."owner_kind" <> 'group';
    UPDATE public."file_versions" v SET "signer" = NULL, "written_by" = nullif(v."written_by", OLD.id) FROM public."workspaces" w
        WHERE v."signer" = OLD.id AND w."id" = v."workspace_id" AND w."owner_kind" <> 'group';
    -- What somebody else has signed since: a key change, or a version put back.
    UPDATE public."file_versions" v SET "written_by" = NULL FROM public."workspaces" w
        WHERE v."written_by" = OLD.id AND w."id" = v."workspace_id" AND w."owner_kind" <> 'group';
    UPDATE public."file_versions" v SET "restored_by" = NULL FROM public."workspaces" w
        WHERE v."restored_by" = OLD.id AND w."id" = v."workspace_id" AND w."owner_kind" <> 'group';
    RETURN NULL;
END $$;--> statement-breakpoint
DROP TRIGGER "file_versions_writer" ON "file_versions";--> statement-breakpoint
CREATE TRIGGER "file_versions_writer" BEFORE INSERT OR UPDATE OF "signer", "written_by", "restored_by" ON "file_versions"
    FOR EACH ROW EXECUTE FUNCTION "file_versions_writer"();
