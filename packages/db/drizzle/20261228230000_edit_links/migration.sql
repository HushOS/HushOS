-- Links that let people edit: what a link of that kind keeps, and the public keys each of its
-- generations writes with (docs/editable-links-design.md 6, 11 and 18; edit-links.ts). Nothing makes
-- one while DRIVE_EDIT_LINKS_ENABLED is off, so every link there is has the new columns empty.
-- Hand-edited: this header, the locks and their timeout, the order, the function and NOT VALID.
-- A link that ends loses the new columns too, and the generation it was at ends with it, whichever
-- statement ends the link: drive_links_end is written again with both. It keeps who made the link.
-- A server from before this neither reads nor writes the columns, makes view links alone, and ends a
-- link as it did.
-- Locks: ACCESS EXCLUSIVE on "drive_links" and writes of "workspaces" and "users", which the two foreign
-- keys ask for, until the end. No row is rewritten; "drive_links" is read once, for the index, which has
-- no rows yet.
-- They are taken together or not at all, before anything is done: a request writes the workspace and then
-- its links, so asking for the workspaces while holding the links could end in a deadlock, and a failed
-- deploy. It waits holding none (as versions_index does).
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
DO $$
DECLARE
    "until" timestamptz := clock_timestamp() + interval '30 seconds';
BEGIN
    LOOP
        BEGIN
            LOCK TABLE "workspaces" IN SHARE ROW EXCLUSIVE MODE;
            LOCK TABLE "users" IN SHARE ROW EXCLUSIVE MODE NOWAIT;
            LOCK TABLE "drive_links" IN ACCESS EXCLUSIVE MODE NOWAIT;
            EXIT;
        EXCEPTION WHEN lock_not_available THEN
            -- Whatever this try had is let go of here.
            IF clock_timestamp() > "until" THEN
                RAISE;
            END IF;
        END;
        PERFORM pg_sleep(0.05);
    END LOOP;
END $$;--> statement-breakpoint
CREATE TABLE "drive_link_generations" (
	"link_id" uuid,
	"generation" integer,
	"workspace_id" uuid NOT NULL,
	"node_id" uuid NOT NULL,
	"signing_public_key" bytea NOT NULL,
	"ml_dsa_public_key" bytea NOT NULL,
	"word" bytea,
	"word_key_epoch" integer,
	"word_key_version" integer,
	"granter_user_id" uuid,
	"record" bytea,
	"record_signature" bytea,
	"record_ml_dsa_key" bytea,
	"last_key_epoch" integer,
	"ended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "drive_link_generations_pkey" PRIMARY KEY("link_id","generation"),
	CONSTRAINT "drive_link_generations_keys_valid" CHECK ("generation" > 0 and octet_length("signing_public_key") = 32 and octet_length("ml_dsa_public_key") = 2592),
	CONSTRAINT "drive_link_generations_vouched" CHECK (case when "word" is not null then octet_length("word") = 4691 and "word_key_epoch" is not null and "word_key_version" is not null and num_nonnulls("record", "record_signature", "record_ml_dsa_key") = 0 else num_nonnulls("word_key_epoch", "word_key_version") = 0 and num_nulls("record", "record_signature", "record_ml_dsa_key") = 0 and octet_length("record") <= 1024 and (octet_length("record_ml_dsa_key") = 1952 and octet_length("record_signature") = 3373 or octet_length("record_ml_dsa_key") = 2592 and octet_length("record_signature") = 4691) end),
	CONSTRAINT "drive_link_generations_ended" CHECK (("ended_at" is null) = ("last_key_epoch" is null))
);
--> statement-breakpoint
ALTER TABLE "drive_links" ADD COLUMN "generation" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "drive_links" ADD COLUMN "writer_record" bytea;--> statement-breakpoint
ALTER TABLE "drive_links" ADD COLUMN "writer_record_key_version" integer;--> statement-breakpoint
ALTER TABLE "drive_links" ADD COLUMN "space_limit" bigint;--> statement-breakpoint
ALTER TABLE "drive_links" ADD COLUMN "choice" text;--> statement-breakpoint
ALTER TABLE "drive_links" ADD COLUMN "choice_since" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "drive_link_generations_workspace_idx" ON "drive_link_generations" ("workspace_id");--> statement-breakpoint
CREATE INDEX "drive_links_edit_ends_idx" ON "drive_links" ("expires_at") WHERE role = 'editor' and revoked_at is null;--> statement-breakpoint
ALTER TABLE "drive_link_generations" ADD CONSTRAINT "drive_link_generations_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "drive_link_generations" ADD CONSTRAINT "drive_link_generations_granter_user_id_users_id_fkey" FOREIGN KEY ("granter_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
CREATE OR REPLACE FUNCTION "drive_links_end"() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF TG_OP = 'UPDATE' AND OLD.revoked_at IS NULL AND OLD.generation > 0 THEN
        UPDATE public."drive_link_generations"
        SET ended_at = NEW.revoked_at, last_key_epoch = OLD.key_epoch
        WHERE link_id = OLD.id AND generation = OLD.generation AND ended_at IS NULL;
        -- Who made it, which without a generation is read from here (linkMaker in src/family-shares.ts).
        NEW.shared_by := OLD.granter_user_id;
    END IF;
    NEW.role := 'viewer';
    NEW.token_hash := NULL;
    NEW.key_epoch := 1;
    NEW.link_envelope := ''::bytea;
    NEW.link_salt := ''::bytea;
    NEW.secret_envelope := NULL;
    NEW.note_envelope := NULL;
    NEW.has_password := false;
    NEW.kdf_version := 2;
    NEW.expires_at := NULL;
    NEW.use_count := 0;
    NEW.last_used_at := NULL;
    NEW.record := NULL;
    NEW.record_signature := NULL;
    NEW.record_ml_dsa_key := NULL;
    NEW.generation := 0;
    NEW.writer_record := NULL;
    NEW.writer_record_key_version := NULL;
    NEW.space_limit := NULL;
    NEW.choice := NULL;
    NEW.choice_since := NULL;
    RETURN NEW;
END $$;--> statement-breakpoint
ALTER TABLE "drive_links" ADD CONSTRAINT "drive_links_kind_valid" CHECK ("generation" >= 0 and ("revoked_at" is null or ("generation" = 0 and "choice" is null)) and case when "role" = 'viewer' then num_nonnulls("writer_record", "writer_record_key_version", "space_limit") = 0 else "generation" > 0 and "secret_envelope" is null and "expires_at" is not null and "writer_record" is not null and octet_length("writer_record") = 136 and ("writer_record_key_version" is null) = ("record" is null) and ("space_limit" is null or "space_limit" > 0) end) NOT VALID;--> statement-breakpoint
ALTER TABLE "drive_links" ADD CONSTRAINT "drive_links_choice_valid" CHECK (("choice" is null) = ("choice_since" is null) and ("choice" is null or "choice" in ('left', 'removed'))) NOT VALID;
