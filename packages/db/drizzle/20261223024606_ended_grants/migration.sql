-- A share or link that ends keeps its ids, who, and when it was made and ended, and nothing else (src/schema/drive.ts).
-- Until now an ended row kept its sealed keys, salt, password mark and use count until its item or an
-- account was deleted. Hand-edited: this header, the lock timeout, the order, the triggers and the
-- clearing of the rows that have ended.
-- A trigger, so that every path that ends one is held to it, in its own transaction: a container of the
-- previous release beside the new ones sets "revoked_at" alone, which the checks would refuse.
-- Release 1.16.0 reads an ended row in two places. Ending it again reads who made it, which stays. The
-- feed of a share's recipient looks for an envelope first, so it answers 404 there and not 410, which
-- the web takes the same way; the phones and the Mac don't follow that feed.
-- When one was made stays from here on: a report of a file that came through a link is told whether a
-- folder it is in was shared since (src/reports.ts). It goes from the rows that ended before this, as no
-- file had come through a link yet. No item is touched, so no feed and nobody hears of it.
-- What can't be null takes the value that says nothing. "token_hash" is unique, so it becomes null.
-- Locks: ACCESS EXCLUSIVE on "drive_shares", then "drive_links", until the end, while each is read once
-- for its checks and its ended rows are written: 2.5 s and 0.3 s for 20,000
-- ended ones and 5,000 live ones of each, on a busy laptop.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "drive_shares" DROP CONSTRAINT "drive_shares_envelopes_valid";--> statement-breakpoint
CREATE FUNCTION "drive_shares_end"() RETURNS trigger LANGUAGE plpgsql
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
    NEW.updated_at := NEW.revoked_at;
    -- What moved into and out of it: its recipient is told only that it is over.
    DELETE FROM public."drive_share_events" WHERE share_id = NEW.id;
    RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER "drive_shares_end" BEFORE INSERT OR UPDATE ON "drive_shares"
    FOR EACH ROW WHEN (NEW.revoked_at IS NOT NULL) EXECUTE FUNCTION "drive_shares_end"();--> statement-breakpoint
UPDATE "drive_shares" SET "created_at" = "revoked_at" WHERE "revoked_at" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "drive_shares" ADD CONSTRAINT "drive_shares_envelopes_valid" CHECK ("revoked_at" is not null or ("key_epoch" >= 1 and octet_length("share_envelope") in (72, 1160, 1256, 4565, 6363, 5883, 5045) and ("prev_share_envelope" is null) = ("prev_key_epoch" is null) and ("prev_share_envelope" is null or octet_length("prev_share_envelope") in (72, 1160, 1256, 4565, 6363, 5883, 5045))));--> statement-breakpoint
ALTER TABLE "drive_shares" ADD CONSTRAINT "drive_shares_ended_empty" CHECK ("revoked_at" is null or ("share_envelope" = ''::bytea and "prev_share_envelope" is null and "prev_key_epoch" is null and "record" is null));--> statement-breakpoint
ALTER TABLE "drive_links" DROP CONSTRAINT "drive_links_valid";--> statement-breakpoint
ALTER TABLE "drive_links" ALTER COLUMN "token_hash" DROP NOT NULL;--> statement-breakpoint
CREATE FUNCTION "drive_links_end"() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    NEW.role := 'viewer';
    NEW.token_hash := NULL;
    NEW.key_epoch := 1;
    NEW.link_envelope := ''::bytea;
    NEW.link_salt := ''::bytea;
    NEW.secret_envelope := NULL;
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
CREATE TRIGGER "drive_links_end" BEFORE INSERT OR UPDATE ON "drive_links"
    FOR EACH ROW WHEN (NEW.revoked_at IS NOT NULL) EXECUTE FUNCTION "drive_links_end"();--> statement-breakpoint
UPDATE "drive_links" SET "created_at" = "revoked_at" WHERE "revoked_at" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "drive_links" ADD CONSTRAINT "drive_links_valid" CHECK ("revoked_at" is not null or ("key_epoch" >= 1 and "token_hash" is not null and octet_length("token_hash") = 32 and octet_length("link_envelope") = 72 and octet_length("link_salt") = 16 and ("secret_envelope" is null or octet_length("secret_envelope") in (104, 136)) and "use_count" >= 0));--> statement-breakpoint
ALTER TABLE "drive_links" ADD CONSTRAINT "drive_links_ended_empty" CHECK ("revoked_at" is null or ("token_hash" is null and "link_envelope" = ''::bytea and "link_salt" = ''::bytea and "secret_envelope" is null and not "has_password" and "expires_at" is null and "use_count" = 0 and "last_used_at" is null and "record" is null));
