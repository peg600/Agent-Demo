CREATE TABLE "app"."ingestion_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"job_id" uuid NOT NULL,
	"source_key" text NOT NULL,
	"document_index" integer NOT NULL,
	"content_hash" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_token" uuid,
	"lease_until" timestamp with time zone,
	"error_code" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ingestion_item_identity" CHECK ("app"."ingestion_items"."document_index" >= 0 AND "app"."ingestion_items"."attempts" >= 0),
	CONSTRAINT "ingestion_item_status" CHECK ("app"."ingestion_items"."status" in ('queued','processing','staged','needs_review','failed','cancelled')),
	CONSTRAINT "ingestion_item_lease" CHECK (("app"."ingestion_items"."status"='processing') = ("app"."ingestion_items"."lease_token" IS NOT NULL)
    AND ("app"."ingestion_items"."lease_token" IS NULL) = ("app"."ingestion_items"."lease_until" IS NULL)),
	CONSTRAINT "ingestion_item_failure" CHECK (("app"."ingestion_items"."status"='failed') = ("app"."ingestion_items"."error_code" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "app"."ingestion_jobs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"request_key" text NOT NULL,
	"input_hash" text NOT NULL,
	"strategy" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"cancelled_at" timestamp with time zone,
	CONSTRAINT "ingestion_jobs_request_key_unique" UNIQUE("request_key")
);
--> statement-breakpoint
CREATE TABLE "app"."ingestion_steps" (
	"item_id" uuid NOT NULL,
	"attempt" integer NOT NULL,
	"stage" text NOT NULL,
	"input_hash" text NOT NULL,
	"status" text NOT NULL,
	"output" jsonb,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "ingestion_steps_item_id_attempt_stage_pk" PRIMARY KEY("item_id","attempt","stage"),
	CONSTRAINT "ingestion_step_attempt" CHECK ("app"."ingestion_steps"."attempt" > 0),
	CONSTRAINT "ingestion_step_stage" CHECK ("app"."ingestion_steps"."stage" in ('segment','quality')),
	CONSTRAINT "ingestion_step_status" CHECK ("app"."ingestion_steps"."status" in ('running','completed','failed','interrupted','cancelled')),
	CONSTRAINT "ingestion_step_finished" CHECK (("app"."ingestion_steps"."status"='running') = ("app"."ingestion_steps"."finished_at" IS NULL)),
	CONSTRAINT "ingestion_step_output" CHECK (("app"."ingestion_steps"."status"='completed') = ("app"."ingestion_steps"."output" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "app"."workflow_tasks" DROP CONSTRAINT "workflow_tasks_status";--> statement-breakpoint
ALTER TABLE "app"."ingestion_items" ADD CONSTRAINT "ingestion_items_job_id_ingestion_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "app"."ingestion_jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."ingestion_steps" ADD CONSTRAINT "ingestion_steps_item_id_ingestion_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "app"."ingestion_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ingestion_items_source_idx" ON "app"."ingestion_items" USING btree ("job_id","source_key");--> statement-breakpoint
CREATE INDEX "ingestion_items_claim_idx" ON "app"."ingestion_items" USING btree ("job_id","status","lease_until","document_index");--> statement-breakpoint
ALTER TABLE "app"."workflow_tasks" ADD CONSTRAINT "workflow_tasks_status" CHECK ("app"."workflow_tasks"."status" in ('queued','running','waiting_input','succeeded','failed','blocked','skipped','cancelled'));