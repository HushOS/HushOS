-- Items that don't open in a key change (docs/drive-design.md): marks on a node, a version and what is
-- kept for them, and the name record a family member's batch replaced, kept beside the previous key
-- envelope for a freeze to put back. Hand-edited: the comments and lock_timeout.
-- Locks: each ALTER takes its table for a moment. The defaults are constants or absent, so nothing is
-- rewritten.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "drive_kept_keys" ADD COLUMN "frozen" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "drive_kept_keys" ADD COLUMN "held" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "drive_kept_names" ADD COLUMN "unopened" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "drive_kept_names" ADD COLUMN "held" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "drive_nodes" ADD COLUMN "metadata_unopened" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "drive_nodes" ADD COLUMN "prev_metadata_envelope" bytea;--> statement-breakpoint
ALTER TABLE "drive_nodes" ADD COLUMN "prev_metadata_signer" uuid;--> statement-breakpoint
ALTER TABLE "drive_nodes" ADD COLUMN "prev_metadata_signature" bytea;--> statement-breakpoint
ALTER TABLE "drive_nodes" ADD COLUMN "prev_metadata_origin_envelope" bytea;--> statement-breakpoint
ALTER TABLE "drive_nodes" ADD COLUMN "prev_metadata_origin_key_envelope" bytea;--> statement-breakpoint
ALTER TABLE "drive_nodes" ADD COLUMN "prev_metadata_origin_signer" uuid;--> statement-breakpoint
ALTER TABLE "drive_nodes" ADD COLUMN "prev_metadata_origin_signature" bytea;--> statement-breakpoint
ALTER TABLE "drive_nodes" ADD COLUMN "prev_metadata_rekey_signature" bytea;--> statement-breakpoint
ALTER TABLE "drive_nodes" ADD COLUMN "prev_metadata_unopened" boolean;--> statement-breakpoint
ALTER TABLE "drive_rotations" ADD COLUMN "frozen" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "file_versions" ADD COLUMN "unopened" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "drive_kept_keys_frozen_idx" ON "drive_kept_keys" ("node_id") WHERE frozen;