-- What is said about links that let people add files (src/link-notices.ts): four kinds of notification,
-- and on the link what is due, what is said once, and when new files last were.
-- Hand-edited: this header, the lock timeout, and the trigger's function, which now clears those too as
-- a link ends, but for what is due while files wait. Both sides of the change fit a link of before:
-- its three new columns say nothing.
-- Locks: "drive_add_links" and "notification_events" for their checks, which read each once (30 days of
-- events), and the first for its columns, which rewrite nothing: milliseconds in all.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "drive_add_links" ADD COLUMN "notices_due" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "drive_add_links" ADD COLUMN "notices_told" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "drive_add_links" ADD COLUMN "files_told_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "drive_add_links_notices_idx" ON "drive_add_links" ("id") WHERE notices_due <> '{}';--> statement-breakpoint
ALTER TABLE "notification_events" DROP CONSTRAINT "notification_events_kind_valid", ADD CONSTRAINT "notification_events_kind_valid" CHECK (kind in ('new-device', 'device-removed', 'devices-removed', 'password-attempts', 'two-step-on', 'two-step-off', 'two-step-app-added', 'two-step-app-removed', 'backup-codes-made', 'backup-code-used', 'phrase-used', 'phrase-replaced', 'password-reset', 'account-key-rotated', 'step-failed', 'change-step-failed', 'totp-frozen', 'two-step-key-added', 'two-step-key-removed', 'key-counter', 'two-step-device-added', 'two-step-device-removed', 'approval-request', 'shared', 'family-invitation', 'family-waiting', 'link-files', 'link-quarter', 'link-half', 'link-full'));--> statement-breakpoint
ALTER TABLE "drive_add_links" DROP CONSTRAINT "drive_add_links_ended_empty", ADD CONSTRAINT "drive_add_links_ended_empty" CHECK ("revoked_at" is null or (num_nonnulls("token_hash", "pass_hash", "salt", "box", "title", "expires_at", "space_limit", "last_used_at", "files_told_at") = 0 and cardinality("notices_told") = 0 and not "has_password" and "use_count" = 0 and (("waiting" = 0 and "maker_record" is null and "generation" = 1 and cardinality("notices_due") = 0) or ("waiting" > 0 and "maker_record" is not null))));--> statement-breakpoint
CREATE OR REPLACE FUNCTION "drive_add_links_end"() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF NEW.waiting = 0 THEN
        NEW.generation := 1;
        NEW.maker_record := NULL;
        NEW.notices_due := '{}';
    END IF;
    NEW.token_hash := NULL;
    NEW.pass_hash := NULL;
    NEW.salt := NULL;
    NEW.box := NULL;
    NEW.title := NULL;
    NEW.has_password := false;
    NEW.space_limit := NULL;
    NEW.expires_at := NULL;
    NEW.use_count := 0;
    NEW.last_used_at := NULL;
    NEW.notices_told := '{}';
    NEW.files_told_at := NULL;
    NEW.created_at := NEW.revoked_at;
    RETURN NEW;
END $$;
