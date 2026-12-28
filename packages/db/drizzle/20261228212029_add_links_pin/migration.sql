-- A link that lets people add files names in its address whose folder it is on, which it can't be given
-- later (docs/editable-links-design.md 19). So its box and its maker's record are 32 bytes longer, and the
-- links there are end: an address of before opens nothing any more.
-- Hand-edited: this header, the lock timeout, and the end of those links. Their own trigger clears each,
-- but for what opens the files that still wait: the maker's record of before, which stays readable.
-- Nothing else is lost: files that wait are taken in as before, and a new link is made in its place.
-- Locks: "drive_add_links", from the start, so that a web container of before can't add a link between the
-- end of those there are and the checks, which read the table once: milliseconds. One it would add after
-- that is refused by the checks.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
LOCK TABLE "drive_add_links" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
UPDATE "drive_add_links" SET "revoked_at" = now() WHERE "revoked_at" IS NULL;--> statement-breakpoint
ALTER TABLE "drive_add_links" DROP CONSTRAINT "drive_add_links_live", ADD CONSTRAINT "drive_add_links_live" CHECK ("revoked_at" is not null or (num_nulls("token_hash", "pass_hash", "salt", "box", "title", "maker_record", "expires_at") = 0 and octet_length("token_hash") = 32 and octet_length("pass_hash") = 32 and octet_length("salt") = 16 and octet_length("box") = 1704 and octet_length("title") = 442 and octet_length("maker_record") = 200 and "generation" >= 1 and "use_count" >= 0 and ("space_limit" is null or "space_limit" > 0)));--> statement-breakpoint
ALTER TABLE "drive_add_links" DROP CONSTRAINT "drive_add_links_ended_empty", ADD CONSTRAINT "drive_add_links_ended_empty" CHECK ("revoked_at" is null or (num_nonnulls("token_hash", "pass_hash", "salt", "box", "title", "expires_at", "space_limit", "last_used_at", "files_told_at") = 0 and cardinality("notices_told") = 0 and not "has_password" and "use_count" = 0 and (("waiting" = 0 and "maker_record" is null and "generation" = 1 and cardinality("notices_due") = 0) or ("waiting" > 0 and "maker_record" is not null and octet_length("maker_record") in (168, 200)))));
