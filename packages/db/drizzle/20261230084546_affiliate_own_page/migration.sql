-- Slugs and codes affiliates have given up, as keyed hashes: whoever is above somebody can't give one to anybody else.
-- Codes given up before are found in "affiliate_changes".
-- Hand-edited: this header and the lock, "affiliates" against writes for the foreign key to it. Nothing is rewritten.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
LOCK TABLE "affiliates" IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
CREATE TABLE "affiliate_former_handles" (
	"handle_hash" bytea PRIMARY KEY,
	"affiliate_id" uuid
);
--> statement-breakpoint
CREATE INDEX "affiliate_former_handles_affiliate_idx" ON "affiliate_former_handles" ("affiliate_id");--> statement-breakpoint
ALTER TABLE "affiliate_former_handles" ADD CONSTRAINT "affiliate_former_handles_affiliate_id_affiliates_id_fkey" FOREIGN KEY ("affiliate_id") REFERENCES "affiliates"("id") ON DELETE SET NULL;