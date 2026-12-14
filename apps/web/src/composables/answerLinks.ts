export type AnswerPart =
  | { kind: 'text'; text: string }
  | { kind: 'session'; path: string }
  | { kind: 'lot'; href: string; itemCode: string };

// Catalogue rows contain one canonical detail URL per line. Keep other URLs,
// markup and quoted material as plain text, including lookalike hosts.
function lotLink(value: string): AnswerPart | null {
  if (!value.startsWith('https://www.cguardian.com/auctions/item-detail?')) return null;
  const url = new URL(value);
  const event = url.searchParams.get('auctionId') ?? '';
  const session = url.searchParams.get('categoryId') ?? '';
  const itemCode = url.searchParams.get('itemCode') ?? '';
  if (
    url.origin !== 'https://www.cguardian.com' ||
    url.pathname !== '/auctions/item-detail' ||
    url.username ||
    url.password ||
    url.hash ||
    url.searchParams.size !== 3 ||
    !/^GD-\d{4}-[A-Z]{2}\d{3}$/u.test(event) ||
    !session.startsWith(event + '-') ||
    !/^\d{3}-\d{3}$/u.test(session.slice(event.length + 1)) ||
    !/^[1-9]\d*$/u.test(itemCode) ||
    !Number.isSafeInteger(Number(itemCode))
  )
    return null;
  return { kind: 'lot', href: url.href, itemCode };
}

export function splitAnswerLinks(content: string): AnswerPart[] {
  return content
    .split(/((?<=目录[： ]| · )\/sessions\/[a-z0-9-]+(?=\s|$)|^https:\/\/[^\s#]+$)/mu)
    .map((text, index) => {
      if (index % 2 === 0) return { kind: 'text', text };
      if (text.startsWith('/sessions/')) return { kind: 'session', path: text };
      return lotLink(text) ?? { kind: 'text', text };
    });
}
