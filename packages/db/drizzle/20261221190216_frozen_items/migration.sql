-- Items that don't open in a key change (docs/drive-design.md): marks on a node, a version, what is
-- kept for them and a report's snapshot of them, and the name record a family member's batch replaced,
-- kept beside the previous key envelope for a freeze to put back. Hand-edited: the comments, the
-- trigger and lock_timeout.
-- Locks: each ALTER takes its table for a moment. The defaults are constants or absent, so nothing is
-- rewritten.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "drive_kept_keys" ADD COLUMN "frozen" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "drive_kept_keys" ADD COLUMN "held" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "drive_kept_names" ADD COLUMN "unopened" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "drive_kept_names" ADD COLUMN "held" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "drive_nodes" ADD COLUMN "metadata_unopened" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "drive_nodes" ADD COLUMN "prev_metadata_version" integer;--> statement-breakpoint
ALTER TABLE "drive_nodes" ADD COLUMN "prev_metadata_envelope" bytea;--> statement-breakpoint
ALTER TABLE "drive_nodes" ADD COLUMN "prev_metadata_signer" uuid;--> statement-breakpoint
ALTER TABLE "drive_nodes" ADD COLUMN "prev_metadata_signature" bytea;--> statement-breakpoint
ALTER TABLE "drive_nodes" ADD COLUMN "prev_metadata_origin_envelope" bytea;--> statement-breakpoint
ALTER TABLE "drive_nodes" ADD COLUMN "prev_metadata_origin_key_envelope" bytea;--> statement-breakpoint
ALTER TABLE "drive_nodes" ADD COLUMN "prev_metadata_origin_signer" uuid;--> statement-breakpoint
ALTER TABLE "drive_nodes" ADD COLUMN "prev_metadata_origin_signature" bytea;--> statement-breakpoint
ALTER TABLE "drive_nodes" ADD COLUMN "prev_metadata_rekey_signature" bytea;--> statement-breakpoint
ALTER TABLE "drive_nodes" ADD COLUMN "prev_metadata_unopened" boolean;--> statement-breakpoint
ALTER TABLE "drive_report_items" ADD COLUMN "metadata_unopened" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "drive_report_items" ADD COLUMN "version_unopened" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "drive_rotations" ADD COLUMN "frozen" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "file_versions" ADD COLUMN "unopened" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "drive_kept_keys_frozen_idx" ON "drive_kept_keys" ("node_id") WHERE frozen;--> statement-breakpoint
-- A new name clears the mark, whoever writes it: a container of the previous release beside the new
-- ones knows nothing of it, and its rename would leave a good name marked as never opening.
CREATE FUNCTION "drive_nodes_clear_unopened"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.metadata_unopened AND OLD.metadata_unopened
       AND NEW.metadata_envelope IS DISTINCT FROM OLD.metadata_envelope THEN
        NEW.metadata_unopened := false;
    END IF;
    RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER "drive_nodes_clear_unopened" BEFORE UPDATE OF "metadata_envelope" ON "drive_nodes"
    FOR EACH ROW EXECUTE FUNCTION "drive_nodes_clear_unopened"();
