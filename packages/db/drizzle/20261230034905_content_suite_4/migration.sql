-- Files in content suite 4 (docs/identity-v3-design.md 5): the server can keep one and hand it out. Nothing writes one yet.
-- "content_root" is the root over a file's sealed chunks that its writer signs, on the object and wherever a record's
-- statement is rebuilt from a row alone. "drive_object_hashes" has the list the root is over. It has no foreign key: it
-- stays as long as the stored bytes do, and those outlive the object's row while a report holds them (schema/drive.ts).
-- The checks take what they took, and suite 4 with its longer envelope beside it.
-- Hand-edited: this header, the locks, and the changes of each table in one statement, so that it is read once.
-- Locks: ACCESS EXCLUSIVE on the four tables, while each is read once for its new checks. No row is rewritten. NOT VALID
-- would shorten nothing: all pending migrations share one transaction, and it keeps the locks until its end.
-- They are had together or not at all, as in 20261229120624_versions_space, with the lock before them that ends an
-- autovacuum: requests take these tables in no one order.
-- A server from before this can run beside it. It writes no suite 4 and leaves the columns empty.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
LOCK TABLE "drive_objects", "file_versions", "drive_origin_drops", "drive_report_items" IN SHARE UPDATE EXCLUSIVE MODE;--> statement-breakpoint
DO $$
DECLARE
    "until" timestamptz := clock_timestamp() + interval '30 seconds';
BEGIN
    LOOP
        BEGIN
            LOCK TABLE "drive_objects" IN ACCESS EXCLUSIVE MODE;
            LOCK TABLE "file_versions", "drive_origin_drops", "drive_report_items" IN ACCESS EXCLUSIVE MODE NOWAIT;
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
CREATE TABLE "drive_object_hashes" (
	"object_id" uuid PRIMARY KEY,
	"hashes" bytea NOT NULL,
	CONSTRAINT "drive_object_hashes_valid" CHECK (octet_length("hashes") > 0 and octet_length("hashes") % 32 = 0)
);--> statement-breakpoint
ALTER TABLE "drive_objects" ADD COLUMN "content_root" bytea,
    ADD CONSTRAINT "drive_objects_root_valid" CHECK (("content_root" is null and ("content_suite" <> 4 or "status" = 'pending')) or ("content_root" is not null and "content_suite" = 4 and octet_length("content_root") = 32)),
    DROP CONSTRAINT "drive_objects_framing_valid", ADD CONSTRAINT "drive_objects_framing_valid" CHECK ("chunk_size" > 0 and "chunk_count" >= 1 and octet_length("content_nonce") = 16 and (("content_suite" = 1 and "plaintext_size" >= 0 and "ciphertext_size" = "plaintext_size" + 16 * "chunk_count") or ("content_suite" in (2, 3, 4) and "plaintext_size" is null and "ciphertext_size" >= 16 * "chunk_count")));--> statement-breakpoint
ALTER TABLE "file_versions" DROP CONSTRAINT "file_versions_envelope_valid", ADD CONSTRAINT "file_versions_envelope_valid" CHECK (("status" = 'purged' and "content_key_envelope" is null and "purged_at" is not null) or ("status" <> 'purged' and octet_length("content_key_envelope") in (72, 84, 120) and "object_id" is not null)),
    DROP CONSTRAINT "file_versions_origin_valid", ADD CONSTRAINT "file_versions_origin_valid" CHECK (("origin_envelope" is null and "origin_key_envelope" is null and "origin_signer" is null and "origin_signature" is null and "rekey_signature" is null) or ("origin_envelope" is not null and "origin_key_envelope" is not null and "origin_signature" is not null and "rekey_signature" is not null and "content_key_envelope" is not null and octet_length("origin_envelope") in (72, 84, 120) and octet_length("origin_envelope") = octet_length("content_key_envelope") and octet_length("origin_key_envelope") = 72 and (octet_length("origin_signature") = 64 or octet_length("origin_signature") = 76 and get_byte("origin_signature", 0) = 2 and get_byte("origin_signature", 1) in (1, 2, 3) and get_byte("origin_signature", 2) = 1 or (octet_length("origin_signature") = 92 and get_byte("origin_signature", 0) = 2 and get_byte("origin_signature", 1) in (1) and get_byte("origin_signature", 2) = 2)) and ("origin_signer" is null) = (octet_length("origin_signature") = 92 and get_byte("origin_signature", 0) = 2 and get_byte("origin_signature", 1) in (1) and get_byte("origin_signature", 2) = 2) and (octet_length("rekey_signature") = 64 or octet_length("rekey_signature") = 76 and get_byte("rekey_signature", 0) = 2 and get_byte("rekey_signature", 1) in (4) and get_byte("rekey_signature", 2) = 1)));--> statement-breakpoint
ALTER TABLE "drive_origin_drops" ADD COLUMN "content_root" bytea,
    DROP CONSTRAINT "drive_origin_drops_previous_valid", ADD CONSTRAINT "drive_origin_drops_previous_valid" CHECK (("previous_envelope" is null and "previous_key_epoch" is null and "node_kind" is null and "object_id" is null and "content_suite" is null and "content_root" is null) or ("previous_envelope" is not null and "previous_key_epoch" is not null and "previous_key_epoch" >= 1 and "previous_key_epoch" < "target_epoch" and (("metadata_version" is not null and "node_kind" is not null and "node_kind" in ('folder', 'file') and "object_id" is null and "content_suite" is null and "content_root" is null and octet_length("previous_envelope") between 42 and 4136) or ("version_id" is not null and "node_kind" is null and "object_id" is not null and "content_suite" is not null and (("content_root" is null and (("content_suite" = 1 and octet_length("previous_envelope") = 72) or ("content_suite" in (2, 3) and octet_length("previous_envelope") = 84))) or ("content_root" is not null and octet_length("content_root") = 32 and "content_suite" = 4 and octet_length("previous_envelope") = 120)) and octet_length("previous_envelope") = octet_length("origin_envelope")))));--> statement-breakpoint
ALTER TABLE "drive_report_items" ADD COLUMN "content_root" bytea,
    DROP CONSTRAINT "drive_report_items_sealed_valid", ADD CONSTRAINT "drive_report_items_sealed_valid" CHECK (("key_envelope" is not null and octet_length("key_envelope") = 72 and "metadata_envelope" is not null and octet_length("metadata_envelope") between 42 and 4136 and ("version_id" is null or ("content_key_envelope" is not null and octet_length("content_key_envelope") in (72, 84, 120) and "content_nonce" is not null and octet_length("content_nonce") = 16 and "chunk_size" > 0 and "chunk_count" >= 1 and ("plaintext_size" is null or "plaintext_size" >= 0) and "ciphertext_size" >= 0)) and ("content_root" is null) = ("content_suite" is distinct from 4) and ("content_root" is null or octet_length("content_root") = 32)) or ("key_envelope" is null and "metadata_envelope" is null and "content_key_envelope" is null and "content_nonce" is null and "content_root" is null and "metadata_signer" is null and "metadata_signature" is null and "version_signer" is null and "version_signature" is null)),
    DROP CONSTRAINT "drive_report_items_version_origin_valid", ADD CONSTRAINT "drive_report_items_version_origin_valid" CHECK (("version_origin_envelope" is null and "version_origin_key_envelope" is null and "version_origin_signature" is null and "version_rekey_signature" is null) or ("content_key_envelope" is not null and "version_origin_envelope" is not null and "version_origin_key_envelope" is not null and "version_origin_signature" is not null and "version_rekey_signature" is not null and octet_length("version_origin_envelope") in (72, 84, 120) and octet_length("version_origin_key_envelope") = 72 and (octet_length("version_origin_signature") = 64 or octet_length("version_origin_signature") = 76 and get_byte("version_origin_signature", 0) = 2 and get_byte("version_origin_signature", 1) in (1, 2, 3) and get_byte("version_origin_signature", 2) = 1 or (octet_length("version_origin_signature") = 92 and get_byte("version_origin_signature", 0) = 2 and get_byte("version_origin_signature", 1) in (1) and get_byte("version_origin_signature", 2) = 2)) and ("version_origin_signer" is null) = (octet_length("version_origin_signature") = 92 and get_byte("version_origin_signature", 0) = 2 and get_byte("version_origin_signature", 1) in (1) and get_byte("version_origin_signature", 2) = 2) and (octet_length("version_rekey_signature") = 64 or octet_length("version_rekey_signature") = 76 and get_byte("version_rekey_signature", 0) = 2 and get_byte("version_rekey_signature", 1) in (4) and get_byte("version_rekey_signature", 2) = 1)));
