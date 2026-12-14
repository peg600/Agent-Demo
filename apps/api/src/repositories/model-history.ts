import type { PoolClient } from 'pg';
import { redactContacts } from '../tools/contact-text.js';

export async function readModelHistory(
  client: PoolClient,
  conversationId: string,
  beforeSequence: number,
) {
  const recent = await client.query<{ role: 'user' | 'assistant'; content: string }>(
    `SELECT role, COALESCE(chat_follow_up, content) AS content FROM app.messages
     WHERE conversation_id = $1 AND sequence < $2 AND role IN ('user', 'assistant')
     ${
       process.env.KNOWLEDGE_RELEASES === 'database'
         ? `AND (role='user' OR (sources='[]'::jsonb AND NOT EXISTS (
         SELECT 1 FROM app.workflow_tasks t WHERE t.run_id=messages.run_id AND t.result->'data' ? 'lots'
       )))`
         : ''
     }
     ORDER BY sequence DESC LIMIT 20`,
    [conversationId, beforeSequence],
  );
  let remaining = 20_000;
  return recent.rows
    .map(({ role, content }) => {
      const safe = redactContacts(content).slice(0, Math.min(4000, remaining));
      remaining -= safe.length;
      return { role, content: safe };
    })
    .filter((turn) => turn.content.length > 0)
    .reverse();
}
