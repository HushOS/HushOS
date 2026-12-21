-- The name a family member's batch replaced in a key change, beside the key envelope it replaced, for a
-- freeze to put back (docs/drive-design.md, "Nothing opens its key"). Hand-edited: the comments and
-- lock_timeout.
-- Locks: each ALTER takes drive_nodes for a moment. The columns are nullable with no default, so
-- nothing is rewritten.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "drive_nodes" ADD COLUMN "prev_metadata_envelope" bytea;--> statement-breakpoint
ALTER TABLE "drive_nodes" ADD COLUMN "prev_metadata_signer" uuid;--> statement-breakpoint
ALTER TABLE "drive_nodes" ADD COLUMN "prev_metadata_signature" bytea;--> statement-breakpoint
ALTER TABLE "drive_nodes" ADD COLUMN "prev_metadata_origin_envelope" bytea;--> statement-breakpoint
ALTER TABLE "drive_nodes" ADD COLUMN "prev_metadata_origin_key_envelope" bytea;--> statement-breakpoint
ALTER TABLE "drive_nodes" ADD COLUMN "prev_metadata_origin_signer" uuid;--> statement-breakpoint
ALTER TABLE "drive_nodes" ADD COLUMN "prev_metadata_origin_signature" bytea;--> statement-breakpoint
ALTER TABLE "drive_nodes" ADD COLUMN "prev_metadata_rekey_signature" bytea;--> statement-breakpoint
ALTER TABLE "drive_nodes" ADD COLUMN "prev_metadata_unopened" boolean;