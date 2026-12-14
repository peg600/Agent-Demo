import { createServer } from 'node:http';

export const fixtureDeepSeekKey = 'e2e-deepseek-fixture-key';
export const fixtureRagflowKey = 'e2e-ragflow-fixture-key';
export const fixtureModel = 'deepseek-flash';
const slowQuestion = '请对比线上线下参拍手续，并解释异地买家的提货安排';

const emptyFields = { name: null, contact: null, auctionSessionId: null, question: null };
const depositQuestion = '保证金什么时候退？';
const depositAnswer = '演示保证金将在拍卖会结束后七个工作日内退还。';
const depositChunk = 'e2e-deposit-chunk';
const previewQuestion = '拍卖预展是什么？';
const previewAnswer = '演示预展是正式开拍前供访客现场查看拍品的活动。';
const previewChunk = 'e2e-preview-chunk';
const catalogueQuestion = '请推荐北京的书画拍场';
const contactUpdate = '联系方式是 visitor@example.test。咨询内容是如何参加本地演示拍卖？';
export const conditionalQuestion = (title) =>
  `${title}专场的保证金是多少？如果资料没有写清，帮我预约客服咨询。`;
export const scopedQuestion = '请查询墨韵清赏专场，并核对这个专场的保证金是多少？';
export const dispatchQuestion = '请依次介绍预展、图录，以及如何在现场使用预展资料';
export const formDispatchQuestion = '我想预约参拍咨询，同时也请介绍图录的用途';
export const dispatchExamples = {
  A: ['如何获取预展资料？', '演示预展资料在入口处领取。'],
  B: ['图录的用途是什么？', '演示图录用于查看所展作品的介绍。'],
  C: ['领取预展资料后如何使用？', '演示预展资料可以用于比对现场作品。'],
};

function dispatchId(question) {
  return Object.keys(dispatchExamples).find((id) => dispatchExamples[id][0] === question);
}

function plan(type, question, argumentsPatch = {}) {
  return {
    tasks: [
      {
        taskId: 'fixture',
        type,
        question,
        dependsOn: [],
        arguments: {
          q: null,
          city: null,
          category: null,
          status: null,
          dateFrom: null,
          dateTo: null,
          recommend: false,
          ...argumentsPatch,
        },
      },
    ],
  };
}

function structuredOutput(name, input) {
  const ambiguous = '请查秋季雅集的专场详情';
  if (name === 'customer_plan_v2' && input.question === '预约参拍咨询，也请查秋季雅集的专场详情')
    return {
      tasks: [
        { ...plan('consultation', '我想预约参拍咨询').tasks[0], taskId: 'form' },
        {
          ...plan('auction', ambiguous, { intent: 'session_detail', eventQuery: '秋季雅集' })
            .tasks[0],
          taskId: 'lookup',
        },
      ],
    };
  if (['customer_plan', 'customer_plan_v2'].includes(name) && input.question === ambiguous)
    return plan('auction', ambiguous, { intent: 'session_detail', eventQuery: '秋季雅集' });
  if (name === 'consultation_message_route' && input.text === ambiguous)
    return { intent: 'ask', fields: emptyFields, question: ambiguous };
  switch (name) {
    case 'customer_plan_v2':
      for (const title of ['墨韵清赏', '玉色流光', '未收录场次']) {
        if (input.question === conditionalQuestion(title))
          return {
            tasks: [
              {
                ...plan('auction', '内部定位步骤', {
                  intent: 'session_detail',
                  eventQuery: '秋季雅集',
                  q: title,
                }).tasks[0],
                taskId: 'A',
                visibility: 'internal',
              },
              {
                ...plan('knowledge', '该专场的保证金是多少？').tasks[0],
                taskId: 'B',
                dependsOn: ['A'],
              },
              {
                ...plan('consultation', '预约核对保证金').tasks[0],
                taskId: 'C',
                dependsOn: ['A', 'B'],
              },
            ],
          };
      }
      if (input.question === scopedQuestion)
        return {
          tasks: [
            { ...plan('auction', '查询墨韵清赏专场', { q: '墨韵清赏' }).tasks[0], taskId: 'A' },
            {
              ...plan('knowledge', '这个专场的保证金是多少？').tasks[0],
              taskId: 'B',
              dependsOn: ['A'],
            },
          ],
        };
      if (input.question === dispatchQuestion)
        return {
          tasks: Object.entries(dispatchExamples).map(([taskId, [question]]) => ({
            ...plan('knowledge', question).tasks[0],
            taskId,
            dependsOn: taskId === 'C' ? ['A'] : [],
          })),
        };
      if (input.question === formDispatchQuestion)
        return {
          tasks: [
            { ...plan('consultation', '我想预约参拍咨询').tasks[0], taskId: 'form' },
            { ...plan('knowledge', dispatchExamples.B[0]).tasks[0], taskId: 'B' },
          ],
        };
      if (input.question === '我想预约参拍咨询') return plan('consultation', input.question);
      if (input.question === catalogueQuestion)
        return plan('auction', input.question, {
          city: '北京',
          category: 'painting',
          recommend: true,
        });
      return undefined;
    case 'consultation_fields':
      return emptyFields;
    case 'consultation_message_route':
      if (input.text === `我的电话是12345。${catalogueQuestion}`)
        return { intent: 'mixed', fields: { contact: '12345' }, question: catalogueQuestion };
      if (input.text === `我叫演示访客。${depositQuestion}`)
        return {
          intent: 'mixed',
          fields: { ...emptyFields, name: '演示访客' },
          question: depositQuestion,
        };
      if (input.text === contactUpdate)
        return {
          intent: 'update',
          fields: {
            ...emptyFields,
            contact: 'visitor@example.test',
            question: '如何参加本地演示拍卖？',
          },
          question: null,
        };
      if (input.text === catalogueQuestion)
        return { intent: 'ask', fields: emptyFields, question: catalogueQuestion };
      return undefined;
    case 'customer_plan':
      if (input.question === depositQuestion) return plan('knowledge', input.question);
      if (input.question === catalogueQuestion)
        return plan('auction', input.question, {
          city: '北京',
          category: 'painting',
          recommend: true,
        });
      return undefined;
    case 'knowledge_ranking':
      if (input.question === previewQuestion && input.candidates?.[0]?.id === depositChunk)
        return { ids: [previewChunk] };
      return undefined;
    case 'grounded_answer_fast':
      if (
        input.question === previewQuestion &&
        input.evidence?.length === 1 &&
        input.evidence[0].id === previewChunk
      )
        return { answer: previewAnswer, citationIds: [previewChunk] };
      return undefined;
    case 'grounded_answer': {
      const id = dispatchId(input.question);
      if (!id || input.evidence?.[0]?.id !== 'dispatch-' + id) return undefined;
      if (id === 'C' && !JSON.stringify(input.dependencyResults).includes(dispatchExamples.A[1]))
        return undefined;
      return { answer: dispatchExamples[id][1], citationIds: ['dispatch-' + id] };
    }
    default:
      return undefined;
  }
}

export function createBusinessProvider() {
  let retrievalAvailable = true;
  let arrivals = [];
  let gates = {};
  let failB = false;
  return createServer(async (request, response) => {
    const json = (status, payload) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(payload));
    };
    try {
      if (request.method !== 'POST') return json(404, {});
      if (request.url.startsWith('/_e2e/dispatch/')) {
        const action = request.url.split('/').at(-1);
        if (action === 'reset') {
          for (const gate of Object.values(gates)) gate.resolve();
          gates = { A: Promise.withResolvers(), B: Promise.withResolvers() };
          arrivals = [];
          failB = false;
        } else if (action === 'fail-B') {
          failB = true;
          gates.B.resolve();
        } else if (action === 'recover-B') {
          failB = false;
          gates.B = Promise.withResolvers();
        } else if (action === 'release-A' || action === 'release-B') {
          gates[action.at(-1)].resolve();
        } else if (action !== 'state') return json(404, {});
        return json(200, { arrivals });
      }
      if (request.url === '/_e2e/allow-retrieval' || request.url === '/_e2e/block-retrieval') {
        retrievalAvailable = request.url === '/_e2e/allow-retrieval';
        return json(200, { retrievalAvailable });
      }
      const key = {
        '/responses': fixtureDeepSeekKey,
        '/api/v1/retrieval': fixtureRagflowKey,
      }[request.url];
      const rerank = request.url === '/rerank';
      if (!key && !rerank) return json(404, {});
      if (key && request.headers.authorization !== `Bearer ${key}`) return json(401, {});
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (rerank) {
        if (dispatchId(body.query) && body.texts?.length === 1)
          return json(200, [{ index: 0, score: 0.95 }]);
        if (body.raw_scores !== false || body.texts?.length !== 2) return json(400, {});
        if (body.query === previewQuestion && body.texts[0] === depositAnswer)
          return json(200, [
            { index: 0, score: 0.6 },
            { index: 1, score: 0.55 },
          ]);
        if (body.query === depositQuestion && body.texts[0] === previewAnswer)
          return json(200, [
            { index: 1, score: 0.93 },
            { index: 0, score: 0.12 },
          ]);
        return json(400, {});
      }
      if (request.url === '/api/v1/retrieval') {
        if (body.dataset_ids?.[0] !== 'e2e-deposit-dataset') return json(400, {});
        if (body.question.includes('墨韵清赏')) {
          if (JSON.stringify(body.document_ids) !== '["e2e-ink-conditions"]') return json(400, {});
          return json(200, {
            code: 0,
            data: {
              chunks: [
                {
                  id: 'other',
                  dataset_id: 'e2e-deposit-dataset',
                  document_id: 'e2e-deposit-document',
                  content: '无关保证金为9999元。',
                  similarity: 0.99,
                },
                {
                  id: 'ink',
                  dataset_id: 'e2e-deposit-dataset',
                  document_id: 'e2e-ink-conditions',
                  content: '本演示专场保证金为2300元。',
                  similarity: 0.98,
                },
              ],
            },
          });
        }
        const id = dispatchId(body.question);
        if (id) {
          arrivals.push(id);
          await gates[id]?.promise;
          if (id === 'B' && failB) return json(503, {});
          return json(200, {
            code: 0,
            data: {
              chunks: [
                {
                  id: 'dispatch-' + id,
                  document_id: 'e2e-preview-document',
                  dataset_id: 'e2e-deposit-dataset',
                  content: dispatchExamples[id][1],
                  similarity: 0.98,
                },
              ],
            },
          });
        }
        if (!retrievalAvailable) return json(503, {});
        if (body.question === '拍卖图录是什么？')
          return json(200, { code: 0, data: { chunks: [] } });
        if (![depositQuestion, previewQuestion].includes(body.question)) return json(400, {});
        const deposit = {
          id: depositChunk,
          document_id: 'e2e-deposit-document',
          content: depositAnswer,
        };
        const preview = {
          id: previewChunk,
          document_id: 'e2e-preview-document',
          content: previewAnswer,
        };
        const candidates =
          body.question === depositQuestion ? [preview, deposit] : [deposit, preview];
        return json(200, {
          code: 0,
          data: {
            chunks: candidates.map((candidate) => ({
              ...candidate,
              dataset_id: 'e2e-deposit-dataset',
              similarity: 0.8,
            })),
          },
        });
      }
      const format = body.text?.format;
      if (
        body.model !== fixtureModel ||
        typeof body.instructions !== 'string' ||
        !body.instructions.trim() ||
        typeof body.input !== 'string' ||
        format?.type !== 'json_schema' ||
        typeof format.schema !== 'object' ||
        format.schema === null ||
        body.reasoning?.effort !==
          (['customer_plan', 'customer_plan_v2', 'grounded_answer'].includes(format.name)
            ? 'high'
            : 'none') ||
        !Number.isInteger(body.max_output_tokens) ||
        body.max_output_tokens < 1
      )
        return json(400, {});
      const input = JSON.parse(body.input);
      if (format.name === 'customer_plan_v2' && input.question === slowQuestion) return;
      const output = structuredOutput(format.name, input);
      if (output === undefined) {
        console.error('Unexpected structured model request in business test fixture.');
        return json(400, {});
      }
      return json(200, {
        id: 'resp_e2e_fixture',
        object: 'response',
        status: 'completed',
        model: fixtureModel,
        output: [
          {
            id: 'msg_e2e_fixture',
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: JSON.stringify(output), annotations: [] }],
          },
        ],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      });
    } catch {
      return json(400, {});
    }
  });
}
