-- A report of the page of an "add files" link, which names the link and no item, and keeps the page's
-- sealed title (src/reports.ts). Hand-edited: this header and the lock timeout.
-- Locks: "drive_reports", which the new check reads once. Reports being filed or read wait for it.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "drive_reports" ADD COLUMN "page_title" bytea;--> statement-breakpoint
ALTER TABLE "drive_reports" ALTER COLUMN "node_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "drive_reports" ALTER COLUMN "node_kind" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "drive_reports" ALTER COLUMN "key_epoch" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "drive_reports" ADD CONSTRAINT "drive_reports_about_valid" CHECK ((num_nulls("node_id", "node_kind", "key_epoch") = 0 and "page_title" is null) or (num_nonnulls("node_id", "node_kind", "key_epoch", "share_id") = 0 and "link_id" is not null and "item_count" = 0 and "evidence_status" = 'skipped' and (("released_at" is null and "page_title" is not null and octet_length("page_title") = 442) or ("released_at" is not null and "page_title" is null))));