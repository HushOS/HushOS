-- Affiliates who have others below them: a place in a tree of three levels, several earnings an order, a
-- record of who changed what, the discounts somebody had before the one they have, when an order was paid, and why one
-- earns nothing. Everyone there now is at the top of a tree of their own, enrolled by an operator, so nothing changes
-- for them.
-- Hand-edited: this header, the locks, and the update at the end: an earning from before counts as paid when it was
-- recorded, not when this ran.
-- Locks: "users" against writes (a foreign key to it), and the four tables changed here whole, all before anything is
-- done, together or not at all: an order's earning and an account's deletion hold one of them and ask for another, so
-- waiting for one while holding another could end in a deadlock, and a failed deploy. All small but users, which is
-- not read.
-- A server from before this can't record a commission once it has run (one earning an order was its rule). Polar
-- delivers such an order again, to the new one.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
DO $$
DECLARE
    "until" timestamptz := clock_timestamp() + interval '30 seconds';
BEGIN
    LOOP
        BEGIN
            LOCK TABLE "users" IN SHARE ROW EXCLUSIVE MODE;
            LOCK TABLE "affiliates", "affiliate_earnings", "affiliate_withdrawn_orders", "personal_plan_refunds" IN ACCESS EXCLUSIVE MODE NOWAIT;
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
CREATE TABLE "affiliate_changes" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "affiliate_changes_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"affiliate_id" uuid NOT NULL,
	"affiliate_name" text NOT NULL,
	"what" text NOT NULL,
	"before" jsonb,
	"after" jsonb,
	"actor_role" text NOT NULL,
	"actor_user_id" uuid,
	"at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "affiliate_changes_valid" CHECK ("what" in ('added', 'rate', 'code', 'place', 'may-bring-in', 'active', 'ended', 'earning-ended', 'removed') and "actor_role" in ('operator', 'above', 'self', 'system'))
);
--> statement-breakpoint
CREATE TABLE "affiliate_past_discounts" (
	"provider_discount_id" text PRIMARY KEY,
	"affiliate_id" uuid NOT NULL,
	"replaced_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "affiliate_earnings" DROP CONSTRAINT "affiliate_earnings_order_id_key";--> statement-breakpoint
ALTER TABLE "affiliate_earnings" ADD COLUMN "depth" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "affiliate_earnings" ADD COLUMN "rate_bps" integer;--> statement-breakpoint
ALTER TABLE "affiliate_earnings" ADD COLUMN "order_paid_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "affiliate_withdrawn_orders" ADD COLUMN "reason" text DEFAULT 'refunded' NOT NULL;--> statement-breakpoint
ALTER TABLE "affiliates" ADD COLUMN "parent_id" uuid;--> statement-breakpoint
ALTER TABLE "affiliates" ADD COLUMN "top_id" uuid;--> statement-breakpoint
ALTER TABLE "affiliates" ADD COLUMN "level" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "affiliates" ADD COLUMN "parent_level" integer GENERATED ALWAYS AS (level - 1) STORED;--> statement-breakpoint
ALTER TABLE "affiliates" ADD COLUMN "tree_id" uuid GENERATED ALWAYS AS (coalesce(top_id, id)) STORED;--> statement-breakpoint
ALTER TABLE "affiliates" ADD COLUMN "origin" text DEFAULT 'enrolled' NOT NULL;--> statement-breakpoint
ALTER TABLE "affiliates" ADD COLUMN "may_bring_in" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "affiliates" ADD COLUMN "ended_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "affiliates" ADD COLUMN "earning_ended_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "personal_plan_refunds" ADD COLUMN "order_paid_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "affiliate_earnings" ADD CONSTRAINT "affiliate_earnings_order_key" UNIQUE("order_id","depth");--> statement-breakpoint
ALTER TABLE "affiliates" ADD CONSTRAINT "affiliates_place_key" UNIQUE("id","level","tree_id");--> statement-breakpoint
CREATE INDEX "affiliate_changes_affiliate_idx" ON "affiliate_changes" ("affiliate_id","what","at");--> statement-breakpoint
CREATE INDEX "affiliate_changes_actor_idx" ON "affiliate_changes" ("actor_user_id");--> statement-breakpoint
CREATE INDEX "affiliate_past_discounts_affiliate_idx" ON "affiliate_past_discounts" ("affiliate_id");--> statement-breakpoint
CREATE INDEX "affiliates_parent_idx" ON "affiliates" ("parent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "affiliates_person_idx" ON "affiliates" ("tree_id","user_id") WHERE "user_id" is not null and "ended_at" is null;--> statement-breakpoint
ALTER TABLE "affiliate_changes" ADD CONSTRAINT "affiliate_changes_actor_user_id_users_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "affiliate_past_discounts" ADD CONSTRAINT "affiliate_past_discounts_affiliate_id_affiliates_id_fkey" FOREIGN KEY ("affiliate_id") REFERENCES "affiliates"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "affiliates" ADD CONSTRAINT "affiliates_parent_fk" FOREIGN KEY ("parent_id","parent_level","tree_id") REFERENCES "affiliates"("id","level","tree_id");--> statement-breakpoint
ALTER TABLE "affiliate_earnings" ADD CONSTRAINT "affiliate_earnings_part" CHECK ("depth" between 0 and 2 and "commission_amount" >= 0);--> statement-breakpoint
ALTER TABLE "affiliate_withdrawn_orders" ADD CONSTRAINT "affiliate_withdrawn_orders_reason" CHECK ("reason" in ('refunded', 'own', 'by-hand'));--> statement-breakpoint
ALTER TABLE "affiliates" ADD CONSTRAINT "affiliates_origin" CHECK ("origin" in ('enrolled', 'invited'));--> statement-breakpoint
ALTER TABLE "affiliates" ADD CONSTRAINT "affiliates_place_valid" CHECK ("level" between 1 and 3 and ("level" = 1) = ("parent_id" is null) and ("level" = 1) = ("top_id" is null) and ("level" < 3 or not "may_bring_in") and ("earning_ended_at" is null or "ended_at" is not null));--> statement-breakpoint
UPDATE "affiliate_earnings" SET "order_paid_at" = "created_at";
