-- Lets "account_keys"."encrypted_key" hold the server's own seal over a client's envelope
-- (docs/opaque-auth-design.md, "The password envelope at rest"): 97 bytes under version 2, beside the
-- 48 plain ones. Version 2 with 48 bytes is what the previous release leaves when it writes over a
-- sealed row: it doesn't set the version.
-- "seal_key_id": which setup the server that started a sign-in, a sign-up, a reset or a password change
-- had. Null on what the previous release started, and nothing is sealed at its finish.
-- Hand-edited: the comments and lock_timeout.
-- Locks: ACCESS EXCLUSIVE on the four tables, "account_keys" while the check reads it, one small row an
-- account. Nullable columns with no default rewrite nothing. lock_timeout bounds each wait: not had in
-- time, it fails with nothing changed and is run again.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "account_enrollments" ADD COLUMN "seal_key_id" bytea;--> statement-breakpoint
ALTER TABLE "account_recovery_attempts" ADD COLUMN "seal_key_id" bytea;--> statement-breakpoint
ALTER TABLE "opaque_login_attempts" ADD COLUMN "seal_key_id" bytea;--> statement-breakpoint
ALTER TABLE "account_keys" DROP CONSTRAINT "account_keys_envelope_supported", ADD CONSTRAINT "account_keys_envelope_supported" CHECK (octet_length("wrapping_salt") = 32 and octet_length("wrapping_nonce") = 24 and (("envelope_version" in (1, 2) and octet_length("encrypted_key") = 48) or ("envelope_version" = 2 and octet_length("encrypted_key") = 97)));