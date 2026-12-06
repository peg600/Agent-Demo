const phoneShape = /^\+?(?:[0-9]|\([0-9]+\))[0-9 ()-]*[0-9]$/u;
const emailShape = /^[a-z0-9.!#$%&'*+/=?^_{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/iu;
const digits = (value: string) => value.replace(/\D/gu, '');
export const normalized = (value: string) => value.normalize('NFKC').trim();

const commonEmail = /[a-z0-9.!#$%&'*+/=?^_{|}~`-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/giu;
// Protect directory IDs and ISO dates before considering adjacent digit groups as one phone.
const catalogueTokens =
  /((?<![a-z0-9-])(?:demo-[a-z0-9-]{1,70}|gd-\d{4}-[a-z]{2}\d{3}(?:-\d{3}-\d{3})?)(?![a-z0-9-])|(?<!\d)(?:19|20)\d{2}-\d{2}-\d{2}(?!\d)(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?)/giu;

// Shared by new snapshots and legacy checkpoints just before a planner call.
export function redactContacts(text: string): string {
  const normalizedText = text.normalize('NFKC');
  const redacted = normalizedText
    .replace(/[^\s，。！？；：、,:;!?<>()[\]]+/gu, (word) => {
      if (!word.includes('@')) return word;
      const masked = word.replace(commonEmail, '[联系方式]');
      // Uncommon Unicode mailboxes can be indistinguishable from the surrounding prose.
      return /@.+\./u.test(masked) ? '[联系方式]' : masked;
    })
    .split(catalogueTokens)
    .map((part, index) =>
      index % 2 === 1
        ? part
        : part
            .replace(
              /(?<!\d)(?:\+?86[ .‐‑–-]?)?1[3-9]\d[.‐‑–-]\d{4}[.‐‑–-]\d{4}(?!\d)/gu,
              '[联系方式]',
            )
            .replace(/(?:\+\s*)?(?:\([0-9]+\)|[0-9])[0-9 ()-]*[0-9]/gu, (span) =>
              digits(span).length >= 7 ? '[联系方式]' : span,
            ),
    )
    .join('');
  return redacted === normalizedText ? text : redacted;
}

function phoneSpans(text: string) {
  // Capture the maximal fragment before checking its boundaries so the match
  // cannot backtrack to a shorter valid-looking prefix.
  return Array.from(text.matchAll(/(?:\+ ?)?(?:\([0-9]+\)|[0-9])[0-9 ()-]*/gu));
}

export function hasPhoneSpan(text: string, expected?: string) {
  return phoneSpans(text).some((match) => {
    const span = match[0].trimEnd();
    const number = digits(span);
    if (expected === undefined) return number.length >= 7;
    const start = match.index;
    const before = text[start - 1] ?? '';
    const after = text[start + span.length] ?? '';
    return (
      !/[\w@]/u.test(before) &&
      !/[\w@]/u.test(after) &&
      number.length <= 15 &&
      number === digits(expected) &&
      span.startsWith('+') === expected.startsWith('+')
    );
  });
}

export function matchesSource(key: string, source: string, value: string) {
  if (key === 'auctionSessionId') return source.includes(value);
  const needle = normalized(value);
  const haystack = normalized(source);
  if (key === 'contact' && phoneShape.test(needle) && digits(needle).length >= 7)
    return hasPhoneSpan(haystack, needle);
  if (key === 'contact' && emailShape.test(needle))
    return Array.from(
      haystack.matchAll(/[a-z0-9.!#$%&'*+/=?^_{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/giu),
      ([email]) => email,
    ).includes(needle);
  return haystack.includes(needle);
}

export function questionContainsField(question: string, key: string, value: string) {
  const text = normalized(question);
  const field = normalized(value);
  if (text.includes(field)) return true;
  const number = digits(field);
  return (
    key === 'contact' &&
    phoneShape.test(field) &&
    number.length >= 7 &&
    phoneSpans(text).some(([span]) => digits(span).includes(number))
  );
}
