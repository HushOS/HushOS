-- When a device last asked for a key change's work or sent a batch of it: a personal drive refuses
-- writes under a folder that change hasn't reached only while it is walked (underUnrotatedParent).
-- Hand-edited: the comments and lock_timeout.
-- Locks: ACCESS EXCLUSIVE on "drive_rotations" for a moment. now() is stable, so the column is added
-- without rewriting the table. lock_timeout bounds the wait behind a long transaction.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "drive_rotations" ADD COLUMN "walked_at" timestamp with time zone DEFAULT now() NOT NULL;
