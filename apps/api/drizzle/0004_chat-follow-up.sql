ALTER TABLE "app"."messages" ADD COLUMN "chat_follow_up" text;--> statement-breakpoint
ALTER TABLE "app"."workflow_runs" ADD COLUMN "checkpoint_id" uuid;
