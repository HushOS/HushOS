-- Items that don't open in a key change (docs/drive-design.md): marks on a node, a version and what is
-- kept for them. Hand-edited: the comments and lock_timeout.
-- Locks: each ALTER takes its table for a moment. The defaults are constants, so nothing is rewritten.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "drive_kept_keys" ADD COLUMN "frozen" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "drive_kept_keys" ADD COLUMN "held" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "drive_kept_names" ADD COLUMN "unopened" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "drive_kept_names" ADD COLUMN "held" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "drive_nodes" ADD COLUMN "metadata_unopened" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "drive_rotations" ADD COLUMN "frozen" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "file_versions" ADD COLUMN "unopened" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "drive_kept_keys_frozen_idx" ON "drive_kept_keys" ("node_id") WHERE frozen;