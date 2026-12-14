import type { FormTask } from './planner.js';

export type Continuation = {
  args: FormTask['arguments'];
  eventId?: string;
  sessionId?: string;
  lot?: NonNullable<FormTask['selectedLot']>;
};

type Reference =
  | { kind: 'page'; page: number | 'next' | 'previous' }
  | { kind: 'lot' | 'session' | 'object'; index?: number; policy: boolean; similar: boolean };

const ordinal = (text: string) => Number(text) || '零一二三四五六七八九十'.indexOf(text);

// Only an unambiguous, single-intent follow-up may reuse a prior selection.
// Never choose a result by guessing an ID from assistant or visitor text.
export function continuationRequest(input: string): Reference | undefined {
  const q = input
    .replace(/\s+/gu, '')
    .replace(/^(?:请问|请|帮我)?(?:帮我)?(?:查一下|查询|显示|看看|查看|看|翻到)?/u, '')
    .replace(/[。！？?!]$/u, '');
  const page = /^(?:第([一二三四五六七八九十]|[1-9]\d{0,2}|1000)|(下|上)一?)页$/u.exec(q);
  if (page)
    return {
      kind: 'page',
      page: page[1] ? ordinal(page[1]) : page[2] === '下' ? 'next' : 'previous',
    };
  const match =
    /^(?:(?:这|那|上|前|该)(?:一)?(场|专场|拍场|件|幅|件拍品|幅作品)|第([一二三四五六七八九十]|[1-9]\d?)(场|件|幅)|它)(?:的)?(?:所在(?:专场|拍场)的?)?(详情|地址|时间|信息|图录|来源|上款|类似作品|相似作品|规则|参拍规则|竞买规则|须知|保证金|佣金|提货(?:规则)?|有几条鱼|画了几条鱼)?(?:是|为|需要|要交|要)?(?:多少|多少元|什么|哪些|几点|在哪里|呢|如何)?$/u.exec(
      q,
    );
  if (!match) return;
  const unit = match[1] ?? match[3];
  return {
    kind: !unit ? 'object' : unit.endsWith('场') ? 'session' : 'lot',
    ...(match[2] && { index: ordinal(match[2]) - 1 }),
    policy: /规则|须知|保证金|佣金|提货/u.test(q),
    similar: /类似作品|相似作品/u.test(q),
  };
}

export const referencePrompt = '请重新指定拍品或专场，或提供原来的筛选条件。';
const empty = {
  q: null,
  city: null,
  category: null,
  status: null,
  dateFrom: null,
  dateTo: null,
  recommend: false,
};

export function continuationPlan(
  input: string,
  reference: Continuation | undefined,
  maximum: number,
): FormTask[] | undefined {
  const req = continuationRequest(input);
  if (!req) return;
  const ask: FormTask = {
    taskId: 'clarify',
    type: 'clarify',
    question: referencePrompt,
    schemaVersion: 2,
    arguments: empty,
    dependsOn: [],
  };
  if (!reference || (req.kind !== 'page' && req.policy && maximum < 2)) return [ask];
  const lookup: FormTask = {
    taskId: 'reference',
    schemaVersion: 2,
    type: 'auction',
    question: input,
    arguments: reference.args,
    dependsOn: [],
    ...(reference.eventId && { selectedEvent: reference.eventId }),
    ...(reference.sessionId && { selectedSession: reference.sessionId }),
    ...(reference.lot && { selectedLot: reference.lot }),
  };
  if (req.kind === 'page' || !req.policy) return [lookup];
  return [
    { ...lookup, visibility: 'internal' },
    {
      taskId: 'policy',
      type: 'knowledge',
      schemaVersion: 2,
      question: input,
      arguments: empty,
      dependsOn: [lookup.taskId],
      bindings: [{ fromTask: lookup.taskId, select: 'sessionScopes', as: 'scope' }],
    },
  ];
}
