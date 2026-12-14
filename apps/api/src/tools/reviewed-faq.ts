import { open } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { answerSourceSchema, type AnswerSource } from '@gard/contracts';
import { checkAbort } from '../agent/errors.js';
import { recordOperation } from '../adapters/tracing.js';
import { appliesTo } from '../adapters/ragflow.js';
import { policyAudience } from './knowledge.js';
import {
  fromDatabase,
  matchesRelease,
  publishedDocuments,
} from '../adapters/knowledge-releases.js';

const reviewedFaqSchema = z
  .object({
    entries: z
      .array(
        z
          .object({
            questions: z.array(z.string().trim().min(1).max(200)).min(1).max(20),
            answer: z.string().trim().min(1).max(1800),
            details: z.string().trim().min(1).max(1800).optional(),
            approved: z.boolean(),
            effectiveAt: z.iso.datetime({ offset: true }),
            expiresAt: z.iso.datetime({ offset: true }),
            source: answerSourceSchema
              .extend({
                title: z.string().trim().min(1).max(300),
                version: z.string().trim().min(1).max(100),
                excerpt: z.string().trim().min(1).max(2000),
                url: z.url({ protocol: /^https?$/ }).nullable(),
              })
              .strict(),
          })
          .strict()
          .refine((item) => Date.parse(item.effectiveAt) < Date.parse(item.expiresAt)),
      )
      .max(500),
  })
  .strict();

type ReviewedFaq = { answer: string; details?: string | undefined; source: AnswerSource };
export type ReviewedFaqLookup = (
  question: string,
  signal: AbortSignal,
) => Promise<ReviewedFaq | null>;

export function normalizeIndependentQuestion(value: string) {
  return value
    .normalize('NFKC')
    .trim()
    .replace(/[?!.。]+$/, '')
    .trim()
    .toLowerCase();
}

export function matchReviewedFaq(value: unknown, question: string, now: Date): ReviewedFaq | null {
  const parsed = reviewedFaqSchema.safeParse(value);
  if (!parsed.success) return null;
  const key = normalizeIndependentQuestion(question);
  if (!key) return null;
  const matches = parsed.data.entries.filter(
    (item) =>
      item.approved &&
      Date.parse(item.effectiveAt) <= now.getTime() &&
      Date.parse(item.expiresAt) > now.getTime() &&
      item.questions.some((alias) => normalizeIndependentQuestion(alias) === key),
  );
  const match = matches[0];
  return matches.length === 1 && match
    ? { answer: match.answer, details: match.details, source: match.source }
    : null;
}

export function createReviewedFaqLookup(env: NodeJS.ProcessEnv = process.env): ReviewedFaqLookup {
  const configured = env.KNOWLEDGE_FAQ_PATH?.trim();
  if (!configured) return async () => null;
  const root = fileURLToPath(new URL('../../../../', import.meta.url));
  const location = resolve(root, configured);
  const maxSize = 256_000;

  return async (question, signal) => {
    checkAbort(signal);
    if (question.length > 200) return null;
    let data: unknown;
    const startedAt = Date.now();
    try {
      const file = await open(location);
      try {
        const info = await file.stat();
        if (!info.isFile() || info.size < 1 || info.size > maxSize) return null;
        const buffer = Buffer.alloc(info.size + 1);
        const { bytesRead } = await file.read({ buffer, position: 0 });
        if (bytesRead !== info.size) return null;
        data = JSON.parse(buffer.toString('utf8', 0, bytesRead));
      } finally {
        await file.close();
      }
    } catch {
      await recordOperation('chain', 'knowledge.reviewed_faq_load', startedAt, {
        metadata: { readable: false },
      });
      checkAbort(signal);
      return null;
    }
    checkAbort(signal);
    const match = matchReviewedFaq(data, question, new Date());
    if (match && fromDatabase(env)) {
      const { sources } = await publishedDocuments(env, signal);
      if (
        !sources.some(
          (s) =>
            matchesRelease(match.source, s) &&
            appliesTo(s.scope, undefined, policyAudience(question)),
        )
      )
        return null;
    }
    return match;
  };
}

const catalogue = '(?:拍卖目录|拍卖图录|拍场目录|拍品目录|图录|拍品详情)';
const locating = '(?:在哪(?:里|儿)?(?:可以|能)?|哪里(?:可以|能)?|如何|怎么|怎样)';
const browse = '(?:查看|浏览|查询|看)';
const catalogueHelp = new RegExp(
  `^(?:请问)?(?:${locating}${browse}${catalogue}|${catalogue}${locating}${browse})$`,
  'u',
);
const auctionDefinitions =
  /^(?:请问)?(?:什么是(?:拍卖图录|拍卖预展)|(?:拍卖图录|拍卖预展)(?:是什么|是什么意思))$/u;

export function isSimpleKnowledgeQuestion(question: string): boolean {
  if (question.length > 50) return false;
  const normalized = normalizeIndependentQuestion(question);
  return catalogueHelp.test(normalized) || auctionDefinitions.test(normalized);
}
