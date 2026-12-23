-- Which items of a report's snapshot came through a link people can add to, and which an operator had
-- removed (src/reports.ts). Hand-edited: this header and the lock timeout.
-- Locks: "drive_report_items" for the columns, which rewrite nothing, and the index, which reads the
-- table once. Only reports being filed or read wait for it.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "drive_report_items" ADD COLUMN "link_wrote" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "drive_report_items" ADD COLUMN "link_alone" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "drive_report_items" ADD COLUMN "removed_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "drive_report_items_marked_idx" ON "drive_report_items" ("report_id") WHERE link_wrote or removed_at is not null;