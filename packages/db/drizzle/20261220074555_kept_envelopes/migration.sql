-- What a move, a restore to the top folder or a rename replaced, until the owner's device has checked
-- the item (docs/drive-design.md, "Envelopes kept after a move or a rename"): three empty tables.
-- Hand-edited: the comments and lock_timeout.
-- Locks: the foreign keys lock "drive_nodes" and "workspaces" against writes until the run commits:
-- milliseconds, as there is nothing to check. lock_timeout bounds each wait, so a long transaction
-- ahead can't queue every write in Drive behind this migration: it fails and is run again instead.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "drive_kept_keys" (
	"node_id" uuid,
	"replaced_seq" bigint,
	"workspace_id" uuid NOT NULL,
	"key_envelope" bytea NOT NULL,
	"key_epoch" integer NOT NULL,
	"parent_id" uuid NOT NULL,
	"parent_key_epoch" integer NOT NULL,
	"replaced_by" uuid,
	"by_other" boolean NOT NULL,
	"repaired" boolean NOT NULL,
	CONSTRAINT "drive_kept_keys_pkey" PRIMARY KEY("node_id","replaced_seq"),
	CONSTRAINT "drive_kept_keys_valid" CHECK (octet_length("key_envelope") = 72 and "key_epoch" >= 1 and "parent_key_epoch" >= 1)
);
--> statement-breakpoint
CREATE TABLE "drive_kept_names" (
	"node_id" uuid,
	"metadata_version" integer,
	"workspace_id" uuid NOT NULL,
	"key_epoch" integer NOT NULL,
	"metadata_envelope" bytea NOT NULL,
	"metadata_signer" uuid,
	"metadata_signature" bytea,
	"metadata_origin_envelope" bytea,
	"metadata_origin_key_envelope" bytea,
	"metadata_origin_signer" uuid,
	"metadata_origin_signature" bytea,
	"metadata_rekey_signature" bytea,
	"by_other" boolean NOT NULL,
	CONSTRAINT "drive_kept_names_pkey" PRIMARY KEY("node_id","metadata_version"),
	CONSTRAINT "drive_kept_names_valid" CHECK (octet_length("metadata_envelope") between 42 and 4136 and "key_epoch" >= 1 and "metadata_version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "drive_kept_steps" (
	"workspace_id" uuid NOT NULL,
	"node_id" uuid NOT NULL,
	"key_epoch" integer NOT NULL,
	"key_envelope" bytea NOT NULL,
	"parent_id" uuid,
	"parent_key_epoch" integer NOT NULL,
	"previous" boolean NOT NULL,
	CONSTRAINT "drive_kept_steps_wrap" UNIQUE NULLS NOT DISTINCT("workspace_id","node_id","key_epoch","key_envelope","parent_id","parent_key_epoch"),
	CONSTRAINT "drive_kept_steps_valid" CHECK (octet_length("key_envelope") = 72 and "key_epoch" >= 1 and "parent_key_epoch" >= 1)
);
--> statement-breakpoint
CREATE INDEX "drive_kept_keys_workspace_idx" ON "drive_kept_keys" ("workspace_id","node_id");--> statement-breakpoint
CREATE INDEX "drive_kept_keys_parent_idx" ON "drive_kept_keys" ("parent_id","parent_key_epoch");--> statement-breakpoint
CREATE INDEX "drive_kept_names_workspace_idx" ON "drive_kept_names" ("workspace_id","node_id");--> statement-breakpoint
CREATE INDEX "drive_kept_steps_parent_idx" ON "drive_kept_steps" ("parent_id","parent_key_epoch");--> statement-breakpoint
ALTER TABLE "drive_kept_keys" ADD CONSTRAINT "drive_kept_keys_node_id_drive_nodes_id_fkey" FOREIGN KEY ("node_id") REFERENCES "drive_nodes"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "drive_kept_keys" ADD CONSTRAINT "drive_kept_keys_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "drive_kept_names" ADD CONSTRAINT "drive_kept_names_node_id_drive_nodes_id_fkey" FOREIGN KEY ("node_id") REFERENCES "drive_nodes"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "drive_kept_names" ADD CONSTRAINT "drive_kept_names_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "drive_kept_steps" ADD CONSTRAINT "drive_kept_steps_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;