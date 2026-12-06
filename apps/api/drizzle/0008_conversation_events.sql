CREATE TABLE "app"."conversation_event_cursors" (
	"conversation_id" uuid PRIMARY KEY NOT NULL,
	"last_seq" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."run_events" ADD COLUMN "conversation_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."run_events" ADD COLUMN "conversation_seq" integer;--> statement-breakpoint
ALTER TABLE "app"."conversation_event_cursors" ADD CONSTRAINT "conversation_event_cursors_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "app"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE FUNCTION app.initialize_event_cursor() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO app.conversation_event_cursors(conversation_id) VALUES (NEW.id);
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER initialize_event_cursor AFTER INSERT ON app.conversations
FOR EACH ROW EXECUTE FUNCTION app.initialize_event_cursor();
--> statement-breakpoint
-- Older rows only have run-local sequence numbers. Preserve that ordering even
-- if two workers had slightly different wall clocks before the migration.
WITH previous AS (
  SELECT e.id, r.conversation_id, r.created_at AS run_created, e.run_id, e.seq,
    max(e.created_at) OVER (PARTITION BY e.run_id ORDER BY e.seq) AS ordered_at
  FROM app.run_events e JOIN app.workflow_runs r ON r.id = e.run_id
), numbered AS (
  SELECT id, conversation_id,
    row_number() OVER (PARTITION BY conversation_id ORDER BY ordered_at, run_created, run_id, seq) AS cursor
  FROM previous
)
UPDATE app.run_events e
SET conversation_id = n.conversation_id, conversation_seq = n.cursor
FROM numbered n WHERE n.id = e.id;
--> statement-breakpoint
INSERT INTO app.conversation_event_cursors(conversation_id, last_seq)
SELECT c.id, coalesce(max(e.conversation_seq), 0)
FROM app.conversations c LEFT JOIN app.run_events e ON e.conversation_id = c.id
GROUP BY c.id;
--> statement-breakpoint
ALTER TABLE app.run_events ALTER COLUMN conversation_id SET NOT NULL,
  ALTER COLUMN conversation_seq SET NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "run_events_conversation_seq_idx" ON "app"."run_events" USING btree ("conversation_id","conversation_seq");
--> statement-breakpoint
-- The counter row stays locked through commit. A later transaction cannot
-- publish a higher cursor ahead of an earlier uncommitted event.
CREATE FUNCTION app.sequence_conversation_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT conversation_id INTO STRICT NEW.conversation_id FROM app.workflow_runs WHERE id = NEW.run_id;
  UPDATE app.conversation_event_cursors SET last_seq = last_seq + 1
    WHERE conversation_id = NEW.conversation_id RETURNING last_seq INTO STRICT NEW.conversation_seq;
  PERFORM pg_notify('gard_conversation_events', NEW.conversation_id::text);
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER sequence_conversation_event BEFORE INSERT ON app.run_events
FOR EACH ROW EXECUTE FUNCTION app.sequence_conversation_event();
--> statement-breakpoint
-- Resume, retry and clarification may commit without appending a run event.
-- Wake subscribers so their activity/idle decision uses the new state.
CREATE FUNCTION app.wake_conversation_stream() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('gard_conversation_events', NEW.conversation_id::text);
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER wake_on_user_message AFTER INSERT ON app.messages
FOR EACH ROW WHEN (NEW.role = 'user') EXECUTE FUNCTION app.wake_conversation_stream();
--> statement-breakpoint
CREATE TRIGGER wake_on_queued_run AFTER INSERT OR UPDATE OF status ON app.workflow_runs
FOR EACH ROW WHEN (NEW.status = 'queued') EXECUTE FUNCTION app.wake_conversation_stream();
