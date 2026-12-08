import { describe, expect, it, vi } from 'vitest';
import type { PoolClient } from 'pg';
import { publishTaskProgress } from './workflow-task-repository.js';

const now = new Date('2026-12-07T00:00:00Z');
type Item = {
  task_id: string;
  display_order: number;
  plan: { type: string; question: string; dependsOn: string[] };
  status: string;
  result: unknown;
  published: boolean;
  response_deadline_at: Date | null;
};
function task(id: string, order: number, parts: Partial<Item> = {}): Item {
  return {
    task_id: id,
    display_order: order,
    plan: { type: 'knowledge', question: `问题 ${id}`, dependsOn: [] },
    status: 'succeeded',
    result: { answer: `${id} 的答案`, sources: [] },
    published: false,
    response_deadline_at: now,
    ...parts,
  };
}
function fake(items: Item[]) {
  const firstPreviews = new Set<string>();
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.startsWith('SELECT * FROM app.workflow_tasks')) return { rows: items };
    if (sql.startsWith('SELECT task_id FROM app.run_events'))
      return { rows: Array.from(firstPreviews, (task_id) => ({ task_id })) };
    if (sql.startsWith('INSERT INTO app.run_events') && typeof params[5] === 'string')
      firstPreviews.add(params[5]);
    if (sql.includes('RETURNING next_event_sequence')) return { rows: [{ seq: 1 }] };
    if (sql.includes('SET published=true'))
      items.find((i) => i.task_id === params[1])!.published = true;
    return { rows: [] };
  });
  return {
    client: { query } as unknown as PoolClient,
    events: () =>
      query.mock.calls
        .filter(([sql]) => sql.startsWith('INSERT INTO app.run_events'))
        .map(([, p]) => ({ type: p![3], answer: p![4], task: p![5] })),
    query,
  };
}
describe('completion-order task delivery', () => {
  it('publishes an independent answer immediately and appends later results only once', async () => {
    const a = task('A', 0, { status: 'running', result: null });
    const b = task('B', 1);
    const { client, events } = fake([a, b]);
    await publishTaskProgress(client, 'run', now);
    expect(events().map((e) => e.answer)).toEqual(['1. 问题 B\nB 的答案']);
    a.status = 'failed';
    await publishTaskProgress(client, 'run', now);
    await publishTaskProgress(client, 'run', now);
    expect(events().map((e) => [e.type, e.task])).toEqual([
      ['answer.preview', 'B'],
      ['answer.preview', 'A'],
    ]);
    expect(events()[1]!.answer).toBe('1. 问题 B\nB 的答案\n\n2. 问题 A\n这项问题暂时无法回答。');
  });
  it('pauses only the waiting consultation’s dependent deadlines and keeps independent results deliverable', async () => {
    const consult = task('form', 0, {
      status: 'waiting_input',
      plan: { type: 'consultation', question: '预约', dependsOn: [] },
      result: { answer: '请补充信息。', sources: [], feedback: 'feedback' },
    });
    const delayed = task('dependent', 2, {
      status: 'queued',
      plan: { type: 'knowledge', question: '查询预约结果', dependsOn: ['form'] },
      result: null,
    });
    const { client, events, query } = fake([consult, task('independent', 1), delayed]);
    await publishTaskProgress(client, 'run', now);
    expect(
      query.mock.calls.find(([sql]) => sql.includes('SET response_deadline_at=NULL'))?.[1],
    ).toEqual(['run', ['dependent']]);
    expect(events().map((e) => [e.type, e.task])).toEqual([
      ['answer.preview.feedback', 'form'],
      ['answer.preview', 'independent'],
    ]);
  });
});
