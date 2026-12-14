CREATE TABLE "app"."knowledge_index_refs" (
	"version_id" text NOT NULL,
	"dataset_id" text NOT NULL,
	"document_id" text NOT NULL,
	CONSTRAINT "knowledge_index_refs_version_id_dataset_id_document_id_pk" PRIMARY KEY("version_id","dataset_id","document_id")
);
--> statement-breakpoint
CREATE TABLE "app"."knowledge_sources" (
	"source_key" text PRIMARY KEY NOT NULL,
	"current_version_id" text,
	CONSTRAINT "knowledge_shadow_only" CHECK ("app"."knowledge_sources"."current_version_id" IS NULL)
);
--> statement-breakpoint
CREATE TABLE "app"."knowledge_versions" (
	"version_id" text PRIMARY KEY NOT NULL,
	"source_key" text NOT NULL,
	"version" text NOT NULL,
	"title" text NOT NULL,
	"url" text,
	"source_ref" text NOT NULL,
	"content_hash" text NOT NULL,
	"strategy_version" text NOT NULL,
	"model_version" text NOT NULL,
	"scope" jsonb NOT NULL,
	"approved" boolean NOT NULL,
	"effective_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'shadow' NOT NULL,
	CONSTRAINT "knowledge_version_period" CHECK ("app"."knowledge_versions"."effective_at"<"app"."knowledge_versions"."expires_at"),
	CONSTRAINT "knowledge_version_status" CHECK ("app"."knowledge_versions"."status"='shadow')
);
--> statement-breakpoint
ALTER TABLE "app"."workflow_runs" ADD COLUMN "runtime_model_calls" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."workflow_runs" ADD COLUMN "runtime_tool_calls" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."knowledge_index_refs" ADD CONSTRAINT "knowledge_index_refs_version_id_knowledge_versions_version_id_fk" FOREIGN KEY ("version_id") REFERENCES "app"."knowledge_versions"("version_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."knowledge_versions" ADD CONSTRAINT "knowledge_versions_source_key_knowledge_sources_source_key_fk" FOREIGN KEY ("source_key") REFERENCES "app"."knowledge_sources"("source_key") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "knowledge_source_version_idx" ON "app"."knowledge_versions" USING btree ("source_key","version_id");--> statement-breakpoint
ALTER TABLE "app"."workflow_runs" ADD CONSTRAINT "workflow_runtime_counts" CHECK ("app"."workflow_runs"."runtime_model_calls" >= 0 AND "app"."workflow_runs"."runtime_tool_calls" >= 0);