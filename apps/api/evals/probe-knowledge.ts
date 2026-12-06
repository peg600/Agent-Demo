import { parseArgs } from 'node:util';
import { createStructuredModel } from '../src/adapters/deepseek.js';
import { createKnowledgeRetriever } from '../src/adapters/ragflow.js';
import { createKnowledgeReranker } from '../src/adapters/tei-reranker.js';
import { AgentError } from '../src/agent/errors.js';
import { loadRootEnv } from '../src/config.js';
import { answerKnowledge } from '../src/tools/knowledge.js';

// A synthetic question with an operator-reviewed document and expected fact.
// Run out of band so a knowledge outage does not disable FAQ or auction queries.
const { values } = parseArgs({
  options: {
    question: { type: 'string' },
    document: { type: 'string' },
    contains: { type: 'string' },
  },
});
const question = values.question?.trim();
const document = values.document?.trim();
const expected = values.contains?.trim();
if (!question || !document || !expected) {
  console.error(
    'Required: --question TEXT --document APPROVED_DOCUMENT_ID --contains EXPECTED_FACT',
  );
  process.exit(2);
}

loadRootEnv();
const retriever = createKnowledgeRetriever();
const startedAt = Date.now();
const deadlineAt = startedAt + 15_000;
const signal = AbortSignal.timeout(15_000);
let retrieved = false;
let retrievalMs: number | null = null;
try {
  const answer = await answerKnowledge(
    question,
    [],
    createStructuredModel(),
    {
      async retrieve(text, requestSignal) {
        const chunks = await retriever.retrieve(text, requestSignal);
        retrievalMs = Date.now() - startedAt;
        retrieved = chunks.some((chunk) => chunk.documentId === document);
        return chunks;
      },
    },
    signal,
    { reranker: createKnowledgeReranker(), deadlineAt },
  );
  const cited = answer.sources.some((source) => source.documentId === document);
  const factPresent = answer.answer.normalize('NFKC').includes(expected.normalize('NFKC'));
  const elapsedMs = Date.now() - startedAt;
  const ok = retrieved && cited && factPresent && !answer.feedback && elapsedMs < 15_000;
  console.log(JSON.stringify({ ok, retrieved, cited, factPresent, retrievalMs, elapsedMs }));
  if (!ok) process.exitCode = 1;
} catch (error) {
  const code = signal.aborted
    ? 'TIMEOUT'
    : error instanceof AgentError
      ? error.code
      : 'PROBE_FAILED';
  console.log(
    JSON.stringify({ ok: false, code, retrieved, retrievalMs, elapsedMs: Date.now() - startedAt }),
  );
  process.exitCode = 1;
}
