-- What went back of an order, and how much of a commission was paid out: what is still due is worked out from the two
-- (affiliate-due.ts). A commission paid out before has no amount of its own, which means all of it.
-- Hand-edited: this header and the lock timeout.
-- Locks: "affiliate_earnings" alone, whole, for milliseconds: two empty columns and a check, nothing is rewritten.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "affiliate_order_refunds" (
	"order_id" text PRIMARY KEY,
	"refunded" jsonb DEFAULT '{}' NOT NULL,
	"refunds_read" bigint,
	"dispute" text,
	"disputes_read" bigint,
	"whole" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "affiliate_order_refunds_valid" CHECK (jsonb_typeof("refunded") = 'object' and "dispute" in ('open', 'lost'))
);
--> statement-breakpoint
ALTER TABLE "affiliate_earnings" ADD COLUMN "paid_amount" integer;--> statement-breakpoint
ALTER TABLE "affiliate_earnings" ADD COLUMN "settled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "affiliate_earnings" ADD CONSTRAINT "affiliate_earnings_paid" CHECK ("paid_amount" between 0 and "commission_amount" and ("paid_at" is not null or ("paid_amount" is null and "settled_at" is null)));