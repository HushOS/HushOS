-- The email before older versions go once a plan has ended (docs/version-history-design.md 3): who is owed one, when
-- everybody had it, and until when a family's plan gave something ("gave_until"), which billing writes from now on.
-- Hand-edited: this header, the time limit and the locks.
-- Locks: ACCESS EXCLUSIVE on "group_storage" and "drive_version_settings", for as long as it takes to add an empty column
-- to each. Requests take the two in either order, so they are had together or not at all, as in
-- 20261229120624_versions_space, with the lock before them that ends an autovacuum. The new table is empty.
-- A server from before this can run beside it. It writes when a plan ended and not that nobody was told: a `told_at`
-- from before that is taken for none. It leaves "gave_until" as it is, so the plans' own dates go on counting as well.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
LOCK TABLE "group_storage", "drive_version_settings" IN SHARE UPDATE EXCLUSIVE MODE;--> statement-breakpoint
DO $$
DECLARE
    "until" timestamptz := clock_timestamp() + interval '30 seconds';
BEGIN
    LOOP
        BEGIN
            LOCK TABLE "group_storage" IN ACCESS EXCLUSIVE MODE;
            LOCK TABLE "drive_version_settings" IN ACCESS EXCLUSIVE MODE NOWAIT;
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
CREATE TABLE "drive_version_notices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"setting_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"gone_at" timestamp with time zone NOT NULL,
	"next_at" timestamp with time zone DEFAULT now() NOT NULL,
	"failures" integer DEFAULT 0 NOT NULL,
	"refused" integer DEFAULT 0 NOT NULL,
	"failed_at" timestamp with time zone,
	"last_failed_at" timestamp with time zone,
	"sent_at" timestamp with time zone,
	CONSTRAINT "drive_version_notices_once" UNIQUE("setting_id","user_id","gone_at"),
	CONSTRAINT "drive_version_notices_valid" CHECK (("failures" = 0) = ("failed_at" is null) and ("failures" = 0) = ("last_failed_at" is null) and "refused" between 0 and "failures")
);
--> statement-breakpoint
ALTER TABLE "drive_version_settings" ADD COLUMN "told_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "group_storage" ADD COLUMN "gave_until" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "drive_version_notices_due_idx" ON "drive_version_notices" ("next_at") WHERE sent_at is null;--> statement-breakpoint
ALTER TABLE "drive_version_notices" ADD CONSTRAINT "drive_version_notices_setting_id_drive_version_settings_id_fkey" FOREIGN KEY ("setting_id") REFERENCES "drive_version_settings"("id") ON DELETE CASCADE;