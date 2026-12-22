-- The seals of a share, and of a report's key, to somebody on a version 3 identity
-- (docs/identity-v3-design.md 3). Only the length checks change: every row there is passes both the old
-- ones and these, which are the wider. A server from before this migration writes and reads all it knows
-- as it did.
-- Hand-edited: this header, the lock timeout and the order.
-- Locks: each statement takes ACCESS EXCLUSIVE on its table, reads all its rows for the check, and keeps
-- the lock until the transaction ends, against reading too. "drive_shares", which everyone's drive reads,
-- comes last, so it is locked for its own check only.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "drive_report_keys" DROP CONSTRAINT "drive_report_keys_envelope_valid", ADD CONSTRAINT "drive_report_keys_envelope_valid" CHECK (octet_length("key_envelope") in (112, 1224, 1704));--> statement-breakpoint
ALTER TABLE "drive_shares" DROP CONSTRAINT "drive_shares_envelopes_valid", ADD CONSTRAINT "drive_shares_envelopes_valid" CHECK ("key_epoch" >= 1 and octet_length("share_envelope") in (72, 1160, 1256, 4565, 6363, 5883, 5045) and ("prev_share_envelope" is null) = ("prev_key_epoch" is null) and ("prev_share_envelope" is null or octet_length("prev_share_envelope") in (72, 1160, 1256, 4565, 6363, 5883, 5045)));