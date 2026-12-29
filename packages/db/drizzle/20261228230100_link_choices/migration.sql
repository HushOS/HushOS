-- Every view link of a family's folder that is there now is marked 'old': who went before their going was
-- noted for the family's links (oweLinkChoices, src/family-shares.ts), and with which addresses, nobody can
-- say. Such a link shows what it showed. It lets nobody edit until a manager gives it a new address
-- (docs/editable-links-design.md 11). Links made from here on go by the departures that are noted.
-- A link that a server from before this makes after it ran, with somebody going in the same rollout, gets
-- neither mark nor note. Accepted: it takes both within the minutes of one deploy, and letting links edit is
-- switched on much later.
-- Hand-edited: this header, the lock timeout, NOT VALID and the UPDATE.
-- A server from before this neither reads nor writes either column. No link there is lets people edit.
-- Lock: ACCESS EXCLUSIVE on "drive_links", until the end. The UPDATE rewrites the rows of live links in
-- families' folders, and no others.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "drive_links" DROP CONSTRAINT "drive_links_choice_valid", ADD CONSTRAINT "drive_links_choice_valid" CHECK (("choice" is null) = ("choice_since" is null) and ("choice" is null or "choice" in ('left', 'removed') or ("choice" = 'old' and "role" = 'viewer'))) NOT VALID;--> statement-breakpoint
UPDATE "drive_links" SET "choice" = 'old', "choice_since" = now()
FROM "workspaces" WHERE "workspaces"."id" = "drive_links"."workspace_id" AND "workspaces"."owner_kind" = 'group'
    AND "drive_links"."revoked_at" IS NULL AND "drive_links"."role" = 'viewer';
