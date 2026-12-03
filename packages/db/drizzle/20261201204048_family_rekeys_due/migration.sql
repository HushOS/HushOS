CREATE TABLE "family_rekeys_due" (
	"workspace_id" uuid,
	"node_id" uuid,
	"due_since" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "family_rekeys_due_pkey" PRIMARY KEY("workspace_id","node_id")
);
--> statement-breakpoint
ALTER TABLE "family_rekeys_due" ADD CONSTRAINT "family_rekeys_due_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "family_rekeys_due" ADD CONSTRAINT "family_rekeys_due_node_id_drive_nodes_id_fkey" FOREIGN KEY ("node_id") REFERENCES "drive_nodes"("id") ON DELETE CASCADE;