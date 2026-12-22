-- An invited person's row outlives whoever invited them: "referrals_kind" demanded an inviter, so
-- the foreign key's ON DELETE SET NULL broke it and an account that had invited anyone could not be
-- deleted. The deletion clears the invite code too, so it may be null once nobody is named.
-- Hand-edited: the comments and lock_timeout.
-- Locks: ACCESS EXCLUSIVE on "referrals", read at sign-up, on the Referrals page and for a paid
-- order. Adding the check reads the table once (90 ms for a million rows). NOT VALID would save
-- nothing: drizzle applies every pending migration in one transaction, so the lock is held through
-- a VALIDATE just the same. Every row the old check allowed passes the new one.
-- The previous release runs against this unchanged: its deletions of inviters succeed too, but
-- leave the invite code on the row.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "referrals" ALTER COLUMN "code" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "referrals" DROP CONSTRAINT "referrals_kind", ADD CONSTRAINT "referrals_kind" CHECK ((("kind" = 'user' and "affiliate_id" is null) or ("kind" = 'affiliate' and "referrer_user_id" is null)) and ("code" is not null or ("referrer_user_id" is null and "affiliate_id" is null)));