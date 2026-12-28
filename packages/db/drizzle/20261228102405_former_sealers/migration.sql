-- A family's shares and links go on when the account of whoever made or last sealed one is deleted
-- (keepSealer in src/auth.ts). Until now they went with it: their granter's key cascaded.
-- "drive_former_sealers" keeps the public keys such a share opens with, until it is sealed anew.
-- Hand-edited: this header, the lock timeout, NOT VALID, the validation and the trigger's function.
-- A server from before this, beside the new ones: it always writes a granter, lists no share without
-- one, and an account deleted there leaves its shares in place without the keys, unlisted until the key
-- change that departure owes. It leaves "former_sealer_id" when it seals a share anew, where it is read
-- no more, and a deleted maker's note on a link: the cleanup job clears both.
-- Locks: ACCESS EXCLUSIVE on "drive_shares" and "drive_links", and writes of "users", until the end.
-- No row is rewritten. The tables are read for the three constraints and the two indexes: 0.4 s with a million shares and
-- a million links.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "drive_former_sealers" (
	"user_id" uuid PRIMARY KEY,
	"version" smallint NOT NULL,
	"key_version" integer NOT NULL,
	"encryption_public_key" bytea NOT NULL,
	"signing_public_key" bytea NOT NULL,
	"ml_dsa_public_key" bytea NOT NULL,
	"kem_public_key" bytea NOT NULL,
	"keys_signature" bytea NOT NULL,
	"links" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "drive_former_sealers_keys_valid" CHECK ("version" in (2, 3) and "key_version" > 0 and octet_length("encryption_public_key") = 32 and octet_length("signing_public_key") = 32)
);--> statement-breakpoint
ALTER TABLE "drive_shares" ADD COLUMN "former_sealer_id" uuid;--> statement-breakpoint
ALTER TABLE "drive_shares" ALTER COLUMN "granter_user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "drive_links" ALTER COLUMN "granter_user_id" DROP NOT NULL;--> statement-breakpoint
CREATE OR REPLACE FUNCTION "drive_shares_end"() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    NEW.role := 'viewer';
    NEW.key_epoch := 1;
    NEW.share_envelope := ''::bytea;
    NEW.prev_share_envelope := NULL;
    NEW.prev_key_epoch := NULL;
    NEW.record := NULL;
    NEW.record_signature := NULL;
    NEW.record_ml_dsa_key := NULL;
    NEW.former_sealer_id := NULL;
    NEW.updated_at := NEW.revoked_at;
    -- What moved into and out of it: its recipient is told only that it is over.
    DELETE FROM public."drive_share_events" WHERE share_id = NEW.id;
    RETURN NEW;
END $$;--> statement-breakpoint
ALTER TABLE "drive_shares" DROP CONSTRAINT "drive_shares_ended_empty", ADD CONSTRAINT "drive_shares_ended_empty" CHECK ("revoked_at" is null or ("share_envelope" = ''::bytea and "prev_share_envelope" is null and "prev_key_epoch" is null and "record" is null and "former_sealer_id" is null)) NOT VALID;--> statement-breakpoint
ALTER TABLE "drive_shares" DROP CONSTRAINT "drive_shares_granter_user_id_users_id_fkey", ADD CONSTRAINT "drive_shares_granter_user_id_users_id_fkey" FOREIGN KEY ("granter_user_id") REFERENCES "users"("id") ON DELETE SET NULL NOT VALID;--> statement-breakpoint
ALTER TABLE "drive_links" DROP CONSTRAINT "drive_links_granter_user_id_users_id_fkey", ADD CONSTRAINT "drive_links_granter_user_id_users_id_fkey" FOREIGN KEY ("granter_user_id") REFERENCES "users"("id") ON DELETE SET NULL NOT VALID;--> statement-breakpoint
CREATE INDEX "drive_shares_former_sealer_idx" ON "drive_shares" ("former_sealer_id") WHERE former_sealer_id is not null;--> statement-breakpoint
CREATE INDEX "drive_links_orphaned_note_idx" ON "drive_links" ("id") WHERE granter_user_id is null and note_envelope is not null;--> statement-breakpoint
ALTER TABLE "drive_shares" VALIDATE CONSTRAINT "drive_shares_ended_empty", VALIDATE CONSTRAINT "drive_shares_granter_user_id_users_id_fkey";--> statement-breakpoint
ALTER TABLE "drive_links" VALIDATE CONSTRAINT "drive_links_granter_user_id_users_id_fkey";
