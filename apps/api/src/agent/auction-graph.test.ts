import { MemorySaver } from '@langchain/langgraph';
import { describe, it, expect, vi } from 'vitest';
import type { z } from 'zod';
import { fixtureAuctions, createMemoryForms } from '../../evals/lib/fixtures.js';
import { guardianAutumnCatalogue } from '../db/seeds/guardian.js';
import { createCheckpointedEngine } from './engine.js';
import { planFormTasks, consultationIntent, orderedFormTasks, type FormTask } from './planner.js';
import { randomUUID } from 'node:crypto';

const { event, sessions } = guardianAutumnCatalogue();
const catalogue = sessions
  .filter((s) => s.category === 'painting')
  .map((s) => ({
    ...s,
    city: event.city,
    eventTitle: event.title,
    venue: event.venue,
    status: 'ended' as const,
  }));
const parent = { ...event, sessionCount: sessions.length, status: 'ended' as const };
const hit = catalogue.find((s) => s.id.endsWith('-024'))!;
const signal = new AbortController().signal;
const args = {
  q: '珍品之夜•近现代',
  eventQuery: '2026年秋季拍卖会',
  intent: 'session_detail' as const,
  city: '北京',
  category: 'painting' as const,
  status: null,
  dateFrom: null,
  dateTo: null,
  recommend: false,
};
const a: FormTask = {
  type: 'auction',
  taskId: 'A',
  question: '定位目标拍场',
  dependsOn: [],
  arguments: args,
  visibility: 'internal',
};
const empty = { ...args, q: null, city: null, category: null, eventQuery: null, intent: null };
const b: FormTask = {
  ...a,
  taskId: 'B',
  type: 'knowledge',
  visibility: 'user',
  question: '该专场的保证金是多少？',
  arguments: empty,
  dependsOn: ['A'],
};
const c: FormTask = {
  ...b,
  taskId: 'C',
  type: 'consultation',
  question: '预约核对保证金',
  dependsOn: ['B'],
};
const input = {
  runId: randomUUID(),
  conversationId: randomUUID(),
  graphVersion: 'agent-v2' as const,
  input: '大观专场的保证金是多少？如果资料没写清，帮我预约咨询',
  history: [],
};
function propose(tasks: FormTask[]) {
  return {
    async generate<T>(name: string, schema: z.ZodType<T>) {
      if (name === 'customer_plan_v2') return schema.parse({ tasks });
      if (name === 'consultation_fields')
        return schema.parse({ auctionSessionId: 'demo-unrelated' });
      throw new Error('Unexpected model operation ' + name);
    },
  };
}
function fixture() {
  const auctions = fixtureAuctions(catalogue);
  const events = vi
    .spyOn(auctions, 'listEvents')
    .mockResolvedValue({ data: [parent], isDemo: false, total: 1 });
  const detail = vi
    .spyOn(auctions, 'sessionDetail')
    .mockResolvedValue({ data: hit, event: parent });
  const list = vi.spyOn(auctions, 'listSessions');
  const retrieve = vi.fn(async () => []);
  const model = propose([a, b, c]);
  const generate = vi.spyOn(model, 'generate');
  const reserve = vi.fn<(kind: 'tool' | 'model') => Promise<boolean>>(async () => true);
  const engine = createCheckpointedEngine({
    model,
    auctions,
    checkpointer: new MemorySaver(),
    retriever: { retrieve },
  });
  const options = {
    signal,
    runtime: { owner: { kind: 'chat' as const, runId: 'r', taskId: 'A' }, reserve },
  };
  const query = (patch: Partial<FormTask['arguments']> = {}) =>
    engine.executeTask({ ...a, schemaVersion: 2, arguments: { ...args, ...patch } }, [], options);
  return { query, events, detail, list, engine, retrieve, generate, reserve };
}

describe('auction graph', () => {
  it('keeps event, category and Beijing date constraints on every page and reports out-of-range pages', async () => {
    const f = fixture();
    const filters = {
      intent: 'sessions' as const,
      q: null,
      dateFrom: '2026-11-01',
      dateTo: '2026-12-31',
      endedBy: '2026-12-31',
      recommend: true,
    };
    const more = catalogue.slice(0, 2).map((s, i) => ({ ...s, id: 'gd-2026-cn006-008-10' + i }));
    f.list
      .mockResolvedValueOnce({ data: catalogue, total: 7, isDemo: false })
      .mockResolvedValueOnce({ data: more, total: 7, isDemo: false })
      .mockResolvedValueOnce({ data: [], total: 7, isDemo: false });
    const first = await f.query({ ...filters, page: 1 });
    const second = await f.query({ ...filters, page: 2 });
    const past = await f.query({ ...filters, page: 3 });
    expect(first.answer).toContain('共 7 个匹配专场，第 1/2 页');
    expect(second.answer).toContain('第 6 至 7 个');
    expect(past.answer).toContain('第 3 页没有结果');
    expect(second).toMatchObject({
      data: { total: 7, sessions: more.map((s) => ({ sessionId: s.id })) },
    });
    for (const [i, [q]] of f.list.mock.calls.entries()) {
      expect(q).toMatchObject({
        page: i + 1,
        pageSize: 5,
        eventId: event.id,
        category: 'painting',
        city: '北京',
        dateFrom: filters.dateFrom,
        dateTo: filters.dateTo,
        endedBy: filters.endedBy,
      });
    }
  });
  it('uses three metered catalogue calls, without another model decision, and preserves identifiers', async () => {
    const f = fixture();
    const answer = await f.query();
    expect(f.events.mock.calls[0]?.[0]).toMatchObject({ city: '北京', q: args.eventQuery });
    expect(f.list.mock.calls[0]?.[0]).toMatchObject({
      q: args.q,
      eventId: event.id,
      category: 'painting',
    });
    expect(f.detail.mock.calls[0]?.[0]).toBe(hit.id);
    expect(answer).toMatchObject({
      outcome: 'answered',
      data: { mode: 'detail', sessions: [{ sessionId: hit.id, eventId: event.id }] },
    });
    expect(answer.answer).toContain(event.address);
    expect(answer.answer).toContain(hit.hall);
    expect(f.reserve.mock.calls).toEqual([['tool'], ['tool'], ['tool']]);
    expect(f.generate).not.toHaveBeenCalled();
  });
  it('returns a typed event list and asks for clarification on ambiguous parents without broadening filters', async () => {
    const f = fixture();
    expect(await f.query({ intent: 'events', q: null, category: null })).toMatchObject({
      data: { kind: 'event_list', events: [{ eventId: event.id }] },
    });
    f.events.mockResolvedValueOnce({
      total: 2,
      data: [parent, { ...parent, id: 'gd-2025-cn006' }],
      isDemo: false,
    });
    const answer = await f.query();
    expect(answer).toMatchObject({ outcome: 'need_clarification' });
    const policy = await f.engine.executeTask(
      {
        ...b,
        schemaVersion: 2,
        bindings: [{ fromTask: 'A', select: 'sessionScopes', as: 'scope' }],
      },
      [{ ...answer, taskId: 'A', question: a.question }],
      { signal },
    );
    expect(policy).toMatchObject({ outcome: 'need_clarification', sources: [] });
    expect(f.list).not.toHaveBeenCalled();
    expect(f.retrieve).not.toHaveBeenCalled();
    f.events.mockResolvedValueOnce({ total: 0, data: [], isDemo: false });
    expect(await f.query()).toMatchObject({ outcome: 'no_match' });
    expect(f.list).not.toHaveBeenCalled();
  });
  it('never treats a recommendation as a unique detail even if the planner sets both flags', async () => {
    const f = fixture();
    await expect(f.query({ q: null, recommend: true, eventQuery: null })).rejects.toMatchObject({
      code: 'INVALID_PLAN',
    });
    expect(f.reserve).not.toHaveBeenCalled();
    expect(f.detail).not.toHaveBeenCalled();
  });
  it('never chooses the first session or treats a disappeared detail as absence of evidence', async () => {
    const f = fixture();
    expect(await f.query({ q: null })).toMatchObject({ outcome: 'need_clarification' });
    expect(f.detail).not.toHaveBeenCalled();
    f.detail.mockResolvedValueOnce(null);
    await expect(f.query()).rejects.toMatchObject({ code: 'CATALOGUE_CHANGED', retryable: true });
    f.detail.mockResolvedValueOnce({ data: hit, event: { ...parent, id: 'gd-2025-cn006' } });
    await expect(f.query()).rejects.toMatchObject({ code: 'CATALOGUE_CHANGED' });
    f.list.mockRejectedValueOnce(new Error('catalogue offline'));
    await expect(f.query()).rejects.toThrow('catalogue offline');
  });
});

describe('conditional consultation', () => {
  it.each([
    '资料不足时请帮我预约咨询',
    '未查到就帮我预约',
    '如果不明确就帮我预约',
    '查不到就帮我预约',
  ])('preserves absence condition in %s', (text) => {
    expect(consultationIntent(text)).toBe('missing_evidence');
  });
  it.each([
    '我不预约',
    '预约需要准备哪些材料？',
    '查不到也不要预约',
    '预约流程是什么？',
    '如果低于1000元帮我预约',
    '查到保证金低于5万再帮我预约',
    '有空就帮我预约',
    '帮我预约后如何取消？',
    '查询专场信息',
  ])('denies unintended forms for %s', (text) => {
    expect(consultationIntent(text)).toBe('none');
  });
  it('allows only a direct, corresponding scope and hides no standalone query', async () => {
    const tasks = await planFormTasks(propose([a, b, c]), input, signal, 5);
    const conditional = tasks.find((t) => t.taskId === 'C')!;
    expect(conditional).toMatchObject({
      runWhen: { task: 'B', outcomes: ['insufficient_evidence'] },
      dependsOn: ['B', 'A'],
    });
    expect(() => orderedFormTasks({ tasks: [{ ...a, schemaVersion: 2 }] })).toThrow();
    expect(() =>
      orderedFormTasks({
        tasks: [
          ...tasks.slice(0, 2),
          { ...a, taskId: 'D', visibility: 'user', schemaVersion: 2 },
          { ...conditional, dependsOn: ['D', 'B'] },
        ],
      }),
    ).toThrow();
    expect(() =>
      orderedFormTasks({
        tasks: [
          ...tasks.slice(0, 2),
          { ...conditional, runWhen: { task: 'B', outcomes: ['answered'] } },
        ],
      }),
    ).toThrow();
    const cross = await planFormTasks(
      propose(
        [
          a,
          { ...b, dependsOn: [], question: '保证金是多少？' },
          { ...a, taskId: 'D' },
          { ...b, taskId: 'E', dependsOn: ['D'], question: '乙专场佣金是多少？' },
        ].map((t) => ({ ...t, visibility: 'user' })),
      ),
      { ...input, input: '甲专场的保证金是多少？乙专场的佣金是多少？' },
      signal,
      5,
    );
    expect(cross).toMatchObject([{ type: 'clarify' }]);
  });
  it('starts the form only for a confirmed lack of evidence, without copying a model-supplied session', async () => {
    const f = fixture();
    const forms = createMemoryForms(input.runId, input.conversationId);
    const waiting = await f.engine.execute(input, {
      signal,
      forms: forms.runtime,
      emit: async () => {},
    });
    expect(waiting).toHaveProperty('waiting');
    expect(forms.current()?.fields.auctionSessionId).toBe(hit.id);
    expect(forms.current()?.fields.consent).not.toBe(true);
    expect(JSON.stringify(waiting)).not.toContain(hit.hall);
  });
  it('keeps a catalogue failure out of the consultation branch in the serial graph', async () => {
    const f = fixture();
    f.events.mockRejectedValue(new Error('offline'));
    const forms = createMemoryForms(input.runId, input.conversationId);
    const result = await f.engine.execute(input, {
      signal,
      forms: forms.runtime,
      emit: async () => {},
    });
    expect(result).toMatchObject({ answer: expect.stringContaining('暂不可用') });
    expect(forms.current()).toBeFalsy();
    expect(f.retrieve).not.toHaveBeenCalled();
  });
});
