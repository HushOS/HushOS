CREATE TABLE "folder_registrations" (
	"device_id" uuid PRIMARY KEY,
	"user_id" uuid NOT NULL,
	"handle" text NOT NULL,
	"pinged_seq" bigint DEFAULT 0 NOT NULL,
	"pinged_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "folder_registrations_handle_valid" CHECK ("handle" ~ '^[A-Za-z0-9_-]{43}$')
);
--> statement-breakpoint
CREATE INDEX "folder_registrations_user_idx" ON "folder_registrations" ("user_id");--> statement-breakpoint
ALTER TABLE "folder_registrations" ADD CONSTRAINT "folder_registrations_device_id_account_devices_id_fkey" FOREIGN KEY ("device_id") REFERENCES "account_devices"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "folder_registrations" ADD CONSTRAINT "folder_registrations_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;