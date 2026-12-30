-- Slugs and codes affiliates have given up, as hashes: whoever is above somebody can't give one to anybody else.
-- Codes given up before are found in "affiliate_changes".
-- And the open invitations affiliates have sent: a row goes when it is answered, taken back or 14 days old.
-- Hand-edited: this header and the lock, "users" and "affiliates" against writes for the foreign keys to them. Nothing is rewritten.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
LOCK TABLE "users", "affiliates" IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
CREATE TABLE "affiliate_former_handles" (
	"handle_hash" bytea PRIMARY KEY,
	"affiliate_id" uuid
);
--> statement-breakpoint
CREATE TABLE "affiliate_invitations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"affiliate_id" uuid NOT NULL,
	"invited_by" uuid NOT NULL,
	"normalized_email" text NOT NULL,
	"code" text NOT NULL UNIQUE,
	"commission_bps" integer NOT NULL,
	"may_bring_in" boolean NOT NULL,
	"token_hash" bytea NOT NULL UNIQUE,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "affiliate_invitations_address_key" UNIQUE("affiliate_id","normalized_email"),
	CONSTRAINT "affiliate_invitations_rate" CHECK ("commission_bps" between 100 and 10000)
);
--> statement-breakpoint
CREATE INDEX "affiliate_former_handles_affiliate_idx" ON "affiliate_former_handles" ("affiliate_id");--> statement-breakpoint
CREATE INDEX "affiliate_invitations_invited_by_idx" ON "affiliate_invitations" ("invited_by");--> statement-breakpoint
CREATE INDEX "affiliate_invitations_expires_idx" ON "affiliate_invitations" ("expires_at");--> statement-breakpoint
ALTER TABLE "affiliate_former_handles" ADD CONSTRAINT "affiliate_former_handles_affiliate_id_affiliates_id_fkey" FOREIGN KEY ("affiliate_id") REFERENCES "affiliates"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "affiliate_invitations" ADD CONSTRAINT "affiliate_invitations_affiliate_id_affiliates_id_fkey" FOREIGN KEY ("affiliate_id") REFERENCES "affiliates"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "affiliate_invitations" ADD CONSTRAINT "affiliate_invitations_invited_by_users_id_fkey" FOREIGN KEY ("invited_by") REFERENCES "users"("id") ON DELETE CASCADE;