-- Who wrote each version, for who may delete it (src/deletes.ts). Set by the server from here on.
-- Hand-edited: the comments, lock_timeout and the UPDATE.
-- Rows from before: who signed a version is who wrote it only if no key change has sealed it again and
-- it isn't a move's copy, which is signed by whoever moved the file. Nothing records a finished move,
-- and only a family's folders are moved into by somebody who doesn't own them. So a writer is filled in
-- only in personal drives whose record of key changes is whole (it goes with a changed folder's
-- tombstone), for versions begun after the last one ended, with nothing kept or dropped. Every other
-- row stays null, "not known": only the drive's owner or a family manager may delete it.
-- Locks: ACCESS EXCLUSIVE on "file_versions" for a moment for the column, then row locks for the
-- UPDATE. lock_timeout bounds the wait behind a long transaction.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "file_versions" ADD COLUMN "written_by" uuid;--> statement-breakpoint
UPDATE "file_versions" v SET "written_by" = v."signer"
FROM "workspaces" w
WHERE w."id" = v."workspace_id" AND w."owner_kind" = 'personal' AND w."tombstones_dropped_through" = 0
  AND v."signer" IS NOT NULL AND v."origin_signer" IS NULL AND v."dropped_signer" IS NULL
  AND v."status" <> 'purged'
  AND NOT EXISTS (
    SELECT 1 FROM "drive_rotations" r
    WHERE r."workspace_id" = v."workspace_id"
      AND (r."finished_at" IS NULL OR r."finished_at" >= v."created_at")
  );
