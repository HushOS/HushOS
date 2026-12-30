-- Choosing how long earlier versions are kept (docs/version-history-design.md 1), and where a round over all drives stopped.
-- "drive_version_settings" names a family without a foreign key from now on, as "drive_room" does. Its row is written with
-- the folder's lock held, and the key's check then waited for the family's row, which a change to the family has while it
-- waits for that folder: Postgres ended one of the two.
-- The UPDATE is the one of 20261229120624_versions_space once more, for whoever left a family through a server of the
-- release before that, which went on for some minutes beside it and wrote nothing down. A record there is stays.
-- Hand-edited: this header, the locks and the UPDATE.
-- Locks: ACCESS EXCLUSIVE on "groups" and "drive_version_settings" (the key between them), and on "workspace_storage" what
-- keeps others from writing to it (the UPDATE), together or not at all, as there. Nothing is rewritten but the rows of
-- those who left.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
LOCK TABLE "groups", "drive_version_settings", "workspace_storage" IN SHARE UPDATE EXCLUSIVE MODE;--> statement-breakpoint
DO $$
DECLARE
    "until" timestamptz := clock_timestamp() + interval '30 seconds';
BEGIN
    LOOP
        BEGIN
            LOCK TABLE "groups" IN ACCESS EXCLUSIVE MODE;
            LOCK TABLE "drive_version_settings" IN ACCESS EXCLUSIVE MODE NOWAIT;
            LOCK TABLE "workspace_storage" IN SHARE ROW EXCLUSIVE MODE NOWAIT;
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
CREATE TABLE "drive_rounds" (
	"name" text PRIMARY KEY,
	"after" uuid NOT NULL
);
--> statement-breakpoint
ALTER TABLE "drive_version_settings" DROP CONSTRAINT "drive_version_settings_group_id_groups_id_fkey";--> statement-breakpoint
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
WHERE s."workspace_id" = gone."workspace_id" AND s."family_until" IS NULL;
