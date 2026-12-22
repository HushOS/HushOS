-- Who may open the folder an upload lands in, as its uploader agreed to, and why one was refused as it
-- finished (settleCompletion in src/drive.ts; docs/photos-design.md 3.3).
-- Hand-edited: this header, the lock timeout and NOT VALID.
-- Rows from before are null: uploads that ask nobody, as every single upload still does.
-- A server from before these columns looks at none of them: beside this one, or after going back to
-- it, it publishes an upload that has an audience without asking who can open the folder. So no app
-- that sends one may be released before this server runs everywhere. It leaves the columns on what it
-- settles, so the check says nothing of the status; only the index is a row longer for it.
-- Locks: ACCESS EXCLUSIVE on "drive_uploads" while its rows are read once for the index, which starts
-- empty: milliseconds for thousands of uploads. No row is rewritten.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "drive_uploads" ADD COLUMN "audience" bytea;--> statement-breakpoint
ALTER TABLE "drive_uploads" ADD COLUMN "refused_for" text;--> statement-breakpoint
ALTER TABLE "drive_uploads" ADD COLUMN "refused_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "drive_uploads_refused_idx" ON "drive_uploads" ("refused_at") WHERE refused_at is not null;--> statement-breakpoint
ALTER TABLE "drive_uploads" ADD CONSTRAINT "drive_uploads_audience_whole" CHECK (("audience" is null or octet_length("audience") = 32) and ("refused_for" is null) = ("refused_at" is null) and ("refused_for" is null or ("audience" is not null and "refused_for" in ('audience', 'parent-trashed', 'held', 'changed')))) NOT VALID;
