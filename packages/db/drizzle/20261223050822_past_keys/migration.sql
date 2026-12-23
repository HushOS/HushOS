-- The keys a file had, for the earlier versions still sealed under them (docs/version-history-design.md 4;
-- src/history.ts). Nothing is written to any of it until DRIVE_PAST_KEYS_ENABLED is on.
-- Hand-edited: the comments, lock_timeout, the order, NOT VALID, the functions and their triggers.
-- Locks until the commit: writes of "workspaces" and "drive_nodes", for the foreign keys and a trigger, and all
-- of "file_versions" (ACCESS EXCLUSIVE), in the order live writes take them. No row is read or rewritten:
-- milliseconds. Every row from before has neither a key_id nor a key_epoch, so there is nothing to validate.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "drive_history_keys" (
	"node_id" uuid,
	"key_id" bytea,
	"workspace_id" uuid NOT NULL,
	"key_envelope" bytea,
	"key_epoch" integer NOT NULL,
	"prev_key_envelope" bytea,
	"prev_key_epoch" integer,
	"prev_listed" bytea,
	"prev_signer" uuid,
	"prev_signer_key_version" integer,
	"prev_signature" bytea,
	"listed" bytea NOT NULL,
	"signer" uuid NOT NULL,
	"signer_key_version" integer NOT NULL,
	"signature" bytea NOT NULL,
	"waits" boolean DEFAULT false NOT NULL,
	CONSTRAINT "drive_history_keys_pkey" PRIMARY KEY("node_id","key_id"),
	CONSTRAINT "drive_history_keys_valid" CHECK (octet_length("key_id") = 16 and octet_length("listed") % 32 = 0 and octet_length("signature") = 64 and "signer_key_version" >= 1 and "key_epoch" >= 1 and ("key_envelope" is null or octet_length("key_envelope") = 136) and ("prev_key_epoch" is null or "prev_key_epoch" >= 1) and ("prev_key_envelope" is null or (octet_length("prev_key_envelope") = 136 and "prev_key_epoch" is not null))),
	CONSTRAINT "drive_history_keys_prev_list_valid" CHECK (num_nulls("prev_listed", "prev_signer", "prev_signer_key_version", "prev_signature") in (0, 4) and ("prev_signature" is null or octet_length("prev_signature") = 64))
);
--> statement-breakpoint
CREATE TABLE "drive_replaced_history" (
	"node_id" uuid,
	"key_id" bytea,
	"workspace_id" uuid NOT NULL,
	"key_epoch" integer NOT NULL,
	"key_envelope" bytea NOT NULL,
	CONSTRAINT "drive_replaced_history_pkey" PRIMARY KEY("node_id","key_id"),
	CONSTRAINT "drive_replaced_history_valid" CHECK (octet_length("key_id") = 16 and octet_length("key_envelope") = 136 and "key_epoch" >= 1)
);
--> statement-breakpoint
CREATE INDEX "drive_history_keys_workspace_idx" ON "drive_history_keys" ("workspace_id");--> statement-breakpoint
CREATE INDEX "drive_replaced_history_workspace_idx" ON "drive_replaced_history" ("workspace_id");--> statement-breakpoint
ALTER TABLE "drive_history_keys" ADD CONSTRAINT "drive_history_keys_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "drive_replaced_history" ADD CONSTRAINT "drive_replaced_history_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "drive_history_keys" ADD CONSTRAINT "drive_history_keys_node_id_drive_nodes_id_fkey" FOREIGN KEY ("node_id") REFERENCES "drive_nodes"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "drive_replaced_history" ADD CONSTRAINT "drive_replaced_history_node_id_drive_nodes_id_fkey" FOREIGN KEY ("node_id") REFERENCES "drive_nodes"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "file_versions" ADD COLUMN "key_id" bytea;--> statement-breakpoint
ALTER TABLE "file_versions" ADD COLUMN "key_epoch" integer;--> statement-breakpoint
ALTER TABLE "file_versions" ADD COLUMN "key_id_waits" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "file_versions" ADD CONSTRAINT "file_versions_key_id_valid" CHECK (("key_id" is null) = ("key_epoch" is null) and ("key_id" is null or (octet_length("key_id") = 16 and "key_epoch" >= 1))) NOT VALID;--> statement-breakpoint
-- A record sealed again without its key being named is under a key nobody named: a container of the previous
-- release beside the new ones knows nothing of key_id and would leave the last key's name on it.
CREATE FUNCTION "file_versions_clear_key_id"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    NEW.key_id := null;
    NEW.key_epoch := null;
    RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER "file_versions_clear_key_id" BEFORE UPDATE OF "content_key_envelope" ON "file_versions"
    FOR EACH ROW WHEN (NEW.key_id IS NOT NULL AND NEW.key_id = OLD.key_id
                       AND NEW.content_key_envelope IS DISTINCT FROM OLD.content_key_envelope)
    EXECUTE FUNCTION "file_versions_clear_key_id"();--> statement-breakpoint
-- A file with past keys gets another key, or a version swapped back, only from a release that carries them: with
-- one that doesn't, beside this one in a rollout or alone after going back, earlier versions there couldn't be
-- opened. A release that does says so in the transaction (carriesPastKeys in src/history.ts), and has no swap for
-- such a file. Both conditions are the triggers' own, so no other write runs anything.
--
-- The functions read the new table as the role that owns it, as "sessions_two_step_guard" does and for its
-- reasons: an install whose application role has no rights on it yet still changes the keys of every other file.
CREATE FUNCTION "drive_past_keys_guard"() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    file uuid;
BEGIN
    IF TG_TABLE_NAME = 'drive_nodes' THEN file := NEW.id; ELSE file := NEW.node_id; END IF;
    IF EXISTS (SELECT 1 FROM public."drive_history_keys" WHERE "node_id" = file) THEN
        RAISE EXCEPTION 'HushOS: file % has past keys, which this release does not carry.', file
            USING ERRCODE = 'object_not_in_prerequisite_state',
                  HINT = 'Go forward to a release that does: "Earlier versions in a key change" in docs/self-hosting.md.';
    END IF;
    RETURN NEW;
END $$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "drive_past_keys_guard"() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER "drive_nodes_past_keys" BEFORE UPDATE OF "key_epoch" ON "drive_nodes"
    FOR EACH ROW WHEN (NEW.kind = 'file' AND NEW.key_epoch IS DISTINCT FROM OLD.key_epoch
                       AND current_setting('drive.carries_past_keys', true) IS DISTINCT FROM 'yes')
    EXECUTE FUNCTION "drive_past_keys_guard"();--> statement-breakpoint
CREATE TRIGGER "file_versions_past_keys" BEFORE UPDATE OF "superseded_at" ON "file_versions"
    FOR EACH ROW WHEN (OLD.superseded_at IS NOT NULL AND NEW.superseded_at IS NULL)
    EXECUTE FUNCTION "drive_past_keys_guard"();
