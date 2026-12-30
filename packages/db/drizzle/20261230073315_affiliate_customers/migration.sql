-- Which orders used whose code, and who sold an order. A discount that has run out is on no later order, so every order
-- that had one is kept. An order's parts name its seller from now on; one from before has none, and is of whoever has
-- its part of depth 0.
-- Hand-edited: this header, the locks, and the orders of before at the end, from the earnings there are. Not one of the
-- affiliate the customer signed up through: that comes before a code, and may be all it was. Nor one of somebody who is
-- or was in a family: an earning of a family's order may name whoever paid for it by then, not who used the code, and
-- nothing says which those are. Such a customer is known from their next order with a code.
-- Locks: "users" against writes (a foreign key to it), "affiliates" and "affiliate_earnings" whole, together or not at
-- all, as in affiliate_tree, since an order's earning holds one of them and asks for another. Nothing is rewritten; all
-- small but users, which is not read.
-- Before that a lock no request waits for, SHARE UPDATE EXCLUSIVE: Postgres ends an autovacuum that is in its way,
-- which it doesn't for a lock taken with NOWAIT, and begins no other.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
LOCK TABLE "users", "affiliates", "affiliate_earnings" IN SHARE UPDATE EXCLUSIVE MODE;--> statement-breakpoint
DO $$
DECLARE
    "until" timestamptz := clock_timestamp() + interval '30 seconds';
BEGIN
    LOOP
        BEGIN
            LOCK TABLE "users" IN SHARE ROW EXCLUSIVE MODE;
            LOCK TABLE "affiliates", "affiliate_earnings" IN ACCESS EXCLUSIVE MODE NOWAIT;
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
CREATE TABLE "affiliate_customers" (
	"order_id" text PRIMARY KEY,
	"user_id" uuid NOT NULL,
	"affiliate_id" uuid NOT NULL,
	"order_paid_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "affiliate_earnings" ADD COLUMN "seller_id" uuid;--> statement-breakpoint
CREATE INDEX "affiliate_customers_user_idx" ON "affiliate_customers" ("user_id","order_paid_at");--> statement-breakpoint
CREATE INDEX "affiliate_customers_affiliate_idx" ON "affiliate_customers" ("affiliate_id");--> statement-breakpoint
ALTER TABLE "affiliate_customers" ADD CONSTRAINT "affiliate_customers_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "affiliate_customers" ADD CONSTRAINT "affiliate_customers_affiliate_id_affiliates_id_fkey" FOREIGN KEY ("affiliate_id") REFERENCES "affiliates"("id") ON DELETE CASCADE;--> statement-breakpoint
INSERT INTO "affiliate_customers" ("order_id", "user_id", "affiliate_id", "order_paid_at")
SELECT e."order_id", e."user_id", e."affiliate_id", e."order_paid_at"
FROM "affiliate_earnings" e
WHERE e."user_id" IS NOT NULL AND e."depth" = 0
  AND NOT EXISTS (
    SELECT 1 FROM "referrals" r WHERE r."referred_user_id" = e."user_id" AND r."affiliate_id" = e."affiliate_id"
  )
  AND NOT EXISTS (SELECT 1 FROM "group_memberships" m WHERE m."user_id" = e."user_id");
