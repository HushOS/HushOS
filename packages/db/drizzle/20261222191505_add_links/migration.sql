-- Links that let people add files to a folder: their table, which nothing reads or writes until
-- DRIVE_ADD_LINKS_ENABLED is on (src/schema/drive.ts). Hand-edited: this header, the lock timeout and
-- the trigger.
-- The trigger is what clears a link as it ends, whatever ends it. The checks alone would refuse a path
-- that forgot to, and with it the act that ended the link: a member leaving, say.
-- Locks: the three foreign keys hold off writes to "workspaces", "drive_nodes" and "users" until the
-- end, which is at once: the table is new and empty, so nothing is read.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "drive_add_links" (
	"id" uuid PRIMARY KEY,
	"workspace_id" uuid NOT NULL,
	"node_id" uuid NOT NULL,
	"maker_user_id" uuid NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"token_hash" bytea UNIQUE,
	"pass_hash" bytea,
	"salt" bytea,
	"box" bytea,
	"title" bytea,
	"maker_record" bytea,
	"has_password" boolean DEFAULT false NOT NULL,
	"space_limit" bigint,
	"expires_at" timestamp with time zone,
	"use_count" integer DEFAULT 0 NOT NULL,
	"last_used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "drive_add_links_live" CHECK ("revoked_at" is not null or (num_nulls("token_hash", "pass_hash", "salt", "box", "title", "maker_record", "expires_at") = 0 and octet_length("token_hash") = 32 and octet_length("pass_hash") = 32 and octet_length("salt") = 16 and octet_length("box") = 1672 and octet_length("title") = 442 and octet_length("maker_record") = 168 and "generation" >= 1 and "use_count" >= 0 and ("space_limit" is null or "space_limit" > 0))),
	CONSTRAINT "drive_add_links_ended_empty" CHECK ("revoked_at" is null or (num_nonnulls("token_hash", "pass_hash", "salt", "box", "title", "maker_record", "expires_at", "space_limit", "last_used_at") = 0 and not "has_password" and "use_count" = 0 and "generation" = 1))
);
--> statement-breakpoint
CREATE INDEX "drive_add_links_node_idx" ON "drive_add_links" ("node_id");--> statement-breakpoint
CREATE INDEX "drive_add_links_workspace_idx" ON "drive_add_links" ("workspace_id");--> statement-breakpoint
CREATE INDEX "drive_add_links_expiry_idx" ON "drive_add_links" ("expires_at") WHERE revoked_at is null;--> statement-breakpoint
ALTER TABLE "drive_add_links" ADD CONSTRAINT "drive_add_links_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "drive_add_links" ADD CONSTRAINT "drive_add_links_node_id_drive_nodes_id_fkey" FOREIGN KEY ("node_id") REFERENCES "drive_nodes"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "drive_add_links" ADD CONSTRAINT "drive_add_links_maker_user_id_users_id_fkey" FOREIGN KEY ("maker_user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
CREATE FUNCTION "drive_add_links_end"() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    NEW.generation := 1;
    NEW.token_hash := NULL;
    NEW.pass_hash := NULL;
    NEW.salt := NULL;
    NEW.box := NULL;
    NEW.title := NULL;
    NEW.maker_record := NULL;
    NEW.has_password := false;
    NEW.space_limit := NULL;
    NEW.expires_at := NULL;
    NEW.use_count := 0;
    NEW.last_used_at := NULL;
    NEW.created_at := NEW.revoked_at;
    RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER "drive_add_links_end" BEFORE INSERT OR UPDATE ON "drive_add_links"
    FOR EACH ROW WHEN (NEW.revoked_at IS NOT NULL) EXECUTE FUNCTION "drive_add_links_end"();
