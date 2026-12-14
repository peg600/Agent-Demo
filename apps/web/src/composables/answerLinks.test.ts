import { describe, expect, it } from 'vitest';
import { splitAnswerLinks } from './answerLinks.js';

const path = '/sessions/gd-2026-cn006-008-024';
const url =
  'https://www.cguardian.com/auctions/item-detail?categoryId=GD-2026-CN006-008-024&auctionId=GD-2026-CN006&itemCode=2608';

describe('auction answer links', () => {
  it('renders the session and official lot page while leaving the evidence text untouched', () => {
    const answer =
      '图录号 2608 · 齐白石《有余图》\n中国书画 · ' + path + '\n画面 · 绘游鱼四尾\n' + url;
    expect(splitAnswerLinks(answer).filter((p) => p.kind !== 'text' || p.text)).toEqual([
      { kind: 'text', text: '图录号 2608 · 齐白石《有余图》\n中国书画 · ' },
      { kind: 'session', path },
      { kind: 'text', text: '\n画面 · 绘游鱼四尾\n' },
      { kind: 'lot', href: url, itemCode: '2608' },
    ]);
    expect(
      splitAnswerLinks('目录：' + path + '\n目录 ' + path).filter((p) => p.kind === 'session'),
    ).toHaveLength(2);
  });

  it.each([
    url.replace('https:', 'http:'),
    url.replace('www.', 'account:secret@www.'),
    url.replace('.com/', '.com@other.example/'),
    url.replace('.com/', '.com.example/'),
    url.replace('item-detail', 'redirect'),
    url.replace('CN006-008', 'CN005-008'),
    url.replace('2608', '-1'),
    url + '&itemCode=123',
    url + '#extra',
    '文字 ' + url,
    '<img src=x onerror=alert(1)>',
    'javascript:alert(1)',
    '目录：/sessions/../unsafe',
  ])('preserves non-catalogue input as text (%#)', (text) => {
    const parts = splitAnswerLinks(text);
    expect(parts.every((p) => p.kind === 'text')).toBe(true);
    expect(parts.map((p) => p.kind === 'text' && p.text).join('')).toBe(text);
  });
});
