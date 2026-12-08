ALTER TABLE "app"."workflow_runs" ADD COLUMN "execution_mode" text DEFAULT 'standard' NOT NULL;--> statement-breakpoint
UPDATE "app"."workflow_runs"
SET "execution_mode" = 'read_only', "graph_version" = 'agent-v2'
WHERE "graph_version" = 'qa-v1';--> statement-breakpoint
ALTER TABLE "app"."workflow_runs" ADD CONSTRAINT "workflow_runs_execution_mode" CHECK ("app"."workflow_runs"."execution_mode" in ('standard', 'read_only'));--> statement-breakpoint
ALTER TABLE "app"."workflow_runs" ADD CONSTRAINT "workflow_runs_retired_graph" CHECK ("app"."workflow_runs"."graph_version" <> 'qa-v1');
