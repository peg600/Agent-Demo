-- Do not strand leases or silently reinterpret old parser output.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM app.ingestion_jobs j JOIN app.ingestion_items i ON i.job_id=j.id
    WHERE j.strategy='docling-text-2.158.0+parse-7.29.1-v1'
      AND i.status IN ('queued','processing','failed')
  ) THEN
    RAISE EXCEPTION 'Drain or resolve legacy Docling jobs with the previous worker before upgrading';
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE "app"."ingestion_actions" (
	"item_id" uuid NOT NULL,
	"sequence" integer NOT NULL,
	"attempt" integer NOT NULL,
	"kind" text NOT NULL,
	"operation" text NOT NULL,
	"input_hash" text NOT NULL,
	"result_code" text,
	"artifact" jsonb,
	"input_tokens" integer,
	"output_tokens" integer,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "ingestion_actions_item_id_sequence_pk" PRIMARY KEY("item_id","sequence"),
	CONSTRAINT "ingestion_action_kind" CHECK ("app"."ingestion_actions"."kind" in ('model','tool','event')),
	CONSTRAINT "ingestion_action_identity" CHECK ("app"."ingestion_actions"."sequence">0 AND "app"."ingestion_actions"."attempt">0),
	CONSTRAINT "ingestion_action_terminal" CHECK (("app"."ingestion_actions"."result_code" IS NULL)=("app"."ingestion_actions"."finished_at" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "app"."ingestion_steps" DROP CONSTRAINT "ingestion_step_stage";--> statement-breakpoint
ALTER TABLE "app"."ingestion_files" ADD COLUMN "supersedes" uuid;--> statement-breakpoint
ALTER TABLE "app"."ingestion_actions" ADD CONSTRAINT "ingestion_actions_item_id_ingestion_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "app"."ingestion_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."ingestion_files" ADD CONSTRAINT "ingestion_files_supersedes_ingestion_items_id_fk" FOREIGN KEY ("supersedes") REFERENCES "app"."ingestion_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."ingestion_steps" ADD CONSTRAINT "ingestion_step_stage" CHECK ("app"."ingestion_steps"."stage" in ('segment','quality','lot_extract','lot_embed','lot_stage'));
