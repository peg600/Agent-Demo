import { conversationEventSchema, type ConversationEvent } from '@gard/contracts';

// Keep partial lines between network reads. Only advance the caller's durable
// cursor after it has applied a complete event.
export function createConversationEventParser(after = 0) {
  let pending = '';
  let cursor = after;
  let idle = false;
  return {
    get idle() {
      return idle;
    },
    push(chunk: string): ConversationEvent[] {
      pending += chunk;
      const events: ConversationEvent[] = [];
      while (true) {
        const separator = /\r?\n\r?\n/.exec(pending);
        const length = separator?.index ?? pending.length;
        if (length > 131072) throw new Error('Event stream frame too large');
        if (!separator) break;
        const frame = pending.slice(0, length);
        pending = pending.slice(length + separator[0].length);
        let eventName = '';
        let id = '';
        const data: string[] = [];
        for (const line of frame.split(/\r?\n/)) {
          if (line.startsWith(':')) continue;
          const split = line.indexOf(':');
          const field = split < 0 ? line : line.slice(0, split);
          const value = split < 0 ? '' : line.slice(split + 1).replace(/^ /, '');
          if (field === 'event') eventName = value;
          if (field === 'id') id = value;
          if (field === 'data') data.push(value);
        }
        if (eventName === 'idle') idle = true;
        if (eventName !== 'run-event') continue;
        const event = conversationEventSchema.parse(JSON.parse(data.join('\n')));
        if (id !== String(event.conversationSeq)) throw new Error('Unexpected event identity');
        if (event.conversationSeq <= cursor) continue;
        if (event.conversationSeq !== cursor + 1) throw new Error('Event sequence gap');
        cursor = event.conversationSeq;
        events.push(event);
      }
      return events;
    },
  };
}
