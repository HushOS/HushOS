-- Finds what a deleted account had sent, so that no upload names it any more (forgetUploader in src/auth.ts).
-- Hand-edited: this header and the lock timeout.
-- Locks: writes of "drive_uploads" while the index is made, which reads the table once.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE INDEX "drive_uploads_begun_by_idx" ON "drive_uploads" ("begun_by") WHERE begun_by is not null;
