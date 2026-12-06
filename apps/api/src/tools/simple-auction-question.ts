import { auctionCategoryLabels, auctionCategorySchema } from '@gard/contracts';
import type { AgentTask } from '../agent/planner.js';
import { normalizeIndependentQuestion } from './reviewed-faq.js';

const categories = new Map<string, NonNullable<AgentTask['arguments']['category']>>([
  ...auctionCategorySchema.options.map(
    (category) => [auctionCategoryLabels[category], category] as const,
  ),
  ['书画', 'painting'],
  ['瓷器', 'porcelain'],
  ['珠宝', 'jewelry'],
]);

export function simpleAuctionTask(question: string): AgentTask | null {
  if (question.length > 50) return null;
  const text = normalizeIndependentQuestion(question);
  const recent = /^(?:请问)?(?:最近|近期)有(?:什么|哪些)(?:拍场|拍卖场次)$/u;
  const recommendation = /^(?:请)?推荐(?:(北京|上海)(?:市)?的?)?(.{0,20})拍场$/u.exec(text);
  if (!recent.test(text) && !recommendation) return null;
  const categoryText = recommendation?.[2] ?? '';
  const category = categoryText ? categories.get(categoryText) : null;
  if (categoryText && !category) return null;

  return {
    taskId: 'auction',
    type: 'auction',
    question,
    dependsOn: [],
    arguments: {
      q: null,
      city: recommendation?.[1] ?? null,
      category: category ?? null,
      status: null,
      dateFrom: null,
      dateTo: null,
      recommend: true,
    },
  };
}
