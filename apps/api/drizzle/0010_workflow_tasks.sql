CREATE TABLE "app"."workflow_tasks" (
	"run_id" uuid NOT NULL,
	"task_id" text NOT NULL,
	"display_order" integer NOT NULL,
	"plan" jsonb NOT NULL,
	"checkpoint_id" uuid NOT NULL,
	"response_deadline_at" timestamp with time zone,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_token" uuid,
	"lease_until" timestamp with time zone,
	"result" jsonb,
	"published" boolean DEFAULT false NOT NULL,
	CONSTRAINT "workflow_tasks_run_id_task_id_pk" PRIMARY KEY("run_id","task_id"),
	CONSTRAINT "workflow_tasks_status" CHECK ("app"."workflow_tasks"."status" in ('queued','running','waiting_input','succeeded','failed','blocked','cancelled')),
	CONSTRAINT "workflow_tasks_order" CHECK ("app"."workflow_tasks"."display_order" >= 0 AND "app"."workflow_tasks"."display_order" < 5)
);
--> statement-breakpoint
ALTER TABLE "app"."workflow_runs" ADD COLUMN "task_tool_calls" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."workflow_tasks" ADD CONSTRAINT "workflow_tasks_run_id_workflow_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "app"."workflow_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_tasks_order_idx" ON "app"."workflow_tasks" USING btree ("run_id","display_order");--> statement-breakpoint
CREATE INDEX "workflow_tasks_active_deadline_idx" ON "app"."workflow_tasks" USING btree ("response_deadline_at","run_id") WHERE "app"."workflow_tasks"."status" in ('queued','running');