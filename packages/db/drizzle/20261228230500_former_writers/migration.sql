-- Who wrote a name or a version, once their account is deleted: "drive_nodes"."metadata_signer", "file_versions"."signer"
-- and "written_by". A family's folder keeps the account's id, so that its files still say who wrote them, also after the
-- key change that follows. Everywhere else the three are emptied, as the foreign keys did for the first two.
-- And the public keys such an account had before (the last part): they can't be had again, so the database keeps them.
-- Hand-edited: this header, the locks, both UPDATEs, the functions and the triggers. In the foreign keys' place:
--   "drive_writer_left" empties the columns as an account goes, whichever release deletes it.
--   "drive_writer_kept" holds the account's row while a write that names it is under way, as a foreign key does, so that a
--   deletion sees the write or the write sees that the account is gone. It is then left out, and the write goes on.
-- The first UPDATE: "written_by" had no foreign key and named accounts already gone. The folders of families keep theirs.
-- It reads every version once, under the locks: before them an account could still write and be deleted. Not through the
-- new index, which Postgres may not use in the transaction that made it (pg_index.indcheckxmin).
-- A server from before this can run beside the new ones: what it deletes and writes goes through the same triggers.
-- Locks: ACCESS EXCLUSIVE on "users" (dropping a key to it takes that), "drive_nodes", "file_versions" and
-- "drive_former_sealers", together or not at all, as in 20261228164900_versions_index: requests take them in no one order.
-- Held while the versions are read and the index is made. Before that a lock no request waits for, SHARE UPDATE EXCLUSIVE:
-- Postgres ends an autovacuum that is in its way, which it doesn't for a lock taken with NOWAIT, and begins no other.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL jit = off;--> statement-breakpoint
LOCK TABLE "users", "drive_nodes", "file_versions", "drive_former_sealers" IN SHARE UPDATE EXCLUSIVE MODE;--> statement-breakpoint
DO $$
DECLARE
    "until" timestamptz := clock_timestamp() + interval '30 seconds';
BEGIN
    LOOP
        BEGIN
            LOCK TABLE "users" IN ACCESS EXCLUSIVE MODE;
            LOCK TABLE "drive_nodes", "file_versions", "drive_former_sealers" IN ACCESS EXCLUSIVE MODE NOWAIT;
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
ALTER TABLE "drive_nodes" DROP CONSTRAINT "drive_nodes_metadata_signer_users_id_fkey";--> statement-breakpoint
ALTER TABLE "file_versions" DROP CONSTRAINT "file_versions_signer_users_id_fkey";--> statement-breakpoint
UPDATE "file_versions" v SET "written_by" = NULL FROM "workspaces" w
    WHERE w."id" = v."workspace_id" AND w."owner_kind" <> 'group' AND v."written_by" IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM "users" u WHERE u."id" = v."written_by");--> statement-breakpoint
CREATE INDEX "file_versions_written_by_idx" ON "file_versions" ("written_by") WHERE written_by is not null;--> statement-breakpoint
CREATE FUNCTION "drive_writer_kept"("account" uuid, "drive" uuid) RETURNS uuid LANGUAGE plpgsql STRICT
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    PERFORM 1 FROM public."users" WHERE "id" = "account" FOR KEY SHARE;
    IF FOUND OR EXISTS (SELECT 1 FROM public."workspaces" WHERE "id" = "drive" AND "owner_kind" = 'group') THEN
        RETURN "account";
    END IF;
    RETURN NULL;
END $$;--> statement-breakpoint
CREATE FUNCTION "drive_nodes_writer"() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    -- OLD is null for a new row.
    IF NEW.metadata_signer IS DISTINCT FROM OLD.metadata_signer THEN
        NEW.metadata_signer := public."drive_writer_kept"(NEW.metadata_signer, NEW.workspace_id);
    END IF;
    RETURN NEW;
END $$;--> statement-breakpoint
CREATE FUNCTION "file_versions_writer"() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF NEW.signer IS DISTINCT FROM OLD.signer THEN
        NEW.signer := public."drive_writer_kept"(NEW.signer, NEW.workspace_id);
    END IF;
    IF NEW.written_by IS DISTINCT FROM OLD.written_by THEN
        NEW.written_by := public."drive_writer_kept"(NEW.written_by, NEW.workspace_id);
    END IF;
    RETURN NEW;
END $$;--> statement-breakpoint
CREATE FUNCTION "drive_writer_left"() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    UPDATE public."drive_nodes" n SET "metadata_signer" = NULL FROM public."workspaces" w
        WHERE n."metadata_signer" = OLD.id AND w."id" = n."workspace_id" AND w."owner_kind" <> 'group';
    UPDATE public."file_versions" v SET "signer" = NULL, "written_by" = nullif(v."written_by", OLD.id) FROM public."workspaces" w
        WHERE v."signer" = OLD.id AND w."id" = v."workspace_id" AND w."owner_kind" <> 'group';
    -- What somebody else has signed since: a key change, or a version put back.
    UPDATE public."file_versions" v SET "written_by" = NULL FROM public."workspaces" w
        WHERE v."written_by" = OLD.id AND w."id" = v."workspace_id" AND w."owner_kind" <> 'group';
    RETURN NULL;
END $$;--> statement-breakpoint
CREATE TRIGGER "drive_nodes_writer" BEFORE INSERT OR UPDATE OF "metadata_signer" ON "drive_nodes"
    FOR EACH ROW EXECUTE FUNCTION "drive_nodes_writer"();--> statement-breakpoint
CREATE TRIGGER "file_versions_writer" BEFORE INSERT OR UPDATE OF "signer", "written_by" ON "file_versions"
    FOR EACH ROW EXECUTE FUNCTION "file_versions_writer"();--> statement-breakpoint
CREATE TRIGGER "drive_writer_left" AFTER DELETE ON "users"
    FOR EACH ROW EXECUTE FUNCTION "drive_writer_left"();--> statement-breakpoint
-- The keys of an account that replaced them, for what it signed with those before. Whether any record needs them only the
-- weekly job can say (cleanupHalves), so they are kept of everybody who goes ("signed") until it has looked. The previous
-- release keeps none of them, and its job doesn't count records in version 1: neither may let them go.
CREATE FUNCTION "drive_base64url"("bytes" bytea) RETURNS text LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
SET search_path = pg_catalog, pg_temp AS $$
    SELECT translate(encode("bytes", 'base64'), E'+/=\n', '-_')
$$;--> statement-breakpoint
CREATE FUNCTION "drive_writer_keys"() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    -- Of an account on version 2 keys, whose links are all of one kind. One on version 3 has its row by now (keepSealer).
    INSERT INTO public."drive_former_sealers" ("user_id", "version", "key_version", "encryption_public_key",
        "signing_public_key", "ml_dsa_public_key", "kem_public_key", "keys_signature", "links", "signed")
    SELECT i."user_id", i."version", i."key_version", i."encryption_public_key", i."signing_public_key",
        i."ml_dsa_public_key", i."kem_public_key", i."keys_signature", l."links", true
    FROM public."account_identities" i, LATERAL (
        -- As encodeLink has them (packages/crypto).
        SELECT jsonb_agg(jsonb_build_object(
            'oldKeyVersion', h."key_version", 'newKeyVersion', h."replaced_by_key_version",
            'oldEncryptionPublicKey', public."drive_base64url"(h."encryption_public_key"),
            'oldSigningPublicKey', public."drive_base64url"(h."signing_public_key"),
            'oldMlDsaPublicKey', public."drive_base64url"(h."ml_dsa_public_key"),
            'newEncryptionPublicKey', public."drive_base64url"(h."new_encryption_public_key"),
            'newSigningPublicKey', public."drive_base64url"(h."new_signing_public_key"),
            'newMlDsaPublicKey', public."drive_base64url"(h."new_ml_dsa_public_key"),
            'newKemPublicKey', public."drive_base64url"(h."new_kem_public_key"),
            'signature', public."drive_base64url"(h."succession_signature"),
            'consent', public."drive_base64url"(h."succession_consent")) ORDER BY h."key_version") AS "links"
        FROM public."account_identity_history" h
        WHERE h."user_id" = i."user_id" AND h."ml_dsa_public_key" IS NOT NULL AND h."new_ml_dsa_public_key" IS NOT NULL) l
    WHERE i."user_id" = OLD.id AND i."version" = 2 AND i."ml_dsa_public_key" IS NOT NULL
        AND i."kem_public_key" IS NOT NULL AND i."keys_signature" IS NOT NULL AND l."links" IS NOT NULL
    ON CONFLICT DO NOTHING;
    RETURN OLD;
END $$;--> statement-breakpoint
CREATE FUNCTION "drive_former_sealers_signed"() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        NEW.signed := NEW.signed OR jsonb_array_length(NEW.links) > 0;
    -- Left as it is, not refused: the previous release's job goes on. This one's says that it counts every record.
    ELSIF OLD.signed AND current_setting('drive.counts_every_signature', true) IS DISTINCT FROM 'yes' THEN
        NEW.signed := true;
    END IF;
    RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER "drive_writer_keys" BEFORE DELETE ON "users"
    FOR EACH ROW EXECUTE FUNCTION "drive_writer_keys"();--> statement-breakpoint
CREATE TRIGGER "drive_former_sealers_signed" BEFORE INSERT OR UPDATE OF "signed" ON "drive_former_sealers"
    FOR EACH ROW EXECUTE FUNCTION "drive_former_sealers_signed"();--> statement-breakpoint
-- Those kept so far for a share alone.
UPDATE "drive_former_sealers" SET "signed" = true WHERE NOT "signed" AND jsonb_array_length("links") > 0;
