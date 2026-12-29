-- A family's stand-in taking over: who asked and since when (docs/groups-design.md 3.7; src/takeovers.ts).
-- Hand-edited: this header and the locks.
-- Locks: SHARE ROW EXCLUSIVE on "groups" and "users", which the two foreign keys take, together or not at all, as in
-- 20261228230500_former_writers: reads go on, and a write that is between the two is never ended for this. Before that a
-- lock no request waits for, SHARE UPDATE EXCLUSIVE: Postgres ends an autovacuum that is in its way, which it doesn't
-- for a lock taken with NOWAIT, and begins no other. The new table is empty, so nothing is read or written under them.
-- A server from before this can run beside the new ones: it doesn't know the table and ends nothing in it, and until
-- the switch no list names a stand-in, so nobody can ask.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
LOCK TABLE "groups", "users" IN SHARE UPDATE EXCLUSIVE MODE;--> statement-breakpoint
DO $$
DECLARE
    "until" timestamptz := clock_timestamp() + interval '30 seconds';
BEGIN
    LOOP
        BEGIN
            LOCK TABLE "groups" IN SHARE ROW EXCLUSIVE MODE;
            LOCK TABLE "users" IN SHARE ROW EXCLUSIVE MODE NOWAIT;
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
CREATE TABLE "group_takeovers" (
	"group_id" uuid PRIMARY KEY,
	"stand_in_user_id" uuid,
	"began_at" timestamp with time zone NOT NULL,
	"ready_at" timestamp with time zone NOT NULL,
	"old_app_ended" boolean DEFAULT false NOT NULL,
	CONSTRAINT "group_takeovers_times_valid" CHECK ("ready_at" > "began_at")
);--> statement-breakpoint
CREATE INDEX "group_takeovers_stand_in_idx" ON "group_takeovers" ("stand_in_user_id") WHERE "stand_in_user_id" is not null;--> statement-breakpoint
ALTER TABLE "group_takeovers" ADD CONSTRAINT "group_takeovers_group_id_groups_id_fkey" FOREIGN KEY ("group_id") REFERENCES "groups"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "group_takeovers" ADD CONSTRAINT "group_takeovers_stand_in_user_id_users_id_fkey" FOREIGN KEY ("stand_in_user_id") REFERENCES "users"("id") ON DELETE SET NULL;
