ALTER TABLE "drive_links" ADD COLUMN "shared_by" uuid;--> statement-breakpoint
ALTER TABLE "drive_links" ADD COLUMN "record" bytea;--> statement-breakpoint
ALTER TABLE "drive_links" ADD COLUMN "record_signature" bytea;--> statement-breakpoint
ALTER TABLE "drive_links" ADD COLUMN "record_ml_dsa_key" bytea;--> statement-breakpoint
ALTER TABLE "drive_shares" ADD COLUMN "shared_by" uuid;--> statement-breakpoint
ALTER TABLE "drive_shares" ADD COLUMN "record" bytea;--> statement-breakpoint
ALTER TABLE "drive_shares" ADD COLUMN "record_signature" bytea;--> statement-breakpoint
ALTER TABLE "drive_shares" ADD COLUMN "record_ml_dsa_key" bytea;--> statement-breakpoint
ALTER TABLE "drive_links" ADD CONSTRAINT "drive_links_shared_by_users_id_fkey" FOREIGN KEY ("shared_by") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "drive_shares" ADD CONSTRAINT "drive_shares_shared_by_users_id_fkey" FOREIGN KEY ("shared_by") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "drive_links" ADD CONSTRAINT "drive_links_record_valid" CHECK (("record" is null) = ("record_signature" is null) and ("record" is null) = ("record_ml_dsa_key" is null) and ("record" is null or (octet_length("record") <= 1024 and octet_length("record_signature") = 3373 and octet_length("record_ml_dsa_key") = 1952)));--> statement-breakpoint
ALTER TABLE "drive_shares" ADD CONSTRAINT "drive_shares_record_valid" CHECK (("record" is null) = ("record_signature" is null) and ("record" is null) = ("record_ml_dsa_key" is null) and ("record" is null or (octet_length("record") <= 1024 and octet_length("record_signature") = 3373 and octet_length("record_ml_dsa_key") = 1952)));