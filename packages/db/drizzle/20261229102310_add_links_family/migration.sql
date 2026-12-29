-- A family's link that lets people add files goes on without whoever made it, and any member takes in what
-- it brought (docs/editable-links-design.md 19; src/add-links.ts, src/take-in.ts). An account that is
-- deleted leaves the row without a name, and without the record that only that account could open; its
-- links went with it until now. In My files they still do, with the drive.
-- The first UPDATE: a family's links of before have no entry in the folder's document, so once their maker is
-- gone nobody could open what they bring. They end, as Turn off does. What waits behind them stays, with the
-- record that opens it, for their maker to take in. The second: a title is by whoever made the link so far.
-- Hand-edited: this header, the locks and their timeout, the order, both UPDATEs, NOT VALID, the validation, and
-- the functions and the trigger, which Drizzle can't describe.
-- A server from before this, running beside the new ones with DRIVE_ADD_LINKS_ENABLED set, is not provided for:
-- the setting is off everywhere we know of.
-- Locks: ACCESS EXCLUSIVE on "users" (dropping a key to it takes that), "drive_add_links" and "drive_sent_files",
-- together or not at all and before anything is done, as in 20261228230500_former_writers: a request that is
-- between two of them is never ended for this. Held until the end, while the two UPDATEs write live links and the
-- two tables are read once for the checks: a row for each such link, and for each file on its way in.
-- Before that a lock no request waits for, SHARE UPDATE EXCLUSIVE: Postgres ends an autovacuum that is in its way,
-- which it doesn't for a lock taken with NOWAIT, and begins no other.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
LOCK TABLE "users", "drive_add_links", "drive_sent_files" IN SHARE UPDATE EXCLUSIVE MODE;--> statement-breakpoint
DO $$
DECLARE
    "until" timestamptz := clock_timestamp() + interval '30 seconds';
BEGIN
    LOOP
        BEGIN
            LOCK TABLE "users" IN ACCESS EXCLUSIVE MODE;
            LOCK TABLE "drive_add_links", "drive_sent_files" IN ACCESS EXCLUSIVE MODE NOWAIT;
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
ALTER TABLE "drive_add_links" ADD COLUMN "title_by" uuid;--> statement-breakpoint
ALTER TABLE "drive_add_links" ADD COLUMN "record_generation" integer;--> statement-breakpoint
ALTER TABLE "drive_add_links" ADD COLUMN "choice" text;--> statement-breakpoint
ALTER TABLE "drive_add_links" ADD COLUMN "choice_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "drive_add_links" ADD COLUMN "departed_user_id" uuid;--> statement-breakpoint
ALTER TABLE "drive_sent_files" ADD COLUMN "shut_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "drive_sent_files" ADD COLUMN "node_id" uuid;--> statement-breakpoint
ALTER TABLE "drive_sent_files" ADD COLUMN "version_id" uuid;--> statement-breakpoint
ALTER TABLE "drive_sent_files" ADD COLUMN "taken_seq" bigint;--> statement-breakpoint
ALTER TABLE "drive_sent_files" ADD COLUMN "taken_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "drive_add_links" ALTER COLUMN "maker_user_id" DROP NOT NULL;--> statement-breakpoint
CREATE OR REPLACE FUNCTION "drive_add_links_end"() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF NEW.waiting = 0 THEN
        NEW.generation := 1;
        NEW.maker_record := NULL;
        NEW.record_generation := NULL;
        NEW.notices_due := '{}';
    END IF;
    NEW.token_hash := NULL;
    NEW.pass_hash := NULL;
    NEW.salt := NULL;
    NEW.box := NULL;
    NEW.title := NULL;
    NEW.title_by := NULL;
    NEW.has_password := false;
    NEW.space_limit := NULL;
    NEW.expires_at := NULL;
    NEW.use_count := 0;
    NEW.last_used_at := NULL;
    NEW.notices_told := '{}';
    NEW.files_told_at := NULL;
    NEW.choice := NULL;
    NEW.choice_since := NULL;
    NEW.departed_user_id := NULL;
    NEW.created_at := NEW.revoked_at;
    RETURN NEW;
END $$;--> statement-breakpoint
-- Its maker's account is gone, whichever statement did it: what only they could open goes with their name.
CREATE FUNCTION "drive_add_links_maker"() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    NEW.maker_record := NULL;
    NEW.record_generation := NULL;
    RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER "drive_add_links_maker" BEFORE UPDATE OF "maker_user_id" ON "drive_add_links"
    FOR EACH ROW WHEN (NEW.maker_user_id IS NULL) EXECUTE FUNCTION "drive_add_links_maker"();--> statement-breakpoint
UPDATE "drive_add_links" l SET "revoked_at" = now() FROM "workspaces" w
    WHERE w."id" = l."workspace_id" AND w."owner_kind" = 'group' AND l."revoked_at" IS NULL;--> statement-breakpoint
UPDATE "drive_add_links" SET "title_by" = "maker_user_id" WHERE "revoked_at" IS NULL;--> statement-breakpoint
ALTER TABLE "drive_add_links" ADD CONSTRAINT "drive_add_links_title_by_users_id_fkey" FOREIGN KEY ("title_by") REFERENCES "users"("id") ON DELETE SET NULL NOT VALID;--> statement-breakpoint
ALTER TABLE "drive_add_links" DROP CONSTRAINT "drive_add_links_maker_user_id_users_id_fkey", ADD CONSTRAINT "drive_add_links_maker_user_id_users_id_fkey" FOREIGN KEY ("maker_user_id") REFERENCES "users"("id") ON DELETE SET NULL NOT VALID;--> statement-breakpoint
ALTER TABLE "drive_add_links" ADD CONSTRAINT "drive_add_links_record_generation" CHECK ("record_generation" is null or ("maker_record" is not null and "record_generation" between 1 and "generation")) NOT VALID;--> statement-breakpoint
ALTER TABLE "drive_add_links" ADD CONSTRAINT "drive_add_links_choice" CHECK (("choice" is null) = ("choice_since" is null) and ("choice" is null or ("revoked_at" is null and "choice" in ('left', 'removed', 'lost')))) NOT VALID;--> statement-breakpoint
ALTER TABLE "drive_sent_files" ADD CONSTRAINT "drive_sent_files_taken" CHECK (case when "status" = 'taken' then num_nulls("node_id", "version_id", "taken_seq", "taken_at") = 0 else num_nonnulls("node_id", "version_id", "taken_seq", "taken_at") = 0 end) NOT VALID;--> statement-breakpoint
ALTER TABLE "drive_add_links" DROP CONSTRAINT "drive_add_links_live", ADD CONSTRAINT "drive_add_links_live" CHECK ("revoked_at" is not null or (num_nulls("token_hash", "pass_hash", "salt", "box", "title", "expires_at") = 0 and ("maker_record" is null) = ("maker_user_id" is null) and octet_length("token_hash") = 32 and octet_length("pass_hash") = 32 and octet_length("salt") = 16 and octet_length("box") = 1704 and octet_length("title") = 442 and octet_length("maker_record") = 200 and "generation" >= 1 and "use_count" >= 0 and ("space_limit" is null or "space_limit" > 0))) NOT VALID;--> statement-breakpoint
ALTER TABLE "drive_add_links" DROP CONSTRAINT "drive_add_links_ended_empty", ADD CONSTRAINT "drive_add_links_ended_empty" CHECK ("revoked_at" is null or (num_nonnulls("token_hash", "pass_hash", "salt", "box", "title", "expires_at", "space_limit", "last_used_at", "files_told_at", "title_by", "departed_user_id") = 0 and cardinality("notices_told") = 0 and not "has_password" and "use_count" = 0 and (("waiting" = 0 and "maker_record" is null and "generation" = 1 and cardinality("notices_due") = 0) or ("waiting" > 0 and ("maker_record" is null) = ("maker_user_id" is null) and octet_length("maker_record") in (168, 200))))) NOT VALID;--> statement-breakpoint
ALTER TABLE "drive_sent_files" DROP CONSTRAINT "drive_sent_files_status", ADD CONSTRAINT "drive_sent_files_status" CHECK (("status" in ('open', 'completing') and num_nulls("multipart_id", "expires_at") = 0 and "received_at" is null and ("status" = 'completing') = ("completing_at" is not null)) or ("status" in ('waiting', 'taken') and num_nonnulls("multipart_id", "expires_at", "completing_at", "shut_at") = 0 and "received_at" is not null)) NOT VALID;--> statement-breakpoint
ALTER TABLE "drive_add_links" VALIDATE CONSTRAINT "drive_add_links_record_generation", VALIDATE CONSTRAINT "drive_add_links_choice", VALIDATE CONSTRAINT "drive_add_links_live", VALIDATE CONSTRAINT "drive_add_links_ended_empty", VALIDATE CONSTRAINT "drive_add_links_maker_user_id_users_id_fkey", VALIDATE CONSTRAINT "drive_add_links_title_by_users_id_fkey";--> statement-breakpoint
ALTER TABLE "drive_sent_files" VALIDATE CONSTRAINT "drive_sent_files_taken", VALIDATE CONSTRAINT "drive_sent_files_status";
