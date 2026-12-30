-- What the page for affiliates needs: whether a discount's code works at the provider as it was last told, a payout as
-- a record of its own that its earnings name, when an affiliate's account was deleted, and whose a withdrawn order was.
-- Every discount there is counts as working, which it does: nothing ended one before. The worker finds those whose
-- affiliate is paused, and ends their code at the provider within minutes of its start.
-- Hand-edited: this header and the locks: the four tables whole, together
-- or not at all, as in affiliate_tree, since an order's earning holds one of them and asks for another. All small.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
DO $$
DECLARE
    "until" timestamptz := clock_timestamp() + interval '30 seconds';
BEGIN
    LOOP
        BEGIN
            LOCK TABLE "affiliates", "affiliate_changes", "affiliate_earnings", "affiliate_withdrawn_orders" IN ACCESS EXCLUSIVE MODE NOWAIT;
            EXIT;
        EXCEPTION WHEN lock_not_available THEN
            IF clock_timestamp() > "until" THEN
                RAISE;
            END IF;
        END;
        PERFORM pg_sleep(0.05);
    END LOOP;
END $$;--> statement-breakpoint
ALTER TABLE "affiliate_earnings" ADD COLUMN "payout_id" bigint;--> statement-breakpoint
ALTER TABLE "affiliate_withdrawn_orders" ADD COLUMN "affiliate_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL;--> statement-breakpoint
ALTER TABLE "affiliates" ADD COLUMN "provider_discount_works" boolean DEFAULT true;--> statement-breakpoint
ALTER TABLE "affiliates" ADD COLUMN "provider_discount_refused" jsonb;--> statement-breakpoint
ALTER TABLE "affiliates" ADD COLUMN "account_deleted_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "affiliate_earnings_payout_idx" ON "affiliate_earnings" ("payout_id");--> statement-breakpoint
ALTER TABLE "affiliate_earnings" ADD CONSTRAINT "affiliate_earnings_payout_id_affiliate_changes_id_fkey" FOREIGN KEY ("payout_id") REFERENCES "affiliate_changes"("id");--> statement-breakpoint
ALTER TABLE "affiliate_changes" DROP CONSTRAINT "affiliate_changes_valid", ADD CONSTRAINT "affiliate_changes_valid" CHECK ("what" in ('added', 'rate', 'code', 'place', 'may-bring-in', 'active', 'ended', 'earning-ended', 'removed', 'paid') and "actor_role" in ('operator', 'above', 'self', 'system'));