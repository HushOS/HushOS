-- What a link's maker noted about it for themselves, sealed under their settings key (linkView in
-- packages/drive/src/server.ts; docs/editable-links-design.md 4). It goes when the link ends, with the
-- rest of the row: drive_links_end is written again with that one line more, and its check with it.
-- Hand-edited: this header, the lock timeout, the function, the order and NOT VALID.
-- Links from before are null: they have no note. A server from before the column neither reads nor
-- serves it, a key change or a new password there leaves it as it is, and a link it ends loses it.
-- Locks: ACCESS EXCLUSIVE on "drive_links" for an instant. No row is read or rewritten.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "drive_links" ADD COLUMN "note_envelope" bytea;--> statement-breakpoint
CREATE OR REPLACE FUNCTION "drive_links_end"() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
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
    RETURN NEW;
END $$;--> statement-breakpoint
ALTER TABLE "drive_links" ADD CONSTRAINT "drive_links_note_valid" CHECK ("note_envelope" is null or octet_length("note_envelope") = 442) NOT VALID;--> statement-breakpoint
ALTER TABLE "drive_links" DROP CONSTRAINT "drive_links_ended_empty", ADD CONSTRAINT "drive_links_ended_empty" CHECK ("revoked_at" is null or ("token_hash" is null and "link_envelope" = ''::bytea and "link_salt" = ''::bytea and "secret_envelope" is null and not "has_password" and "expires_at" is null and "use_count" = 0 and "last_used_at" is null and "note_envelope" is null and "record" is null)) NOT VALID;
