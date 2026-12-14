CREATE TABLE "app"."ingestion_files" (
	"item_id" uuid PRIMARY KEY NOT NULL,
	"input" jsonb NOT NULL,
	"release_id" text,
	"dataset_id" text,
	"disposed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "app"."release_heads" (
	"source_key" text PRIMARY KEY NOT NULL,
	"current_id" text,
	"revision" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "release_revision" CHECK ("app"."release_heads"."revision" >= 0)
);
--> statement-breakpoint
CREATE TABLE "app"."release_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"source_key" text NOT NULL,
	"kind" text NOT NULL,
	"ref" jsonb NOT NULL,
	"metadata" jsonb NOT NULL,
	"revision" integer NOT NULL,
	"prior_id" text,
	"catalogue_key" text,
	"status" text DEFAULT 'verified' NOT NULL,
	"effective_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"approved_at" timestamp with time zone,
	"published_at" timestamp with time zone,
	"withdrawn_at" timestamp with time zone,
	"cleanup_at" timestamp with time zone,
	CONSTRAINT "release_kind" CHECK ("app"."release_versions"."kind" in ('lot','document')),
	CONSTRAINT "release_status" CHECK ("app"."release_versions"."status" in ('verified','approved','published','withdrawn','superseded')),
	CONSTRAINT "release_window" CHECK ("app"."release_versions"."effective_at"<"app"."release_versions"."expires_at" AND "app"."release_versions"."revision" >= 0),
	CONSTRAINT "release_approval" CHECK ("app"."release_versions"."status"='verified' OR "app"."release_versions"."approved_at" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "app"."workflow_tasks" ADD COLUMN "clarification" jsonb;--> statement-breakpoint
ALTER TABLE "app"."workflow_tasks" ADD COLUMN "choice_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."ingestion_files" ADD CONSTRAINT "ingestion_files_item_id_ingestion_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "app"."ingestion_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."ingestion_files" ADD CONSTRAINT "ingestion_files_release_id_release_versions_id_fk" FOREIGN KEY ("release_id") REFERENCES "app"."release_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."release_versions" ADD CONSTRAINT "release_versions_source_key_release_heads_source_key_fk" FOREIGN KEY ("source_key") REFERENCES "app"."release_heads"("source_key") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "release_active_source" ON "app"."release_versions" USING btree ("source_key") WHERE "app"."release_versions"."status"='published';--> statement-breakpoint
CREATE UNIQUE INDEX "release_active_lot" ON "app"."release_versions" USING btree ("catalogue_key") WHERE "app"."release_versions"."status"='published' AND "app"."release_versions"."catalogue_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "release_history" ON "app"."release_versions" USING btree ("source_key","revision");--> statement-breakpoint
CREATE INDEX "release_disposition" ON "app"."release_versions" USING btree ("kind","status","cleanup_at");