import type { Block } from './document-agent.js';

// Keep source offsets distinct from the operator-supplied scope. The authority
// for binding names to IDs is the catalogue, never a fuzzy match or a model.
const labels = [
  ['role', 'buyer', /买受人|买家|竞买人/gu],
  ['role', 'seller', /委托人|卖方|卖家/gu],
  ['channel', 'online', /线上|网上|网络|在线/gu],
  ['channel', 'onsite', /现场|线下/gu],
  ['channel', 'phone', /电话/gu],
  ['channel', 'written', /书面/gu],
  ['channel', 'instant', /即刻拍/gu],
  ['channel', 'simulcast', /同步拍/gu],
] as const;
type Evidence = {
  field: 'eventId' | 'sessionId' | 'lotId' | 'channel' | 'role';
  value: string;
  location: string;
  start: number;
  end: number;
  quote: string;
  source: 'explicit';
};
export function scopeEvidence(blocks: Block[]) {
  const found: Evidence[] = [];
  for (const { text, location } of blocks) {
    function add(field: Evidence['field'], value: string, start: number, quote: string) {
      found.push({
        field,
        value,
        location,
        start,
        end: start + quote.length,
        quote,
        source: 'explicit',
      });
    }
    for (const hit of text.matchAll(/\bgd-\d{4}-[a-z]+\d+(?:-\d+-\d+)?\b/giu))
      add(
        hit[0].split('-').length > 3 ? 'sessionId' : 'eventId',
        hit[0].toLowerCase(),
        hit.index,
        hit[0],
      );
    for (const hit of text.matchAll(/(?:拍品编号|lot[_ ]?id)\s*[：:#]?\s*([1-9]\d{0,18})(?!\d)/giu))
      add('lotId', hit[1]!, hit.index, hit[0]);
    for (const hit of text.matchAll(
      /(?:(?:仅限|只限|仅适用于?|只适用于?|专用于|适用渠道[：:]|适用对象[：:])[^，。；！？\n]{1,80}|(?:委托人|卖方|买受人)专用)/gu,
    )) {
      for (const [field, key, re] of labels) {
        for (const m of hit[0].matchAll(re)) add(field, key, hit.index + m.index, m[0]);
      }
    }
  }
  return found;
}
