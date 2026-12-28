import type { MessageAuthor } from './discord-authors.js';

/** People who write in Buzz, by public key. Every other sender there is an agent. */
const BUZZ_PEOPLE: Record<string, string> = {
  'bcba84a083c53a35409a1500263346a2521061bf727e02a314ec00e9d0d71a67': 'Jeremy',
};

export interface PromptMemory extends MessageAuthor {
  content: string;
  source_ref?: string;
}

function buzzMemory(notice: string): PromptMemory | null {
  // The payload is indented JSON, so the first brace at the start of a line closes it.
  const json = notice.match(/^payload:\s*\n(\{[\s\S]*?^\})/m)?.[1];
  let event: { id?: string; pubkey?: string; content?: string } | undefined;
  try {
    event = json ? JSON.parse(json) : undefined;
  } catch {
    // Damaged on the way in; handled below.
  }
  if (event) {
    const author = event.pubkey && BUZZ_PEOPLE[event.pubkey];
    if (!author || !event.content?.trim()) return null;
    const channel = notice.match(/^route: (\S+)/m)?.[1] ?? 'unknown';
    return { content: event.content.trim(), author, author_id: event.pubkey, source_ref: `buzz:${channel}:${event.id}` };
  }
  // Unreadable, but the summary still says who wrote it. Keep a person's message rather than lose it.
  const sender = notice.match(/^summary: Buzz message from ([0-9a-f]{12})/m)?.[1];
  const person = sender && Object.entries(BUZZ_PEOPLE).find(([key]) => key.startsWith(sender));
  return person ? { content: notice.trim(), author: person[1], author_id: person[0] } : null;
}

/**
 * What to remember from a prompt a machine wrote, or null when a person wrote it. Background-task
 * notices and events hold nothing worth keeping, except what a person said in Buzz.
 */
export function memoriesFromNotice(prompt: string): PromptMemory[] | null {
  const text = prompt.trim();
  if (text.startsWith('<task-notification>')) {
    const rest = text.replace(/<task-notification>[\s\S]*?<\/task-notification>/g, '').trim();
    return rest ? [{ content: rest }] : [];
  }
  if (!/^\[Event Inbox\] New \S+ event for /.test(text)) return null;
  return text
    .split(/^(?=\[Event Inbox\] New \S+ event for )/m)
    .filter((notice) => /^type: buzz\.message$/m.test(notice))
    .map(buzzMemory)
    .filter((memory) => memory !== null);
}
