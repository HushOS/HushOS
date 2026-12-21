-- Lets "account_keys"."encrypted_key" hold the server's own seal over a client's envelope
-- (docs/opaque-auth-design.md, "The password envelope at rest"): 97 bytes under version 2, beside the
-- 48 plain ones. Version 2 with 48 bytes is what the previous release leaves when it writes over a
-- sealed row: it doesn't set the version.
-- Hand-edited: the comments and lock_timeout.
-- Locks: ACCESS EXCLUSIVE on "account_keys" while the check reads it, one small row an account.
-- lock_timeout bounds the wait: not had in time, it fails with nothing changed and is run again.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "account_keys" DROP CONSTRAINT "account_keys_envelope_supported", ADD CONSTRAINT "account_keys_envelope_supported" CHECK (octet_length("wrapping_salt") = 32 and octet_length("wrapping_nonce") = 24 and (("envelope_version" in (1, 2) and octet_length("encrypted_key") = 48) or ("envelope_version" = 2 and octet_length("encrypted_key") = 97)));
