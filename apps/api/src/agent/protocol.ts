import { lotSummarySchema, type LotSummary } from './lot-schemas.js';
import { answerSourceSchema, auctionIdSchema, lotIdSchema, lotRefSchema } from '@gard/contracts';
import { z } from 'zod';
import { AgentError } from './errors.js';

export const taskIdSchema = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/);
export const sessionBindingSchema = z.strictObject({
  fromTask: taskIdSchema,
  select: z.literal('sessionScopes'),
  as: z.literal('scope'),
});

export const sessionRefSchema = z
  .strictObject({
    eventId: auctionIdSchema,
    sessionId: auctionIdSchema,
    title: z.string().trim().min(1).max(300),
    sourceUrl: z.url({ protocol: /^https?$/ }).nullable(),
  })
  .refine(({ eventId, sessionId }) =>
    eventId.startsWith('gd-')
      ? /^gd-\d{4}-[a-z]{2}\d{3}$/.test(eventId) && sessionId.startsWith(eventId + '-')
      : sessionId.startsWith('demo-') && sessionId !== eventId,
  );

export type SessionRef = z.infer<typeof sessionRefSchema>;

export const sessionListSchema = z
  .strictObject({
    kind: z.literal('session_list'),
    mode: z.enum(['list', 'recommend', 'detail']),
    ambiguous: z.literal(true).optional(),
    sessions: z.array(sessionRefSchema).max(5),
    lots: z.array(lotSummarySchema).max(5).optional(),
    seedLot: lotRefSchema.optional(),
    total: z.int().nonnegative().nullable(),
  })
  .refine(
    ({ mode, total, sessions, ambiguous, lots, seedLot }) =>
      (!seedLot || lots !== undefined) &&
      (!lots ||
        (new Set(lots.map((l) => l.lotId)).size === lots.length &&
          (ambiguous
            ? !sessions.length
            : lots.every((l) =>
                sessions.some((s) => s.sessionId === l.sessionId && s.eventId === l.eventId),
              ) &&
              sessions.every((s) =>
                lots.some((l) => l.sessionId === s.sessionId && l.eventId === s.eventId),
              )))) &&
      (!ambiguous || (mode === 'list' && (total ?? 0) > 1)) &&
      (mode !== 'detail' || total === 1) &&
      new Set(sessions.map((s) => s.sessionId)).size === sessions.length &&
      (mode === 'recommend'
        ? total === null
        : total !== null &&
          total >= (lots?.length ?? sessions.length) &&
          (total === 0) === ((lots?.length ?? sessions.length) === 0)),
  );

const eventRefSchema = z.strictObject({
  eventId: auctionIdSchema.refine(
    (id) => id.startsWith('demo-') || /^gd-\d{4}-[a-z]{2}\d{3}$/.test(id),
  ),
  title: z.string().trim().min(1).max(300),
  city: z.string().min(1).max(100),
  startsAt: z.iso.datetime({ offset: true }),
  endsAt: z.iso.datetime({ offset: true }),
  sessionCount: z.int().nonnegative(),
  sourceUrl: z.url({ protocol: /^https?$/ }).nullable(),
});
export const eventListSchema = z
  .strictObject({
    kind: z.literal('event_list'),
    events: z.array(eventRefSchema).max(5),
    total: z.int().nonnegative(),
    ambiguous: z.literal(true).optional(),
  })
  .refine(
    ({ events, total, ambiguous }) =>
      total >= events.length &&
      (total === 0) === (events.length === 0) &&
      (!ambiguous || total > 1) &&
      new Set(events.map((e) => e.eventId)).size === events.length,
  );
export type EventList = z.infer<typeof eventListSchema>;
export function eventOutcome(data: EventList) {
  if (!data.total) return 'no_match';
  if (data.ambiguous) return 'need_clarification';
  return data.events.length < data.total ? 'partial' : 'answered';
}

export const policyDataSchema = z.strictObject({
  kind: z.literal('policy'),
  selection: z.enum(['no_match', 'truncated', 'ambiguous']).optional(),
  conflict: z.literal(true).optional(),
  coverage: z
    .array(
      z.strictObject({
        scope: sessionRefSchema,
        lotIds: z.array(lotIdSchema).max(5).optional(),
        missingLotIds: z.array(lotIdSchema).min(1).max(5).optional(),
        lotSources: z
          .array(
            z.strictObject({
              lotId: lotIdSchema,
              eligibilityChannel: z.enum(['online', 'phone']).optional(),
              sourceIds: z.array(z.string().min(1).max(200)).max(10),
            }),
          )
          .max(5)
          .optional(),
        sourceIds: z.array(z.string().min(1).max(200)).max(10),
      }),
    )
    .max(20),
});

export const publicAnswerSchema = z.object({
  answer: z.string().min(1).max(20000),
  sources: z.array(answerSourceSchema).max(50),
  feedback: z.enum(['no_evidence', 'feedback']).optional(),
});
export const domainAnswerSchema = publicAnswerSchema
  .strict()
  .extend({
    schemaVersion: z.literal(2),
    taskId: taskIdSchema,
    outcome: z.enum([
      'answered',
      'no_match',
      'partial',
      'insufficient_evidence',
      'need_clarification',
    ]),
    data: z.discriminatedUnion('kind', [sessionListSchema, policyDataSchema, eventListSchema]),
  })
  .superRefine(({ data, outcome, sources }, ctx) => {
    const invalid = () => ctx.addIssue({ code: 'custom', message: '业务状态与返回字段不一致' });
    if (data.kind === 'session_list') {
      if (outcome !== sessionOutcome(data) || sources.length) invalid();
      return;
    }
    if (data.kind === 'event_list') {
      if (outcome !== eventOutcome(data) || sources.length) invalid();
      return;
    }
    const ids = new Set(sources.map((s) => s.id));
    const covered = data.coverage.filter((c) => c.sourceIds.length);
    if (
      ((data.selection === 'no_match' || data.selection === 'ambiguous') &&
        (data.coverage.length || sources.length)) ||
      (data.conflict && sources.length === 0) ||
      ids.size !== sources.length ||
      (data.selection === 'truncated' && !data.coverage.length) ||
      new Set(data.coverage.map((c) => c.scope.sessionId)).size !== data.coverage.length ||
      data.coverage.some(
        (c) =>
          c.sourceIds.some((id) => !ids.has(id)) ||
          c.missingLotIds?.some((id) => !c.lotIds?.includes(id)) ||
          new Set(c.missingLotIds).size !== (c.missingLotIds?.length ?? 0) ||
          new Set(c.lotSources?.map((v) => v.lotId)).size !== (c.lotSources?.length ?? 0) ||
          c.lotSources?.some(
            (v) =>
              !c.lotIds?.includes(v.lotId) || v.sourceIds.some((id) => !c.sourceIds.includes(id)),
          ),
      ) ||
      outcome !== policyOutcome(data, sources.length)
    )
      invalid();
    if (
      data.coverage.length &&
      sources.some((s) => !covered.some((c) => c.sourceIds.includes(s.id)))
    )
      invalid();
  });

// Keep old rows readable but never silently strip new, malformed protocol fields.
export const taskAnswerSchema = z.union([domainAnswerSchema, publicAnswerSchema.strict()]);
export type DomainAnswer = z.infer<typeof domainAnswerSchema>;
export type AgentAnswer = z.infer<typeof publicAnswerSchema> | DomainAnswer;
export type SessionList = z.infer<typeof sessionListSchema>;
export type PolicyData = z.infer<typeof policyDataSchema>;

export function sessionOutcome(data: SessionList) {
  if (data.ambiguous) return 'need_clarification';
  const count = data.lots?.length ?? data.sessions.length;
  if (!count) return 'no_match';
  return data.total !== null && data.total > count ? 'partial' : 'answered';
}
export function policyOutcome(data: PolicyData, sourceCount: number) {
  if (data.selection === 'ambiguous') return 'need_clarification';
  if (data.selection === 'no_match') return 'no_match';
  if (!sourceCount) return 'insufficient_evidence';
  return data.conflict ||
    data.selection === 'truncated' ||
    data.coverage.some((c) => !c.sourceIds.length || c.missingLotIds?.length)
    ? 'partial'
    : 'answered';
}

type SessionProjection = Pick<SessionList, 'sessions' | 'total' | 'ambiguous' | 'lots'>;
function sessionProjection(value: unknown, fromTask: string): SessionProjection {
  const parsed = domainAnswerSchema.safeParse(value);
  if (parsed.success && parsed.data.taskId === fromTask && parsed.data.data.kind === 'event_list') {
    // An unresolved parent event is never a selection of its first session.
    return {
      sessions: [],
      total: 0,
      ...(parsed.data.data.total > 0 && { ambiguous: true as const }),
    };
  }
  if (
    !parsed.success ||
    parsed.data.taskId !== fromTask ||
    parsed.data.data.kind !== 'session_list'
  )
    throw new AgentError('INVALID_PLAN', '拍场依赖缺少经核验的范围。');
  return parsed.data.data;
}

// Use exactly the same projection when retrieving evidence and when accepting
// the worker result. An unresolved event cannot silently select a child session.
type Binding = z.infer<typeof sessionBindingSchema>;
export function projectSessionScopes(bindings: Binding[], resultFor: (id: string) => unknown) {
  const unique = new Map<string, SessionRef>();
  const lots = new Map<string, LotSummary>();
  let truncated = false;
  let ambiguous = false;
  for (const { fromTask } of bindings) {
    const list = sessionProjection(resultFor(fromTask), fromTask);
    if (list.ambiguous) {
      ambiguous = true;
      continue;
    }
    if (list.total !== null && list.total > (list.lots?.length ?? list.sessions.length))
      truncated = true;
    for (const session of list.sessions) unique.set(session.sessionId, session);
    for (const lot of list.lots ?? []) {
      const prior = lots.get(lot.lotId);
      if (prior && (prior.recordVersion !== lot.recordVersion || prior.sessionId !== lot.sessionId))
        throw new AgentError('INVALID_PLAN', '依赖拍品版本或归属冲突。');
      lots.set(lot.lotId, lot);
    }
  }
  return { ambiguous, sessions: [...unique.values()], lots: [...lots.values()], truncated };
}

export function matchesPolicyScopes(
  data: PolicyData,
  bindings: Binding[],
  resultFor: (id: string) => unknown,
) {
  const { coverage, selection } = data;
  if (!bindings.length) return !selection && !coverage.length;
  const { ambiguous, sessions, lots, truncated } = projectSessionScopes(bindings, resultFor);
  if (ambiguous) return selection === 'ambiguous';
  if (!sessions.length) return selection === 'no_match';
  // A budget or answer-length cut may only remove a suffix, and must be explicit.
  if (truncated || coverage.length < sessions.length) {
    if (selection !== 'truncated') return false;
  } else if (selection) return false;
  return coverage.every(({ scope, lotIds }, index) => {
    if (lotIds) {
      const available = lots.filter((l) => l.sessionId === scope.sessionId).map((l) => l.lotId);
      if (
        available.length !== lotIds.length ||
        new Set(lotIds).size !== available.length ||
        lotIds.some((id) => !available.includes(id))
      )
        return false;
    }
    const expected = sessions[index];
    return (
      expected &&
      expected.sessionId === scope.sessionId &&
      expected.eventId === scope.eventId &&
      expected.title === scope.title &&
      expected.sourceUrl === scope.sourceUrl
    );
  });
}
