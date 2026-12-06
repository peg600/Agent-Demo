import { randomUUID } from 'node:crypto';
import type {
  AuctionSession,
  AuctionSessionsQuery,
  ConsultationFields,
  ConsultationPatch,
  ConsultationReceipt,
  FormDraft,
} from '@gard/contracts';
import type { AuctionRepository } from '../../src/repositories/auction-repository.js';
import type { KnowledgeChunk, KnowledgeRetriever } from '../../src/adapters/ragflow.js';
import type { FormRuntime } from '../../src/agent/ports.js';
import type { ChunkFixture } from './types.js';

export function fixtureRetriever(chunks: ChunkFixture[]): KnowledgeRetriever {
  return {
    async retrieve() {
      return chunks.map((chunk): KnowledgeChunk => ({ ...chunk }));
    },
  };
}

export function fixtureAuctions(sessions: AuctionSession[]): AuctionRepository {
  const byStart = (a: AuctionSession, b: AuctionSession) =>
    Date.parse(a.startsAt) - Date.parse(b.startsAt);
  const sorted = [...sessions].sort((a, b) => byStart(a, b) || a.id.localeCompare(b.id));
  return {
    async listEvents() {
      return { data: [], total: 0, isDemo: true };
    },
    async eventDetail() {
      return null;
    },
    async listSessions(query: AuctionSessionsQuery, now: Date) {
      const filtered = sorted.filter((session) => matches(session, query, now));
      if (query.sort === 'startDesc')
        filtered.sort((a, b) => byStart(b, a) || a.id.localeCompare(b.id));
      const start = (query.page - 1) * query.pageSize;
      return {
        data: filtered.slice(start, start + query.pageSize),
        total: filtered.length,
        isDemo: true,
      };
    },
    async sessionDetail() {
      return null;
    },
    async recommendations(query) {
      const data = sorted
        .filter((session) => !query.city || session.city === query.city)
        .filter((session) => !query.category || session.category === query.category)
        .filter((session) => !query.subject || session.subjects.includes(query.subject))
        .slice(0, query.limit)
        .map((session) => ({ session, reasons: ['本地演示推荐'] }));
      return { data, isDemo: true };
    },
    async close() {},
  };
}

function matches(session: AuctionSession, query: AuctionSessionsQuery, now: Date): boolean {
  if (query.q) {
    const haystack = `${session.title} ${session.eventTitle} ${session.description}`;
    if (!haystack.includes(query.q)) return false;
  }
  if (query.city && session.city !== query.city) return false;
  if (query.category && session.category !== query.category) return false;
  if (query.subject && !session.subjects.includes(query.subject)) return false;
  if (query.status && statusOf(session, now) !== query.status) return false;
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(
    new Date(session.startsAt),
  );
  if (query.dateFrom && day < query.dateFrom) return false;
  if (query.dateTo && day > query.dateTo) return false;
  if (query.endedBy) {
    const nextMidnight = Date.parse(`${query.endedBy}T00:00:00+08:00`) + 86_400_000;
    if (Date.parse(session.endsAt) >= nextMidnight) return false;
  }
  return true;
}

function statusOf(session: AuctionSession, now: Date): 'upcoming' | 'ongoing' | 'ended' {
  const starts = Date.parse(session.startsAt);
  const ends = Date.parse(session.endsAt);
  if (now.getTime() < starts) return 'upcoming';
  return now.getTime() >= ends ? 'ended' : 'ongoing';
}

type MemoryForms = { runtime: FormRuntime; current(): FormDraft | null; submissionCount(): number };

/**
 * In-memory stand-in for the PostgreSQL form repository. It mirrors the observable
 * contract (draft versions, missing fields, receipt) without touching the database.
 */
export function createMemoryForms(runId: string, conversationId: string): MemoryForms {
  const draftId = randomUUID();
  const fields: ConsultationFields = {
    name: null,
    contact: null,
    auctionSessionId: null,
    question: null,
    consent: null,
  };
  let version = 0;
  let confirmedVersion: number | null = null;
  let status: FormDraft['status'] = 'collecting';
  let receipt: ConsultationReceipt | null = null;
  let submissionCount = 0;
  let updatedAt = new Date().toISOString();
  let created = false;

  const fail = (code: string): never => {
    const error = new Error(code) as Error & { code: string };
    error.code = code;
    throw error;
  };

  const missing = (): FormDraft['missing'] =>
    (['name', 'contact', 'auctionSessionId', 'question', 'consent'] as const).filter((key) =>
      key === 'consent' ? fields.consent !== true : !fields[key],
    );

  const snapshot = (): FormDraft => ({
    id: draftId,
    runId,
    conversationId,
    fields: { ...fields },
    version: Math.max(version, 1),
    confirmedVersion,
    status,
    missing: missing(),
    receipt,
    updatedAt,
  });

  const apply = (patch: ConsultationPatch) => {
    if (patch.name !== undefined) fields.name = patch.name;
    if (patch.contact !== undefined) fields.contact = patch.contact;
    if (patch.auctionSessionId !== undefined) fields.auctionSessionId = patch.auctionSessionId;
    if (patch.question !== undefined) fields.question = patch.question;
    if (patch.consent !== undefined) fields.consent = patch.consent;
  };

  const runtime: FormRuntime = {
    async ensure(candidate) {
      if (created) return snapshot();
      created = true;
      version = 1;
      apply(candidate);
      status = missing().length ? 'collecting' : 'ready';
      updatedAt = new Date().toISOString();
      return snapshot();
    },
    async read() {
      if (!created) fail('FORM_NOT_FOUND');
      return snapshot();
    },
    async update(_requestId, expectedVersion, patch) {
      if (!created) fail('FORM_NOT_FOUND');
      if (version !== expectedVersion) fail('FORM_VERSION_CONFLICT');
      apply(patch);
      version += 1;
      status = missing().length ? 'collecting' : 'ready';
      confirmedVersion = null;
      updatedAt = new Date().toISOString();
      return snapshot();
    },
    async submit(_requestId, expectedVersion) {
      if (!created) fail('FORM_NOT_FOUND');
      if (receipt) return receipt;
      if (version !== expectedVersion) fail('FORM_VERSION_CONFLICT');
      if (status !== 'ready' || missing().length) fail('FORM_VALIDATION');
      receipt = {
        id: randomUUID(),
        draftId,
        reference: `DEMO-${randomUUID()}`,
        submittedAt: new Date().toISOString(),
        isDemo: true,
      };
      status = 'submitted';
      submissionCount++;
      confirmedVersion = version;
      updatedAt = new Date().toISOString();
      return receipt;
    },
  };

  return {
    runtime,
    current: () => (created ? snapshot() : null),
    submissionCount: () => submissionCount,
  };
}
