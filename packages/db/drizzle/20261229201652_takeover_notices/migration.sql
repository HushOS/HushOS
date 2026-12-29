-- Who is told of a family's stand-in taking over (docs/groups-design.md 3.7; src/takeover-notices.ts): what is owed and
-- not sent yet, how far a take-over's reminders have come, and the eight kinds of notice.
-- "reminded" begins at 0 for a take-over that runs already: it can be finished only once its last reminder is out, which
-- the worker then owes it.
-- Hand-edited: this header and the locks.
-- Locks: SHARE ROW EXCLUSIVE on "groups" and "users", which the new table's foreign keys take, and ACCESS EXCLUSIVE on
-- "group_takeovers" (its column) and "notification_events" (its check), together or not at all, as in
-- 20261229120624_versions_space. The new check reads the events once, 30 days of them at most; nothing is rewritten.
-- Before that a lock no request waits for, SHARE UPDATE EXCLUSIVE: Postgres ends an autovacuum that is in its way, which
-- it doesn't for a lock taken with NOWAIT, and begins no other.
-- A server from before this can run beside the new ones: it writes no notice and leaves "reminded" at 0.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
LOCK TABLE "groups", "users", "group_takeovers", "notification_events" IN SHARE UPDATE EXCLUSIVE MODE;--> statement-breakpoint
DO $$
DECLARE
    "until" timestamptz := clock_timestamp() + interval '30 seconds';
BEGIN
    LOOP
        BEGIN
            LOCK TABLE "groups" IN SHARE ROW EXCLUSIVE MODE;
            LOCK TABLE "users" IN SHARE ROW EXCLUSIVE MODE NOWAIT;
            LOCK TABLE "group_takeovers", "notification_events" IN ACCESS EXCLUSIVE MODE NOWAIT;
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
CREATE TABLE "group_takeover_notices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"group_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"stand_in_user_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"channel" text NOT NULL,
	"began_at" timestamp with time zone,
	"event_id" uuid,
	"retry_after" timestamp with time zone,
	"outcome" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "group_takeover_notices_valid" CHECK ("kind" in ('named', 'asked', 'soon', 'stopped', 'ready', 'done') and "channel" in ('push', 'mail') and ("kind" = 'named') = ("began_at" is null) and ("event_id" is null or "channel" = 'push') and ("outcome" is null or ("channel" = 'mail' and "outcome" in ('failed', 'sent'))))
);--> statement-breakpoint
ALTER TABLE "group_takeovers" ADD COLUMN "reminded" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "group_takeover_notices_due_idx" ON "group_takeover_notices" ("channel","retry_after");--> statement-breakpoint
CREATE INDEX "group_takeover_notices_created_idx" ON "group_takeover_notices" ("created_at");--> statement-breakpoint
CREATE INDEX "group_takeover_notices_group_idx" ON "group_takeover_notices" ("group_id");--> statement-breakpoint
CREATE INDEX "group_takeover_notices_user_idx" ON "group_takeover_notices" ("user_id");--> statement-breakpoint
CREATE INDEX "group_takeover_notices_stand_in_idx" ON "group_takeover_notices" ("stand_in_user_id");--> statement-breakpoint
ALTER TABLE "group_takeover_notices" ADD CONSTRAINT "group_takeover_notices_group_id_groups_id_fkey" FOREIGN KEY ("group_id") REFERENCES "groups"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "group_takeover_notices" ADD CONSTRAINT "group_takeover_notices_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "group_takeover_notices" ADD CONSTRAINT "group_takeover_notices_stand_in_user_id_users_id_fkey" FOREIGN KEY ("stand_in_user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "group_takeovers" ADD CONSTRAINT "group_takeovers_reminded_valid" CHECK ("reminded" between 0 and 4);--> statement-breakpoint
ALTER TABLE "notification_events" DROP CONSTRAINT "notification_events_kind_valid", ADD CONSTRAINT "notification_events_kind_valid" CHECK (kind in ('new-device', 'device-removed', 'devices-removed', 'password-attempts', 'two-step-on', 'two-step-off', 'two-step-app-added', 'two-step-app-removed', 'backup-codes-made', 'backup-code-used', 'phrase-used', 'phrase-replaced', 'password-reset', 'account-key-rotated', 'step-failed', 'change-step-failed', 'totp-frozen', 'two-step-key-added', 'two-step-key-removed', 'key-counter', 'two-step-device-added', 'two-step-device-removed', 'approval-request', 'shared', 'family-invitation', 'family-waiting', 'link-files', 'link-quarter', 'link-half', 'link-full', 'stand-in-named', 'takeover-asked', 'takeover-asked-family', 'takeover-soon', 'takeover-stopped', 'takeover-ready', 'takeover-done', 'takeover-done-family'));
