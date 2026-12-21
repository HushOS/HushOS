-- Whether a key change is being walked: when it started, a batch last landed or a device last asked
-- for its work, and how many asks since. A personal drive holds writes under a folder the change
-- hasn't reached only while it is walked (underUnrotatedParent, rotationAsked).
-- Hand-edited: the comments and lock_timeout.
-- Locks: ACCESS EXCLUSIVE on "drive_rotations" for a moment. Both defaults are stable, so the table
-- isn't rewritten. lock_timeout bounds the wait behind a long transaction.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "drive_rotations" ADD COLUMN "walked_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "drive_rotations" ADD COLUMN "walk_asks" smallint DEFAULT 0 NOT NULL;
