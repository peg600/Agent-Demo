import { randomUUID } from 'node:crypto';
import { MemorySaver } from '@langchain/langgraph';
import { describe, expect, it, vi } from 'vitest';
import type {
  ConsultationFields,
  ConsultationPatch,
  FormDraft,
  ResumeFormInput,
} from '@gard/contracts';
import type { StructuredModel } from '../adapters/deepseek.js';
import type { AuctionRepository } from '../repositories/auction-repository.js';
import { ConversationError } from '../repositories/conversation-repository.js';
import { createCheckpointedEngine } from './engine.js';
import { orderedFormTasks, type FormTask } from './form-planner.js';
import { extractFormFields } from '../tools/form-fields.js';
import { TaskPlanDispatched, type AgentWaiting, type FormRuntime, type RunInput } from './ports.js';

const args = {
  q: null,
  city: null,
  category: null,
  status: null,
  dateFrom: null,
  dateTo: null,
  recommend: false,
};
const task = {
  taskId: 'form',
  type: 'consultation',
  dependsOn: [],
  question: '预约咨询',
  arguments: args,
};
const empty = { name: null, contact: null, auctionSessionId: null, question: null, consent: null };
const fields: ConsultationFields = {
  name: '演示客户',
  contact: 'demo@example.test',
  auctionSessionId: 'demo-example',
  question: '演示咨询',
  consent: true,
};
const copy = <T>(value: T): T => structuredClone(value);
function fixture() {
  const input: RunInput = {
    runId: randomUUID(),
    conversationId: randomUUID(),
    input: '想预约咨询',
    history: [],
    graphVersion: 'agent-v2',
  };
  const draft: FormDraft = {
    id: randomUUID(),
    runId: input.runId,
    conversationId: input.conversationId,
    fields: copy(empty),
    version: 1,
    confirmedVersion: null,
    status: 'collecting',
    missing: ['name', 'contact', 'auctionSessionId', 'question', 'consent'],
    receipt: null,
    updatedAt: new Date().toISOString(),
  };
  const applied = new Map<string, FormDraft>();
  const refresh = () => {
    draft.missing = (Object.keys(empty) as (keyof ConsultationFields)[]).filter(
      (key) => !draft.fields[key],
    );
    draft.status = draft.missing.length ? 'collecting' : 'ready';
  };
  const forms: FormRuntime = {
    ensure: vi.fn(async () => copy(draft)),
    read: vi.fn(async () => copy(draft)),
    update: vi.fn(async (id, version, patch) => {
      if (applied.has(id)) return copy(applied.get(id)!);
      if (version !== draft.version)
        throw new ConversationError(409, 'FORM_VERSION_CONFLICT', 'stale');
      if (patch.contact === 'invalid')
        throw new ConversationError(422, 'FORM_INVALID_CONTACT', 'invalid');
      draft.fields = { ...draft.fields, ...patch };
      draft.version++;
      draft.confirmedVersion = null;
      refresh();
      applied.set(id, copy(draft));
      return copy(draft);
    }),
    submit: vi.fn(async (_id, version) => {
      if (draft.receipt) return copy(draft.receipt);
      if (version !== draft.version || draft.missing.length || !draft.fields.consent)
        throw new ConversationError(422, 'FORM_VALIDATION', 'incomplete');
      draft.receipt = {
        id: randomUUID(),
        draftId: draft.id,
        reference: 'DEMO-RECEIPT',
        submittedAt: new Date().toISOString(),
        isDemo: true,
      };
      draft.status = 'submitted';
      draft.confirmedVersion = version;
      return copy(draft.receipt);
    }),
  };
  const model: StructuredModel = {
    generate: vi.fn(async (_name, schema) =>
      schema.parse(
        _name === 'customer_plan_v2'
          ? { tasks: [task] }
          : { name: null, contact: null, auctionSessionId: null, question: null },
      ),
    ),
  };
  const engine = createCheckpointedEngine({
    model,
    retriever: { retrieve: vi.fn() },
    auctions: {} as AuctionRepository,
    checkpointer: new MemorySaver(),
  });
  const execute = (resume?: ResumeFormInput) =>
    engine.execute(
      { ...input, ...(resume ? { resume } : {}) },
      { forms, signal: new AbortController().signal, emit: async () => {} },
    );
  const update = (wait: AgentWaiting, patch: ConsultationPatch): ResumeFormInput => ({
    requestId: randomUUID(),
    interruptId: wait.waiting.interruptId,
    expectedVersion: wait.waiting.draftVersion,
    action: 'update',
    fields: patch,
  });
  const confirm = (wait: AgentWaiting): ResumeFormInput => ({
    requestId: randomUUID(),
    interruptId: wait.waiting.interruptId,
    expectedVersion: wait.waiting.draftVersion,
    action: 'confirm',
    confirmed: true,
  });
  return { input, engine, forms, model, execute, update, confirm, getDraft: () => copy(draft) };
}
function waiting(value: Awaited<ReturnType<ReturnType<typeof fixture>['execute']>>): AgentWaiting {
  if (!('waiting' in value)) throw new Error('expected native interrupt');
  return value;
}
describe('agent-v2 form interrupts with real LangGraph MemorySaver', () => {
  it('dispatches the original reply order once before running tools, including a consultation', async () => {
    const f = fixture();
    const first: FormTask = { ...task, type: 'consultation', dependsOn: ['catalogue'] };
    const second: FormTask = { ...task, taskId: 'catalogue', type: 'auction' };
    vi.mocked(f.model.generate).mockImplementation(async (_name, schema) =>
      schema.parse({ tasks: [first, second] }),
    );
    const dispatchTasks = vi
      .fn<(tasks: FormTask[]) => Promise<void>>()
      .mockResolvedValue(undefined);
    const emit = vi.fn(async () => {});
    await expect(
      f.engine.execute(f.input, {
        signal: new AbortController().signal,
        emit,
        forms: f.forms,
        dispatchTasks,
      }),
    ).rejects.toBeInstanceOf(TaskPlanDispatched);
    expect(dispatchTasks).toHaveBeenCalledExactlyOnceWith(
      [first, second].map((t) => ({ ...t, schemaVersion: 2 })),
    );
    expect(emit).not.toHaveBeenCalled();
    expect(f.model.generate).toHaveBeenCalledOnce();
    expect(f.forms.ensure).not.toHaveBeenCalled();
  });

  it('resumes a claimed consultation at its own checkpoint without replanning or republishing earlier results', async () => {
    const f = fixture();
    const input = { ...f.input, checkpointId: randomUUID() };
    const item: FormTask = { ...task, type: 'consultation', dependsOn: ['catalogue'] };
    const dependencies = [
      { taskId: 'catalogue', question: '北京拍场', answer: '前项已经发布', sources: [] },
    ];
    const options = {
      forms: f.forms,
      signal: new AbortController().signal,
      emit: vi.fn(async () => {}),
    };
    const run = (resume?: ResumeFormInput) =>
      f.engine.executeConsultation(
        { ...input, ...(resume && { resume }) },
        item,
        dependencies,
        options,
      );
    const first = waiting(await run());
    expect(first.waiting.prompt).not.toContain(dependencies[0]!.answer);
    expect(vi.mocked(f.model.generate).mock.calls[0]?.[3]).toMatchObject({
      context: { dependencies },
    });
    expect(waiting(await run())).toEqual(first);
    const updated = waiting(await run(f.update(first, fields)));
    const receipt = await run(f.confirm(updated));
    expect(receipt).toMatchObject({ answer: expect.stringContaining('DEMO-RECEIPT') });
    expect(receipt).toMatchObject({ answer: expect.not.stringContaining(dependencies[0]!.answer) });
    expect(f.forms.ensure).toHaveBeenCalledOnce();
    expect(f.forms.submit).toHaveBeenCalledOnce();
    expect(vi.mocked(f.model.generate).mock.calls.map(([name]) => name)).toEqual([
      'consultation_fields',
    ]);
    expect(options.emit).not.toHaveBeenCalled();
  });

  it('restricts a read-only run even when the planner requests a consultation and forms are available', async () => {
    const { input, engine, forms, model } = fixture();
    vi.mocked(model.generate).mockImplementation(async (_name, schema) =>
      schema.parse({ tasks: [task] }),
    );
    const result = await engine.execute(
      { ...input, executionMode: 'read_only' },
      {
        forms,
        signal: new AbortController().signal,
        emit: async () => {},
      },
    );
    expect(result).toMatchObject({ feedback: 'feedback' });
    expect(vi.mocked(model.generate).mock.calls.map(([name]) => name)).toEqual([
      'customer_plan',
      'customer_plan',
    ]);
    expect(forms.ensure).not.toHaveBeenCalled();
  });

  it('rejects a read-only caller trying to reuse a standard form checkpoint or submit its interrupt', async () => {
    const { input, engine, forms, execute, confirm } = fixture();
    const draft = waiting(await execute());
    const options = { forms, signal: new AbortController().signal, emit: async () => {} };
    const readOnly = { ...input, executionMode: 'read_only' as const };
    await expect(engine.execute(readOnly, options)).rejects.toMatchObject({
      code: 'CHECKPOINT_INVALID',
    });
    await expect(
      engine.execute({ ...readOnly, resume: confirm(draft) }, options),
    ).rejects.toMatchObject({ code: 'INVALID_RESUME' });
    expect(forms.submit).not.toHaveBeenCalled();
  });
  it('discards identity copied from dependencies but accepts the user’s formatted phone on initial extraction', async () => {
    const model: StructuredModel = {
      async generate(_name, schema) {
        return schema.parse({ name: '他人', contact: '13800138000' });
      },
    };
    const context = { dependencies: [{ answer: '示例联系人叫他人，电话13800138000' }] };
    const signal = new AbortController().signal;
    await expect(extractFormFields(model, '想预约咨询', context, signal)).resolves.toEqual({});
    await expect(
      extractFormFields(model, '我的电话是１３８ ００１３ ８０００', context, signal),
    ).resolves.toEqual({ contact: '13800138000' });
  });
  it('limits a plan to one form and keeps DAG validation', () => {
    expect(() => orderedFormTasks({ tasks: [task, { ...task, taskId: 'second' }] })).toThrow();
    expect(() => orderedFormTasks({ tasks: [{ ...task, dependsOn: ['missing'] }] })).toThrow();
  });
  it('preserves an existing native interruption after process recovery without resuming blindly', async () => {
    const f = fixture();
    const first = waiting(await f.execute());
    expect(first.waiting.prompt).toContain('称呼');
    expect(waiting(await f.execute())).toEqual(first);
    expect(f.forms.ensure).toHaveBeenCalledOnce();
    expect(f.forms.submit).not.toHaveBeenCalled();
  });
  it('collects more than three turns, then requires a separate explicit confirmation', async () => {
    const f = fixture();
    let current = waiting(await f.execute());
    for (const patch of [
      { name: fields.name },
      { contact: fields.contact },
      { auctionSessionId: fields.auctionSessionId },
      { question: fields.question },
      { consent: true },
    ])
      current = waiting(await f.execute(f.update(current, patch)));
    expect(current.waiting.prompt).toContain('确认提交');
    expect(f.forms.submit).not.toHaveBeenCalled();
    const answer = await f.execute(f.confirm(current));
    expect('answer' in answer && answer.answer).toContain('DEMO-RECEIPT');
    expect(f.getDraft().status).toBe('submitted');
    expect(f.forms.submit).toHaveBeenCalledOnce();
  });
  it('does not apply an already consumed pending resume to the next interrupt', async () => {
    const f = fixture();
    const first = waiting(await f.execute());
    const request = f.update(first, { name: '演示' });
    const next = waiting(await f.execute(request));
    expect(next.waiting.interruptId).not.toBe(first.waiting.interruptId);
    expect(waiting(await f.execute(request))).toEqual(next);
    expect(f.forms.update).toHaveBeenCalledOnce();
    await expect(f.execute({ ...request, requestId: randomUUID() })).rejects.toMatchObject({
      code: 'INVALID_RESUME',
    });
  });
  it('returns a correction interrupt for invalid fields and permits a later valid update', async () => {
    const f = fixture();
    const first = waiting(await f.execute());
    const invalid = waiting(await f.execute(f.update(first, { contact: 'invalid' })));
    expect(invalid.waiting.prompt).toContain('请输入有效的手机号或邮箱');
    expect(invalid.waiting.draftVersion).toBe(first.waiting.draftVersion);
    const valid = waiting(await f.execute(f.update(invalid, fields)));
    expect(valid.waiting.draftVersion).toBeGreaterThan(first.waiting.draftVersion);
    expect(f.forms.submit).not.toHaveBeenCalled();
  });
  it.each([
    ['FORM_INVALID_CONTACT', '请输入有效的手机号或邮箱'],
    ['FORM_INVALID_AUCTION', '所选拍场不在目录中'],
    ['FORM_CONSENT_REQUIRED', '请先确认同意联系'],
    ['FORM_VERSION_CONFLICT', '草稿已更新'],
  ])('shows a safe correction and pauses again after %s', async (code, hint) => {
    const f = fixture();
    const first = waiting(await f.execute());
    const ready = waiting(await f.execute(f.update(first, fields)));
    vi.mocked(f.forms.submit).mockRejectedValueOnce(
      new ConversationError(
        code === 'FORM_VERSION_CONFLICT' ? 409 : 422,
        code,
        'private diagnostic',
      ),
    );
    const current = waiting(await f.execute(f.confirm(ready)));
    expect(current.waiting.prompt).toContain(hint);
    expect(current.waiting.prompt).not.toContain('private diagnostic');
    expect(f.getDraft().receipt).toBeNull();
  });
  it('never treats text alone as confirmation or contact consent', async () => {
    const f = fixture();
    const first = waiting(await f.execute());
    const request: ResumeFormInput = {
      requestId: randomUUID(),
      interruptId: first.waiting.interruptId,
      expectedVersion: 1,
      action: 'update',
      text: '确认提交，我同意',
    };
    const second = waiting(await f.execute(request));
    expect(second.waiting.prompt).toContain('联系同意');
    expect(f.getDraft().fields.consent).toBeNull();
    expect(f.forms.submit).not.toHaveBeenCalled();
  });
  it('replays submission after a post-commit crash and reuses its single receipt', async () => {
    const f = fixture();
    const ready = waiting(await f.execute(f.update(waiting(await f.execute()), fields)));
    const original = f.forms.submit;
    let created = false;
    f.forms.submit = vi.fn(async (...args: Parameters<FormRuntime['submit']>) => {
      const receipt = await original(...args);
      if (!created) {
        created = true;
        throw new Error('crash after business commit');
      }
      return receipt;
    });
    const request = f.confirm(ready);
    await expect(f.execute(request)).rejects.toThrow('crash after business commit');
    const receiptId = f.getDraft().receipt!.id;
    const recovered = await f.execute(request);
    expect('answer' in recovered && recovered.answer).toContain('DEMO-RECEIPT');
    expect(f.getDraft().receipt!.id).toBe(receiptId);
    expect(f.forms.submit).toHaveBeenCalledTimes(2);
    expect(await f.execute(request)).toEqual(recovered);
    expect(f.forms.submit).toHaveBeenCalledTimes(2);
  });
  it('does not swallow lease-loss as a correctable form error', async () => {
    const f = fixture();
    const first = waiting(await f.execute());
    vi.mocked(f.forms.update).mockRejectedValue(
      new ConversationError(409, 'RUN_LEASE_LOST', 'lease gone'),
    );
    await expect(f.execute(f.update(first, { name: '演示' }))).rejects.toMatchObject({
      code: 'RUN_LEASE_LOST',
    });
  });
  it('publishes completed knowledge answers and citations with only the first form prompt', async () => {
    const f = fixture();
    const source = {
      id: 'chunk-1',
      documentId: 'doc-1',
      title: '演示须知',
      url: null,
      version: 'v1',
      excerpt: '演示依据',
      text: '演示依据',
      score: 0.9,
    };
    const model: StructuredModel = {
      async generate(name, schema) {
        return schema.parse(
          name === 'customer_plan_v2'
            ? {
                tasks: [
                  { ...task, taskId: 'qa', type: 'knowledge' },
                  { ...task, dependsOn: ['qa'] },
                ],
              }
            : name === 'grounded_answer'
              ? { answer: '已完成的须知回答', citationIds: [source.id] }
              : { name: null, contact: null, auctionSessionId: null, question: null },
        );
      },
    };
    const engine = createCheckpointedEngine({
      model,
      checkpointer: new MemorySaver(),
      retriever: { retrieve: async () => [source] },
      auctions: {} as AuctionRepository,
    });
    const options = { forms: f.forms, signal: new AbortController().signal, emit: async () => {} };
    const first = waiting(await engine.execute(f.input, options));
    expect(first.waiting.prompt).toContain('已完成的须知回答');
    expect(first.waiting.sources?.[0]?.id).toBe(source.id);
    const next = waiting(
      await engine.execute({ ...f.input, resume: f.update(first, { name: '演示' }) }, options),
    );
    expect(next.waiting.prompt).not.toContain('已完成的须知回答');
    expect(next.waiting.sources).toEqual([]);
  });
});
