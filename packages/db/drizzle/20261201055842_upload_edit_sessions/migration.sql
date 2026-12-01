ALTER TABLE "drive_uploads" ADD COLUMN "edit_session_id" uuid;--> statement-breakpoint
ALTER TABLE "drive_uploads" ADD COLUMN "edited_by" uuid;--> statement-breakpoint
ALTER TABLE "drive_uploads" ADD COLUMN "amends_version_id" uuid;--> statement-breakpoint
CREATE INDEX "drive_uploads_edit_version_idx" ON "drive_uploads" ("version_id") WHERE edit_session_id is not null;--> statement-breakpoint
ALTER TABLE "drive_uploads" ADD CONSTRAINT "drive_uploads_edit_session_whole" CHECK (("edit_session_id" is null) = ("edited_by" is null) and ("amends_version_id" is null or ("edit_session_id" is not null and "expected_version_id" is not null and "amends_version_id" = "expected_version_id"))) NOT VALID;
