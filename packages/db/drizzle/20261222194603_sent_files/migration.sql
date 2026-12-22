-- Files sent through links that let people add files: their table, which nothing writes to until
-- DRIVE_ADD_LINKS_ENABLED is on (src/schema/drive.ts). Hand-edited: this header, the lock timeout, the
-- trigger that counts what waits, and the change to the one that empties a link as it ends.
-- What was sent before a link ended is still the maker's to take in, and only the maker's record opens
-- it. So while anything waits an ended link keeps that and its generation, and nothing else.
-- Locks: the foreign keys hold off writes to "workspaces", "drive_objects" and "drive_add_links" until
-- the end, which is at once: the table is new and empty, and "drive_add_links" is about empty.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "drive_sent_files" (
	"id" uuid,
	"workspace_id" uuid NOT NULL,
	"link_id" uuid,
	"generation" integer NOT NULL,
	"visit_id" uuid NOT NULL,
	"object_id" uuid NOT NULL UNIQUE,
	"multipart_id" text,
	"key_envelope" bytea NOT NULL,
	"body" bytea NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"expires_at" timestamp with time zone,
	"completing_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"received_at" timestamp with time zone,
	CONSTRAINT "drive_sent_files_pkey" PRIMARY KEY("link_id","id"),
	CONSTRAINT "drive_sent_files_sealed" CHECK (octet_length("key_envelope") = 1704 and octet_length("body") between 340 and 4180 and (octet_length("body") - 340) % 256 = 0),
	CONSTRAINT "drive_sent_files_status" CHECK (("status" in ('open', 'completing') and num_nulls("multipart_id", "expires_at") = 0 and "received_at" is null and ("status" = 'completing') = ("completing_at" is not null)) or ("status" = 'waiting' and num_nonnulls("multipart_id", "expires_at", "completing_at") = 0 and "received_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "drive_add_links" ADD COLUMN "waiting" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "drive_sent_files_workspace_idx" ON "drive_sent_files" ("workspace_id");--> statement-breakpoint
CREATE INDEX "drive_sent_files_unfinished_idx" ON "drive_sent_files" ("expires_at") WHERE status in ('open', 'completing');--> statement-breakpoint
ALTER TABLE "drive_sent_files" ADD CONSTRAINT "drive_sent_files_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "drive_sent_files" ADD CONSTRAINT "drive_sent_files_link_id_drive_add_links_id_fkey" FOREIGN KEY ("link_id") REFERENCES "drive_add_links"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "drive_sent_files" ADD CONSTRAINT "drive_sent_files_object_id_drive_objects_id_fkey" FOREIGN KEY ("object_id") REFERENCES "drive_objects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "drive_add_links" ADD CONSTRAINT "drive_add_links_waiting" CHECK ("waiting" >= 0);--> statement-breakpoint
ALTER TABLE "drive_add_links" DROP CONSTRAINT "drive_add_links_ended_empty", ADD CONSTRAINT "drive_add_links_ended_empty" CHECK ("revoked_at" is null or (num_nonnulls("token_hash", "pass_hash", "salt", "box", "title", "expires_at", "space_limit", "last_used_at") = 0 and not "has_password" and "use_count" = 0 and (("waiting" = 0 and "maker_record" is null and "generation" = 1) or ("waiting" > 0 and "maker_record" is not null))));--> statement-breakpoint
CREATE OR REPLACE FUNCTION "drive_add_links_end"() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF NEW.waiting = 0 THEN
        NEW.generation := 1;
        NEW.maker_record := NULL;
    END IF;
    NEW.token_hash := NULL;
    NEW.pass_hash := NULL;
    NEW.salt := NULL;
    NEW.box := NULL;
    NEW.title := NULL;
    NEW.has_password := false;
    NEW.space_limit := NULL;
    NEW.expires_at := NULL;
    NEW.use_count := 0;
    NEW.last_used_at := NULL;
    NEW.created_at := NEW.revoked_at;
    RETURN NEW;
END $$;--> statement-breakpoint
CREATE FUNCTION "drive_sent_files_count"() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    link uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.link_id ELSE NEW.link_id END;
    more integer := 0;
BEGIN
    IF TG_OP <> 'INSERT' AND OLD.status = 'waiting' THEN more := more - 1; END IF;
    IF TG_OP <> 'DELETE' AND NEW.status = 'waiting' THEN more := more + 1; END IF;
    IF more <> 0 THEN
        UPDATE public."drive_add_links" SET "waiting" = "waiting" + more WHERE "id" = link;
    END IF;
    RETURN NULL;
END $$;--> statement-breakpoint
CREATE TRIGGER "drive_sent_files_count" AFTER INSERT OR DELETE OR UPDATE OF "status" ON "drive_sent_files"
    FOR EACH ROW EXECUTE FUNCTION "drive_sent_files_count"();
