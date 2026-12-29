-- The email before older versions go once a plan has ended (docs/version-history-design.md 3): who is owed one, and when
-- everybody had it.
-- Hand-edited: this header and the time limit.
-- Locks: ACCESS EXCLUSIVE on "drive_version_settings" and nothing else that is there, for as long as it takes to add an
-- empty column. A request that reads how long versions are kept waits for that, and holds nothing this waits for but
-- that same table. The new table is empty.
-- A server from before this can run beside it. It writes when a plan ended and not that nobody was told: a `told_at`
-- from before that is taken for none.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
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
CREATE INDEX "drive_version_notices_due_idx" ON "drive_version_notices" ("next_at") WHERE sent_at is null;--> statement-breakpoint
ALTER TABLE "drive_version_notices" ADD CONSTRAINT "drive_version_notices_setting_id_drive_version_settings_id_fkey" FOREIGN KEY ("setting_id") REFERENCES "drive_version_settings"("id") ON DELETE CASCADE;