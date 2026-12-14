import { lotQuerySchema, lotRefSchema, lotRowSchema } from '@gard/contracts';
import { z } from 'zod';

// The planner proposes human-readable constraints only; record identifiers
// come exclusively from the scoped catalogue and persisted choices.
const fields = lotQuerySchema.shape;
export const lotRequestSchema = z.strictObject({
  mode: z.enum(['list', 'recommend', 'detail', 'similar']),
  title: fields.title.nullish().describe('作品名，不带书名号'),
  artistName: fields.artistName.nullish().describe('明确指定的作者全名'),
  itemCode: fields.itemCode.nullish().describe('图录号'),
  creationYear: fields.creationYear.nullish(),
  text: fields.text.nullish().describe('必须出现的图录关键词，不重复作品名和作者'),
  semanticText: fields.semanticText.nullish().describe('仅推荐或列表使用的题材偏好'),
  similarArtistName: fields.artistName
    .nullish()
    .describe('仅在用户明确限制相似作品的作者时填写，参考作品本人的署名不作为结果条件'),
  similarityText: fields.similarityText
    .nullish()
    .describe('只用于相似作品的比较维度，如写意风格，不能代替参考作品'),
  excludeItemCodes: fields.excludeItemCodes
    .nullish()
    .describe('用户明确要求排除的图录号，不能填拍品主键'),
  limit: z.int().min(1).max(5).nullish(),
});

export const lotSummarySchema = lotRefSchema
  .extend({
    eventId: fields.eventId.unwrap(),
    sessionId: fields.sessionId.unwrap(),
    itemCode: fields.itemCode.unwrap(),
    title: fields.title.unwrap(),
    artistName: fields.artistName.unwrap(),
    creationYear: fields.creationYear,
    sourceUrl: z.url({ protocol: /^https$/ }).max(1000),
  })
  .refine((summary) => {
    const { eventId, sessionId, lotId, itemCode, title, artistName, creationYear, sourceUrl } =
      summary;
    return lotRowSchema.safeParse({
      eventId,
      sessionId,
      lotId,
      itemCode,
      title,
      artistName,
      creationYear,
      sourceUrl,
      passages: [],
    }).success;
  }, 'Unexpected catalogue source');

export type LotSummary = z.infer<typeof lotSummarySchema>;
export type LotRequest = z.infer<typeof lotRequestSchema>;
