"""HTTP requests, response envelopes and the two independent SSE cursor domains."""

from typing import Literal

from pydantic import Field, model_validator

from .common import (
    AuctionId,
    HttpUrl,
    Instant,
    Nonnegative,
    OptionalField,
    Positive,
    TaskId,
    TrueFlag,
    Uuid,
    WireModel,
    query_number,
    text,
)


class ErrorDetail(WireModel):
    code: str
    message: str


class ApiError(WireModel):
    error: ErrorDetail


class LiveHealth(WireModel):
    status: Literal["ok"]
    service: Literal["gard-api"]


Readiness = Literal["ok", "missing", "invalid", "unavailable", "not_checked"]


class ReadinessChecks(WireModel):
    database: Readiness
    database_schema: Readiness
    checkpoint_database: Readiness
    checkpoint_schema: Readiness
    session_config: Readiness
    model_settings: Readiness = Field(alias="modelConfig")


class ReadyHealth(WireModel):
    status: Literal["ready", "not_ready"]
    service: Literal["gard-api"]
    checks: ReadinessChecks


class VisitorSession(WireModel):
    expires_at: Instant


class VisitorSessionResponse(WireModel):
    data: VisitorSession


class CreateConversation(WireModel):
    client_conversation_id: Uuid
    title: text(100, trim=True) = "新会话"


class Conversation(WireModel):
    id: Uuid
    title: str
    created_at: Instant
    updated_at: Instant
    message_count: Nonnegative


class ConversationListQuery(WireModel):
    page: query_number(1, 10000) = 1
    page_size: query_number(1, 50) = 20


class ConversationListResponse(WireModel):
    data: list[Conversation]
    total: Nonnegative
    page: Positive
    page_size: Positive


class ConversationDetailResponse(WireModel):
    data: Conversation


class CreateConversationResponse(ConversationDetailResponse):
    duplicate: bool


class SendMessage(WireModel):
    client_message_id: Uuid
    content: text(4000, trim=True)


class AnswerSource(WireModel):
    id: text(200)
    document_id: text(200)
    title: text(300, 0)
    url: HttpUrl | None
    version: text(100, 0)
    excerpt: text(2000, 0)


class ConversationMessage(WireModel):
    id: Uuid
    conversation_id: Uuid
    client_message_id: Uuid | None
    role: Literal["user", "assistant", "system"]
    content: str
    sequence: Positive
    created_at: Instant
    run_id: Uuid | None = None
    is_final_answer: OptionalField[bool] = None
    sources: list[AnswerSource] = Field(default_factory=list, max_length=50)


class MessageListQuery(WireModel):
    before_sequence: OptionalField[query_number(1, 2147483647)] = None
    limit: query_number(1, 50) = 30


class MessageListResponse(WireModel):
    data: list[ConversationMessage]
    next_before_sequence: Positive | None
    has_more: bool


class SendMessageResponse(WireModel):
    data: ConversationMessage
    duplicate: bool
    processing: Literal["not_configured", "queued", "clarified"]
    run_id: Uuid | None = None


class RetryableTask(WireModel):
    task_id: str
    question: str


class WorkflowRun(WireModel):
    id: Uuid
    conversation_id: Uuid
    user_message_id: Uuid
    status: Literal["queued", "running", "waiting_input", "completed", "failed", "cancelled"]
    created_at: Instant
    updated_at: Instant
    response_deadline_at: Instant | None = None
    error_code: str | None
    error_message: str | None
    last_event_sequence: Nonnegative
    interrupt_id: str | None = None
    form_draft_id: Uuid | None = None
    retryable_question: OptionalField[bool] = None
    retryable_tasks: OptionalField[list[RetryableTask]] = None
    retryable_form: OptionalField[bool] = None
    form_resume_message_id: Uuid | None = None


class WorkflowRunResponse(WireModel):
    data: WorkflowRun


class ResumeRunResponse(WorkflowRunResponse):
    duplicate: bool


class RunEventsQuery(WireModel):
    after: query_number(0, 2147483647) = 0


class RunEvent(WireModel):
    id: Uuid
    run_id: Uuid
    seq: Positive
    type: Literal[
        "run.started",
        "plan.ready",
        "task.started",
        "task.completed",
        "answer.preview",
        "answer.preview.feedback",
        "answer.preview.no_evidence",
        "answer.delta",
        "answer.no_evidence",
        "answer.feedback",
        "source",
        "run.completed",
        "run.failed",
        "run.cancelled",
        "form.updated",
        "run.waiting_input",
    ]
    message: text(20000, 0) | None
    task_id: text(80, 0) | None
    created_at: Instant


class ConversationEvent(RunEvent):
    conversation_seq: Positive
    user_message_id: Uuid


class WorkflowRunsResponse(WireModel):
    data: list[WorkflowRun]
    event_cursor: Nonnegative
    previews: list[RunEvent]


class ClarificationTarget(WireModel):
    run_id: Uuid
    task_id: TaskId
    version: Positive


class Choice(WireModel):
    id: Uuid
    label: text(800)


class Clarification(ClarificationTarget):
    question: text(2000)
    expires_at: Instant
    choices: list[Choice] = Field(min_length=1, max_length=20)


class ClarificationChoiceRequest(ClarificationTarget):
    choice_id: Uuid


class ClarificationListResponse(WireModel):
    data: list[Clarification]


class ClarificationChoiceResponse(WireModel):
    run_id: Uuid


FieldName = Literal["name", "contact", "auctionSessionId", "question", "consent"]
Name = text(80, trim=True)
Contact = text(120, 3, trim=True)
Question = text(2000, trim=True)


class ConsultationFields(WireModel):
    name: Name | None
    contact: Contact | None
    auction_session_id: AuctionId | None
    question: Question | None
    consent: bool | None


class ConsultationPatch(WireModel):
    name: Name | None = None
    contact: Contact | None = None
    auction_session_id: AuctionId | None = None
    question: Question | None = None
    consent: bool | None = None


class ConsultationReceipt(WireModel):
    id: Uuid
    draft_id: Uuid
    reference: str
    submitted_at: Instant
    is_demo: TrueFlag


class FormDraft(WireModel):
    id: Uuid
    run_id: Uuid
    conversation_id: Uuid
    fields: ConsultationFields
    version: Positive
    confirmed_version: Positive | None
    status: Literal["collecting", "ready", "submitted", "cancelled"]
    missing: list[FieldName]
    receipt: ConsultationReceipt | None
    updated_at: Instant


class FormDraftResponse(WireModel):
    data: FormDraft


ResumeText = text(4000, trim=True)


class ResumeForm(WireModel):
    request_id: Uuid
    interrupt_id: text(200)
    expected_version: Positive
    action: Literal["update", "confirm"]
    text: OptionalField[ResumeText] = None
    fields: OptionalField[ConsultationPatch] = None
    confirmed: OptionalField[TrueFlag] = None

    @model_validator(mode="after")
    def validate_action(self):
        if self.action == "confirm":
            if self.confirmed is not True or self.fields is not None or self.text is not None:
                raise ValueError("Confirmation requires only explicit consent to submit")
        elif self.confirmed is not None or not (
            self.text or (self.fields and self.fields.model_fields_set)
        ):
            raise ValueError("An update requires text or a nonempty patch without confirmation")
        return self
