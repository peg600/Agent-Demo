CREATE SCHEMA app;
CREATE FUNCTION app.initialize_event_cursor() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  INSERT INTO app.conversation_event_cursors(conversation_id) VALUES (NEW.id);
  RETURN NEW;
END
$$;
CREATE FUNCTION app.sequence_conversation_event() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  SELECT conversation_id INTO STRICT NEW.conversation_id FROM app.workflow_runs WHERE id = NEW.run_id;
  UPDATE app.conversation_event_cursors SET last_seq = last_seq + 1
    WHERE conversation_id = NEW.conversation_id RETURNING last_seq INTO STRICT NEW.conversation_seq;
  PERFORM pg_notify('gard_conversation_events', NEW.conversation_id::text);
  RETURN NEW;
END
$$;
CREATE FUNCTION app.wake_conversation_stream() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  PERFORM pg_notify('gard_conversation_events', NEW.conversation_id::text);
  RETURN NEW;
END
$$;
CREATE TABLE app.auction_events (
    id text NOT NULL,
    title text NOT NULL,
    city text NOT NULL,
    venue text NOT NULL,
    address text NOT NULL,
    starts_at timestamp with time zone NOT NULL,
    ends_at timestamp with time zone NOT NULL,
    preview_starts_at timestamp with time zone,
    preview_ends_at timestamp with time zone,
    description text NOT NULL,
    is_demo boolean DEFAULT true NOT NULL,
    source_note text NOT NULL,
    source_url text,
    CONSTRAINT auction_events_preview_order CHECK ((preview_ends_at > preview_starts_at)),
    CONSTRAINT auction_events_time_order CHECK ((ends_at > starts_at))
);
CREATE TABLE app.auctions (
    id text NOT NULL,
    event_id text NOT NULL,
    title text NOT NULL,
    category text NOT NULL,
    starts_at timestamp with time zone NOT NULL,
    ends_at timestamp with time zone NOT NULL,
    hall text,
    lot_count integer,
    description text NOT NULL,
    is_demo boolean DEFAULT true NOT NULL,
    source_note text NOT NULL,
    source_url text,
    subjects text[] DEFAULT '{}'::text[] NOT NULL,
    CONSTRAINT auctions_category CHECK ((category = ANY (ARRAY['painting'::text, 'porcelain'::text, 'jewelry'::text, 'wine'::text, 'books'::text, 'contemporary'::text, 'other'::text]))),
    CONSTRAINT auctions_nonnegative_lots CHECK ((lot_count >= 0)),
    CONSTRAINT auctions_time_order CHECK ((ends_at > starts_at))
);
CREATE TABLE app.consultations (
    id uuid NOT NULL,
    draft_id uuid NOT NULL,
    reference text NOT NULL,
    fields jsonb NOT NULL,
    submitted_at timestamp with time zone NOT NULL
);
CREATE TABLE app.conversation_event_cursors (
    conversation_id uuid NOT NULL,
    last_seq integer DEFAULT 0 NOT NULL
);
CREATE TABLE app.conversations (
    id uuid NOT NULL,
    visitor_id uuid NOT NULL,
    client_conversation_id uuid NOT NULL,
    title text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    message_count integer DEFAULT 0 NOT NULL,
    next_sequence integer DEFAULT 1 NOT NULL,
    CONSTRAINT conversations_count CHECK (((message_count >= 0) AND (next_sequence > 0)))
);
CREATE TABLE app.form_drafts (
    id uuid NOT NULL,
    run_id uuid NOT NULL,
    conversation_id uuid NOT NULL,
    fields jsonb NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    confirmed_version integer,
    status text DEFAULT 'collecting'::text NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    CONSTRAINT form_drafts_status CHECK ((status = ANY (ARRAY['collecting'::text, 'ready'::text, 'submitted'::text, 'cancelled'::text]))),
    CONSTRAINT form_drafts_version CHECK (((version > 0) AND ((confirmed_version IS NULL) OR (confirmed_version = version))))
);
CREATE TABLE app.idempotency_requests (
    id uuid NOT NULL,
    visitor_id uuid NOT NULL,
    run_id uuid NOT NULL,
    scope text NOT NULL,
    request_id text NOT NULL,
    request_hash text NOT NULL,
    result jsonb NOT NULL,
    created_at timestamp with time zone NOT NULL
);
CREATE TABLE app.ingestion_actions (
    item_id uuid NOT NULL,
    sequence integer NOT NULL,
    attempt integer NOT NULL,
    kind text NOT NULL,
    operation text NOT NULL,
    input_hash text NOT NULL,
    result_code text,
    artifact jsonb,
    input_tokens integer,
    output_tokens integer,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    finished_at timestamp with time zone,
    CONSTRAINT ingestion_action_identity CHECK (((sequence > 0) AND (attempt > 0))),
    CONSTRAINT ingestion_action_kind CHECK ((kind = ANY (ARRAY['model'::text, 'tool'::text, 'event'::text]))),
    CONSTRAINT ingestion_action_terminal CHECK (((result_code IS NULL) = (finished_at IS NULL)))
);
CREATE TABLE app.ingestion_files (
    item_id uuid NOT NULL,
    input jsonb NOT NULL,
    release_id text,
    dataset_id text,
    disposed_at timestamp with time zone,
    supersedes uuid
);
CREATE TABLE app.ingestion_items (
    id uuid NOT NULL,
    job_id uuid NOT NULL,
    source_key text NOT NULL,
    document_index integer NOT NULL,
    content_hash text NOT NULL,
    status text DEFAULT 'queued'::text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    lease_token uuid,
    lease_until timestamp with time zone,
    error_code text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT ingestion_item_failure CHECK (((status = 'failed'::text) = (error_code IS NOT NULL))),
    CONSTRAINT ingestion_item_identity CHECK (((document_index >= 0) AND (attempts >= 0))),
    CONSTRAINT ingestion_item_lease CHECK ((((status = 'processing'::text) = (lease_token IS NOT NULL)) AND ((lease_token IS NULL) = (lease_until IS NULL)))),
    CONSTRAINT ingestion_item_status CHECK ((status = ANY (ARRAY['queued'::text, 'processing'::text, 'staged'::text, 'needs_review'::text, 'failed'::text, 'cancelled'::text])))
);
CREATE TABLE app.ingestion_jobs (
    id uuid NOT NULL,
    request_key text NOT NULL,
    input_hash text NOT NULL,
    strategy text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    cancelled_at timestamp with time zone
);
CREATE TABLE app.ingestion_steps (
    item_id uuid NOT NULL,
    attempt integer NOT NULL,
    stage text NOT NULL,
    input_hash text NOT NULL,
    status text NOT NULL,
    output jsonb,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    finished_at timestamp with time zone,
    CONSTRAINT ingestion_step_attempt CHECK ((attempt > 0)),
    CONSTRAINT ingestion_step_finished CHECK (((status = 'running'::text) = (finished_at IS NULL))),
    CONSTRAINT ingestion_step_output CHECK (((status = 'completed'::text) = (output IS NOT NULL))),
    CONSTRAINT ingestion_step_stage CHECK ((stage = ANY (ARRAY['segment'::text, 'quality'::text, 'lot_extract'::text, 'lot_embed'::text, 'lot_stage'::text]))),
    CONSTRAINT ingestion_step_status CHECK ((status = ANY (ARRAY['running'::text, 'completed'::text, 'failed'::text, 'interrupted'::text, 'cancelled'::text])))
);
CREATE TABLE app.knowledge_index_refs (
    version_id text NOT NULL,
    dataset_id text NOT NULL,
    document_id text NOT NULL
);
CREATE TABLE app.knowledge_sources (
    source_key text NOT NULL,
    current_version_id text,
    CONSTRAINT knowledge_shadow_only CHECK ((current_version_id IS NULL))
);
CREATE TABLE app.knowledge_versions (
    version_id text NOT NULL,
    source_key text NOT NULL,
    version text NOT NULL,
    title text NOT NULL,
    url text,
    source_ref text NOT NULL,
    content_hash text NOT NULL,
    strategy_version text NOT NULL,
    model_version text NOT NULL,
    scope jsonb NOT NULL,
    approved boolean NOT NULL,
    effective_at timestamp with time zone NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    status text DEFAULT 'shadow'::text NOT NULL,
    CONSTRAINT knowledge_version_period CHECK ((effective_at < expires_at)),
    CONSTRAINT knowledge_version_status CHECK ((status = 'shadow'::text))
);
CREATE TABLE app.messages (
    id uuid NOT NULL,
    conversation_id uuid NOT NULL,
    client_message_id uuid,
    role text NOT NULL,
    content text NOT NULL,
    sequence integer NOT NULL,
    created_at timestamp with time zone NOT NULL,
    run_id uuid,
    sources jsonb DEFAULT '[]'::jsonb NOT NULL,
    output_key text DEFAULT 'final'::text NOT NULL,
    chat_follow_up text,
    CONSTRAINT messages_role CHECK ((role = ANY (ARRAY['user'::text, 'assistant'::text, 'system'::text]))),
    CONSTRAINT messages_sequence CHECK ((sequence > 0))
);
CREATE TABLE app.release_heads (
    source_key text NOT NULL,
    current_id text,
    revision integer DEFAULT 0 NOT NULL,
    CONSTRAINT release_revision CHECK ((revision >= 0))
);
CREATE TABLE app.release_versions (
    id text NOT NULL,
    source_key text NOT NULL,
    kind text NOT NULL,
    ref jsonb NOT NULL,
    metadata jsonb NOT NULL,
    revision integer NOT NULL,
    prior_id text,
    catalogue_key text,
    status text DEFAULT 'verified'::text NOT NULL,
    effective_at timestamp with time zone NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    approved_at timestamp with time zone,
    published_at timestamp with time zone,
    withdrawn_at timestamp with time zone,
    cleanup_at timestamp with time zone,
    CONSTRAINT release_approval CHECK (((status = 'verified'::text) OR (approved_at IS NOT NULL))),
    CONSTRAINT release_kind CHECK ((kind = ANY (ARRAY['lot'::text, 'document'::text]))),
    CONSTRAINT release_status CHECK ((status = ANY (ARRAY['verified'::text, 'approved'::text, 'published'::text, 'withdrawn'::text, 'superseded'::text]))),
    CONSTRAINT release_window CHECK (((effective_at < expires_at) AND (revision >= 0)))
);
CREATE TABLE app.run_events (
    id uuid NOT NULL,
    run_id uuid NOT NULL,
    seq integer NOT NULL,
    type text NOT NULL,
    message text,
    task_id text,
    created_at timestamp with time zone NOT NULL,
    conversation_id uuid NOT NULL,
    conversation_seq integer NOT NULL,
    CONSTRAINT run_events_sequence CHECK ((seq > 0))
);
CREATE TABLE app.visitor_sessions (
    token_digest text NOT NULL,
    visitor_id uuid NOT NULL,
    created_at timestamp with time zone NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    CONSTRAINT visitor_sessions_expiry_order CHECK ((expires_at > created_at))
);
CREATE TABLE app.visitors (
    id uuid NOT NULL,
    created_at timestamp with time zone NOT NULL
);
CREATE TABLE app.workflow_runs (
    id uuid NOT NULL,
    conversation_id uuid NOT NULL,
    user_message_id uuid NOT NULL,
    status text DEFAULT 'queued'::text NOT NULL,
    input text NOT NULL,
    history jsonb DEFAULT '[]'::jsonb NOT NULL,
    graph_version text DEFAULT 'agent-v2'::text NOT NULL,
    lease_token uuid,
    lease_until timestamp with time zone,
    attempts integer DEFAULT 0 NOT NULL,
    next_event_sequence integer DEFAULT 1 NOT NULL,
    error_code text,
    error_message text,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    interrupt_id text,
    pending_resume jsonb,
    resume_count integer DEFAULT 0 NOT NULL,
    checkpoint_id uuid,
    response_deadline_at timestamp with time zone,
    execution_mode text DEFAULT 'standard'::text NOT NULL,
    task_tool_calls integer DEFAULT 0 NOT NULL,
    runtime_model_calls integer DEFAULT 0 NOT NULL,
    runtime_tool_calls integer DEFAULT 0 NOT NULL,
    CONSTRAINT workflow_runs_counts CHECK (((attempts >= 0) AND (next_event_sequence > 0))),
    CONSTRAINT workflow_runs_execution_mode CHECK ((execution_mode = ANY (ARRAY['standard'::text, 'read_only'::text]))),
    CONSTRAINT workflow_runs_retired_graph CHECK ((graph_version <> 'qa-v1'::text)),
    CONSTRAINT workflow_runs_status CHECK ((status = ANY (ARRAY['queued'::text, 'running'::text, 'waiting_input'::text, 'completed'::text, 'failed'::text, 'cancelled'::text]))),
    CONSTRAINT workflow_runtime_counts CHECK (((runtime_model_calls >= 0) AND (runtime_tool_calls >= 0)))
);
CREATE TABLE app.workflow_tasks (
    run_id uuid NOT NULL,
    task_id text NOT NULL,
    display_order integer NOT NULL,
    plan jsonb NOT NULL,
    checkpoint_id uuid NOT NULL,
    response_deadline_at timestamp with time zone,
    status text DEFAULT 'queued'::text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    lease_token uuid,
    lease_until timestamp with time zone,
    result jsonb,
    published boolean DEFAULT false NOT NULL,
    clarification jsonb,
    choice_version integer DEFAULT 0 NOT NULL,
    CONSTRAINT workflow_tasks_order CHECK (((display_order >= 0) AND (display_order < 5))),
    CONSTRAINT workflow_tasks_status CHECK ((status = ANY (ARRAY['queued'::text, 'running'::text, 'waiting_input'::text, 'succeeded'::text, 'failed'::text, 'blocked'::text, 'skipped'::text, 'cancelled'::text])))
);
ALTER TABLE ONLY app.auction_events
    ADD CONSTRAINT auction_events_pkey PRIMARY KEY (id);
ALTER TABLE ONLY app.auctions
    ADD CONSTRAINT auctions_pkey PRIMARY KEY (id);
ALTER TABLE ONLY app.consultations
    ADD CONSTRAINT consultations_pkey PRIMARY KEY (id);
ALTER TABLE ONLY app.conversation_event_cursors
    ADD CONSTRAINT conversation_event_cursors_pkey PRIMARY KEY (conversation_id);
ALTER TABLE ONLY app.conversations
    ADD CONSTRAINT conversations_pkey PRIMARY KEY (id);
ALTER TABLE ONLY app.form_drafts
    ADD CONSTRAINT form_drafts_pkey PRIMARY KEY (id);
ALTER TABLE ONLY app.idempotency_requests
    ADD CONSTRAINT idempotency_requests_pkey PRIMARY KEY (id);
ALTER TABLE ONLY app.ingestion_actions
    ADD CONSTRAINT ingestion_actions_item_id_sequence_pk PRIMARY KEY (item_id, sequence);
ALTER TABLE ONLY app.ingestion_files
    ADD CONSTRAINT ingestion_files_pkey PRIMARY KEY (item_id);
ALTER TABLE ONLY app.ingestion_items
    ADD CONSTRAINT ingestion_items_pkey PRIMARY KEY (id);
ALTER TABLE ONLY app.ingestion_jobs
    ADD CONSTRAINT ingestion_jobs_pkey PRIMARY KEY (id);
ALTER TABLE ONLY app.ingestion_jobs
    ADD CONSTRAINT ingestion_jobs_request_key_unique UNIQUE (request_key);
ALTER TABLE ONLY app.ingestion_steps
    ADD CONSTRAINT ingestion_steps_item_id_attempt_stage_pk PRIMARY KEY (item_id, attempt, stage);
ALTER TABLE ONLY app.knowledge_index_refs
    ADD CONSTRAINT knowledge_index_refs_version_id_dataset_id_document_id_pk PRIMARY KEY (version_id, dataset_id, document_id);
ALTER TABLE ONLY app.knowledge_sources
    ADD CONSTRAINT knowledge_sources_pkey PRIMARY KEY (source_key);
ALTER TABLE ONLY app.knowledge_versions
    ADD CONSTRAINT knowledge_versions_pkey PRIMARY KEY (version_id);
ALTER TABLE ONLY app.messages
    ADD CONSTRAINT messages_pkey PRIMARY KEY (id);
ALTER TABLE ONLY app.release_heads
    ADD CONSTRAINT release_heads_pkey PRIMARY KEY (source_key);
ALTER TABLE ONLY app.release_versions
    ADD CONSTRAINT release_versions_pkey PRIMARY KEY (id);
ALTER TABLE ONLY app.run_events
    ADD CONSTRAINT run_events_pkey PRIMARY KEY (id);
ALTER TABLE ONLY app.visitor_sessions
    ADD CONSTRAINT visitor_sessions_pkey PRIMARY KEY (token_digest);
ALTER TABLE ONLY app.visitors
    ADD CONSTRAINT visitors_pkey PRIMARY KEY (id);
ALTER TABLE ONLY app.workflow_runs
    ADD CONSTRAINT workflow_runs_pkey PRIMARY KEY (id);
ALTER TABLE ONLY app.workflow_tasks
    ADD CONSTRAINT workflow_tasks_run_id_task_id_pk PRIMARY KEY (run_id, task_id);
CREATE INDEX auction_events_city_start_idx ON app.auction_events USING btree (city, starts_at);
CREATE INDEX auctions_category_start_idx ON app.auctions USING btree (category, starts_at);
CREATE INDEX auctions_event_start_idx ON app.auctions USING btree (event_id, starts_at);
CREATE UNIQUE INDEX consultations_draft_idx ON app.consultations USING btree (draft_id);
CREATE UNIQUE INDEX consultations_reference_idx ON app.consultations USING btree (reference);
CREATE UNIQUE INDEX conversations_visitor_client_idx ON app.conversations USING btree (visitor_id, client_conversation_id);
CREATE INDEX conversations_visitor_updated_idx ON app.conversations USING btree (visitor_id, updated_at, id);
CREATE UNIQUE INDEX form_drafts_open_conversation_idx ON app.form_drafts USING btree (conversation_id) WHERE (status = ANY (ARRAY['collecting'::text, 'ready'::text]));
CREATE UNIQUE INDEX form_drafts_run_idx ON app.form_drafts USING btree (run_id);
CREATE UNIQUE INDEX idempotency_requests_scope_idx ON app.idempotency_requests USING btree (visitor_id, run_id, scope, request_id);
CREATE INDEX ingestion_items_claim_idx ON app.ingestion_items USING btree (job_id, status, lease_until, document_index);
CREATE UNIQUE INDEX ingestion_items_source_idx ON app.ingestion_items USING btree (job_id, source_key);
CREATE UNIQUE INDEX knowledge_source_version_idx ON app.knowledge_versions USING btree (source_key, version_id);
CREATE UNIQUE INDEX messages_assistant_run_output_idx ON app.messages USING btree (run_id, output_key) WHERE (role = 'assistant'::text);
CREATE UNIQUE INDEX messages_conversation_client_idx ON app.messages USING btree (conversation_id, client_message_id);
CREATE UNIQUE INDEX messages_conversation_sequence_idx ON app.messages USING btree (conversation_id, sequence);
CREATE UNIQUE INDEX release_active_lot ON app.release_versions USING btree (catalogue_key) WHERE ((status = 'published'::text) AND (catalogue_key IS NOT NULL));
CREATE UNIQUE INDEX release_active_source ON app.release_versions USING btree (source_key) WHERE (status = 'published'::text);
CREATE INDEX release_disposition ON app.release_versions USING btree (kind, status, cleanup_at);
CREATE INDEX release_history ON app.release_versions USING btree (source_key, revision);
CREATE UNIQUE INDEX run_events_conversation_seq_idx ON app.run_events USING btree (conversation_id, conversation_seq);
CREATE UNIQUE INDEX run_events_sequence_idx ON app.run_events USING btree (run_id, seq);
CREATE INDEX visitor_sessions_expiry_idx ON app.visitor_sessions USING btree (expires_at);
CREATE INDEX visitor_sessions_visitor_idx ON app.visitor_sessions USING btree (visitor_id);
CREATE UNIQUE INDEX workflow_runs_active_conversation_idx ON app.workflow_runs USING btree (conversation_id) WHERE (status = ANY (ARRAY['queued'::text, 'running'::text]));
CREATE INDEX workflow_runs_claim_idx ON app.workflow_runs USING btree (status, lease_until, created_at);
CREATE INDEX workflow_runs_conversation_idx ON app.workflow_runs USING btree (conversation_id, created_at);
CREATE UNIQUE INDEX workflow_runs_message_idx ON app.workflow_runs USING btree (user_message_id);
CREATE INDEX workflow_runs_response_deadline_idx ON app.workflow_runs USING btree (response_deadline_at) WHERE ((status = ANY (ARRAY['queued'::text, 'running'::text])) AND (pending_resume IS NULL) AND (response_deadline_at IS NOT NULL));
CREATE INDEX workflow_tasks_active_deadline_idx ON app.workflow_tasks USING btree (response_deadline_at, run_id) WHERE (status = ANY (ARRAY['queued'::text, 'running'::text]));
CREATE UNIQUE INDEX workflow_tasks_order_idx ON app.workflow_tasks USING btree (run_id, display_order);
CREATE TRIGGER initialize_event_cursor AFTER INSERT ON app.conversations FOR EACH ROW EXECUTE FUNCTION app.initialize_event_cursor();
CREATE TRIGGER sequence_conversation_event BEFORE INSERT ON app.run_events FOR EACH ROW EXECUTE FUNCTION app.sequence_conversation_event();
CREATE TRIGGER wake_on_queued_run AFTER INSERT OR UPDATE OF status ON app.workflow_runs FOR EACH ROW WHEN ((new.status = 'queued'::text)) EXECUTE FUNCTION app.wake_conversation_stream();
CREATE TRIGGER wake_on_user_message AFTER INSERT ON app.messages FOR EACH ROW WHEN ((new.role = 'user'::text)) EXECUTE FUNCTION app.wake_conversation_stream();
ALTER TABLE ONLY app.auctions
    ADD CONSTRAINT auctions_event_id_auction_events_id_fk FOREIGN KEY (event_id) REFERENCES app.auction_events(id) ON DELETE RESTRICT;
ALTER TABLE ONLY app.consultations
    ADD CONSTRAINT consultations_draft_id_form_drafts_id_fk FOREIGN KEY (draft_id) REFERENCES app.form_drafts(id) ON DELETE RESTRICT;
ALTER TABLE ONLY app.conversation_event_cursors
    ADD CONSTRAINT conversation_event_cursors_conversation_id_conversations_id_fk FOREIGN KEY (conversation_id) REFERENCES app.conversations(id) ON DELETE CASCADE;
ALTER TABLE ONLY app.conversations
    ADD CONSTRAINT conversations_visitor_id_visitors_id_fk FOREIGN KEY (visitor_id) REFERENCES app.visitors(id) ON DELETE CASCADE;
ALTER TABLE ONLY app.form_drafts
    ADD CONSTRAINT form_drafts_conversation_id_conversations_id_fk FOREIGN KEY (conversation_id) REFERENCES app.conversations(id) ON DELETE CASCADE;
ALTER TABLE ONLY app.form_drafts
    ADD CONSTRAINT form_drafts_run_id_workflow_runs_id_fk FOREIGN KEY (run_id) REFERENCES app.workflow_runs(id) ON DELETE CASCADE;
ALTER TABLE ONLY app.idempotency_requests
    ADD CONSTRAINT idempotency_requests_run_id_workflow_runs_id_fk FOREIGN KEY (run_id) REFERENCES app.workflow_runs(id) ON DELETE CASCADE;
ALTER TABLE ONLY app.idempotency_requests
    ADD CONSTRAINT idempotency_requests_visitor_id_visitors_id_fk FOREIGN KEY (visitor_id) REFERENCES app.visitors(id) ON DELETE CASCADE;
ALTER TABLE ONLY app.ingestion_actions
    ADD CONSTRAINT ingestion_actions_item_id_ingestion_items_id_fk FOREIGN KEY (item_id) REFERENCES app.ingestion_items(id);
ALTER TABLE ONLY app.ingestion_files
    ADD CONSTRAINT ingestion_files_item_id_ingestion_items_id_fk FOREIGN KEY (item_id) REFERENCES app.ingestion_items(id);
ALTER TABLE ONLY app.ingestion_files
    ADD CONSTRAINT ingestion_files_release_id_release_versions_id_fk FOREIGN KEY (release_id) REFERENCES app.release_versions(id);
ALTER TABLE ONLY app.ingestion_files
    ADD CONSTRAINT ingestion_files_supersedes_ingestion_items_id_fk FOREIGN KEY (supersedes) REFERENCES app.ingestion_items(id);
ALTER TABLE ONLY app.ingestion_items
    ADD CONSTRAINT ingestion_items_job_id_ingestion_jobs_id_fk FOREIGN KEY (job_id) REFERENCES app.ingestion_jobs(id);
ALTER TABLE ONLY app.ingestion_steps
    ADD CONSTRAINT ingestion_steps_item_id_ingestion_items_id_fk FOREIGN KEY (item_id) REFERENCES app.ingestion_items(id);
ALTER TABLE ONLY app.knowledge_index_refs
    ADD CONSTRAINT knowledge_index_refs_version_id_knowledge_versions_version_id_f FOREIGN KEY (version_id) REFERENCES app.knowledge_versions(version_id);
ALTER TABLE ONLY app.knowledge_versions
    ADD CONSTRAINT knowledge_versions_source_key_knowledge_sources_source_key_fk FOREIGN KEY (source_key) REFERENCES app.knowledge_sources(source_key);
ALTER TABLE ONLY app.messages
    ADD CONSTRAINT messages_conversation_id_conversations_id_fk FOREIGN KEY (conversation_id) REFERENCES app.conversations(id) ON DELETE CASCADE;
ALTER TABLE ONLY app.messages
    ADD CONSTRAINT messages_run_id_workflow_runs_id_fk FOREIGN KEY (run_id) REFERENCES app.workflow_runs(id) ON DELETE SET NULL;
ALTER TABLE ONLY app.release_versions
    ADD CONSTRAINT release_versions_source_key_release_heads_source_key_fk FOREIGN KEY (source_key) REFERENCES app.release_heads(source_key);
ALTER TABLE ONLY app.run_events
    ADD CONSTRAINT run_events_run_id_workflow_runs_id_fk FOREIGN KEY (run_id) REFERENCES app.workflow_runs(id) ON DELETE CASCADE;
ALTER TABLE ONLY app.visitor_sessions
    ADD CONSTRAINT visitor_sessions_visitor_id_visitors_id_fk FOREIGN KEY (visitor_id) REFERENCES app.visitors(id) ON DELETE CASCADE;
ALTER TABLE ONLY app.workflow_runs
    ADD CONSTRAINT workflow_runs_conversation_id_conversations_id_fk FOREIGN KEY (conversation_id) REFERENCES app.conversations(id) ON DELETE CASCADE;
ALTER TABLE ONLY app.workflow_runs
    ADD CONSTRAINT workflow_runs_user_message_id_messages_id_fk FOREIGN KEY (user_message_id) REFERENCES app.messages(id) ON DELETE CASCADE;
ALTER TABLE ONLY app.workflow_tasks
    ADD CONSTRAINT workflow_tasks_run_id_workflow_runs_id_fk FOREIGN KEY (run_id) REFERENCES app.workflow_runs(id) ON DELETE CASCADE;
