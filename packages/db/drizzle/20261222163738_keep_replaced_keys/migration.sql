-- What a key change's batch replaced when a member who doesn't manage the family sent it, kept until a
-- manager's device has compared it with what took its place (src/kept.ts, keepReplaced).
-- Hand-edited: the comments and lock_timeout.
-- How long rows live: until a manager's device confirms the item, with no limit in time, since nobody has
-- to open the app. What deletes them: that confirmation (src/kept-repair.ts, confirmReplaced); deleting the
-- item or the version for good (src/drive.ts, purgeOne and purgeVersion); and, by the references to
-- "workspaces", deleting the family folder, the family or the drive itself. An account's deletion leaves a
-- family's rows, as it leaves the family's files: the ids in "signer", "origin_signer" and "replaced_by"
-- are plain ones.
-- "repair_until" is null for every change but one a manager's device started to put something back.
-- Only adds: the release before this one neither reads nor writes any of it, and runs on beside it.
-- Locks: SHARE ROW EXCLUSIVE on "drive_nodes" and "workspaces" for a moment, for the references, and
-- ACCESS EXCLUSIVE on "drive_rotations" for its column. Nothing is read or rewritten there. lock_timeout bounds the wait behind a long transaction.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "drive_replaced_keys" (
	"node_id" uuid,
	"replaced_seq" bigint,
	"workspace_id" uuid NOT NULL,
	"key_envelope" bytea NOT NULL,
	"key_epoch" integer NOT NULL,
	"parent_id" uuid NOT NULL,
	"parent_key_epoch" integer NOT NULL,
	CONSTRAINT "drive_replaced_keys_pkey" PRIMARY KEY("node_id","replaced_seq"),
	CONSTRAINT "drive_replaced_keys_valid" CHECK (octet_length("key_envelope") = 72 and "key_epoch" >= 1 and "parent_key_epoch" >= 1)
);
--> statement-breakpoint
CREATE TABLE "drive_replaced_parts" (
	"workspace_id" uuid NOT NULL,
	"node_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"metadata_version" integer,
	"version_id" uuid,
	"key_epoch" integer NOT NULL,
	"envelope" bytea NOT NULL,
	"signer" uuid,
	"signature" bytea,
	"origin_envelope" bytea,
	"origin_key_envelope" bytea,
	"origin_signer" uuid,
	"origin_signature" bytea,
	"rekey_signature" bytea,
	"unopened" boolean DEFAULT false NOT NULL,
	"replaced_by" uuid[] NOT NULL,
	CONSTRAINT "drive_replaced_parts_once" UNIQUE NULLS NOT DISTINCT("node_id","metadata_version","version_id"),
	CONSTRAINT "drive_replaced_parts_valid" CHECK ("key_epoch" >= 1 and case "kind"
                when 'name' then "metadata_version" is not null and "version_id" is null
                when 'version' then "metadata_version" is null and "version_id" is not null
                else false end)
);
--> statement-breakpoint
CREATE TABLE "drive_replaced_steps" (
	"workspace_id" uuid NOT NULL,
	"node_id" uuid NOT NULL,
	"key_epoch" integer NOT NULL,
	"key_envelope" bytea NOT NULL,
	"parent_id" uuid,
	"parent_key_epoch" integer NOT NULL,
	"previous" boolean NOT NULL,
	CONSTRAINT "drive_replaced_steps_wrap" UNIQUE NULLS NOT DISTINCT("workspace_id","node_id","key_epoch","key_envelope","parent_id","parent_key_epoch"),
	CONSTRAINT "drive_replaced_steps_valid" CHECK (octet_length("key_envelope") = 72 and "key_epoch" >= 1 and "parent_key_epoch" >= 1)
);
--> statement-breakpoint
CREATE INDEX "drive_replaced_keys_workspace_idx" ON "drive_replaced_keys" ("workspace_id","node_id");--> statement-breakpoint
CREATE INDEX "drive_replaced_keys_parent_idx" ON "drive_replaced_keys" ("parent_id","parent_key_epoch");--> statement-breakpoint
CREATE INDEX "drive_replaced_parts_workspace_idx" ON "drive_replaced_parts" ("workspace_id","node_id");--> statement-breakpoint
CREATE INDEX "drive_replaced_steps_parent_idx" ON "drive_replaced_steps" ("parent_id","parent_key_epoch");--> statement-breakpoint
ALTER TABLE "drive_replaced_keys" ADD CONSTRAINT "drive_replaced_keys_node_id_drive_nodes_id_fkey" FOREIGN KEY ("node_id") REFERENCES "drive_nodes"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "drive_replaced_keys" ADD CONSTRAINT "drive_replaced_keys_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "drive_replaced_parts" ADD CONSTRAINT "drive_replaced_parts_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "drive_replaced_parts" ADD CONSTRAINT "drive_replaced_parts_node_id_drive_nodes_id_fkey" FOREIGN KEY ("node_id") REFERENCES "drive_nodes"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "drive_replaced_steps" ADD CONSTRAINT "drive_replaced_steps_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "drive_rotations" ADD COLUMN "repair_until" timestamp with time zone;
