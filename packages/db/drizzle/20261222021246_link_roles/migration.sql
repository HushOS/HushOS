-- What a link allows. Every link today is a view link, which the default says for each row there is
-- and for each one a server from before this makes. No route makes an 'editor' link yet: a key change
-- by an app that doesn't know them has to pass them by first (rotations.ts, knownLinkRoles).
-- Hand-edited: the comments and lock_timeout.
-- Locks: ACCESS EXCLUSIVE on "drive_links" for a moment. The default is constant, so the table isn't
-- rewritten; the check reads it once. lock_timeout bounds the wait behind a long transaction.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "drive_links" ADD COLUMN "role" text DEFAULT 'viewer' NOT NULL;--> statement-breakpoint
ALTER TABLE "drive_links" ADD CONSTRAINT "drive_links_role_valid" CHECK ("role" in ('viewer', 'editor'));