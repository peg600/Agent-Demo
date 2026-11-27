CREATE TABLE "app"."consultations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"draft_id" uuid NOT NULL,
	"reference" text NOT NULL,
	"fields" jsonb NOT NULL,
	"submitted_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."form_drafts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"fields" jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"confirmed_version" integer,
	"status" text DEFAULT 'collecting' NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "form_drafts_status" CHECK ("app"."form_drafts"."status" in ('collecting', 'ready', 'submitted', 'cancelled')),
	CONSTRAINT "form_drafts_version" CHECK ("app"."form_drafts"."version" > 0 AND ("app"."form_drafts"."confirmed_version" IS NULL OR "app"."form_drafts"."confirmed_version" = "app"."form_drafts"."version"))
);
--> statement-breakpoint
CREATE TABLE "app"."idempotency_requests" (
	"id" uuid PRIMARY KEY NOT NULL,
	"visitor_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"scope" text NOT NULL,
	"request_id" text NOT NULL,
	"request_hash" text NOT NULL,
	"result" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."workflow_runs" DROP CONSTRAINT "workflow_runs_status";--> statement-breakpoint
DROP INDEX "app"."messages_assistant_run_idx";--> statement-breakpoint
ALTER TABLE "app"."workflow_runs" ALTER COLUMN "graph_version" SET DEFAULT 'agent-v2';--> statement-breakpoint
ALTER TABLE "app"."messages" ADD COLUMN "output_key" text DEFAULT 'final' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."workflow_runs" ADD COLUMN "interrupt_id" text;--> statement-breakpoint
ALTER TABLE "app"."workflow_runs" ADD COLUMN "pending_resume" jsonb;--> statement-breakpoint
ALTER TABLE "app"."workflow_runs" ADD COLUMN "resume_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."consultations" ADD CONSTRAINT "consultations_draft_id_form_drafts_id_fk" FOREIGN KEY ("draft_id") REFERENCES "app"."form_drafts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."form_drafts" ADD CONSTRAINT "form_drafts_run_id_workflow_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "app"."workflow_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."form_drafts" ADD CONSTRAINT "form_drafts_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "app"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."idempotency_requests" ADD CONSTRAINT "idempotency_requests_visitor_id_visitors_id_fk" FOREIGN KEY ("visitor_id") REFERENCES "app"."visitors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."idempotency_requests" ADD CONSTRAINT "idempotency_requests_run_id_workflow_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "app"."workflow_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "consultations_draft_idx" ON "app"."consultations" USING btree ("draft_id");--> statement-breakpoint
CREATE UNIQUE INDEX "consultations_reference_idx" ON "app"."consultations" USING btree ("reference");--> statement-breakpoint
CREATE UNIQUE INDEX "form_drafts_run_idx" ON "app"."form_drafts" USING btree ("run_id");--> statement-breakpoint
CREATE UNIQUE INDEX "form_drafts_open_conversation_idx" ON "app"."form_drafts" USING btree ("conversation_id") WHERE "app"."form_drafts"."status" in ('collecting', 'ready');--> statement-breakpoint
CREATE UNIQUE INDEX "idempotency_requests_scope_idx" ON "app"."idempotency_requests" USING btree ("visitor_id","run_id","scope","request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "messages_assistant_run_output_idx" ON "app"."messages" USING btree ("run_id","output_key") WHERE "app"."messages"."role" = 'assistant';--> statement-breakpoint
ALTER TABLE "app"."workflow_runs" ADD CONSTRAINT "workflow_runs_status" CHECK ("app"."workflow_runs"."status" in ('queued', 'running', 'waiting_input', 'completed', 'failed', 'cancelled'));