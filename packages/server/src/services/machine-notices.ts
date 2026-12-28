import type { MessageAuthor, MessageOrigin } from './discord-authors.js';

/** People who write in Buzz, by public key. Every other sender there is an agent. */
const BUZZ_PEOPLE: Record<string, string> = {
  'bcba84a083c53a35409a1500263346a2521061bf727e02a314ec00e9d0d71a67': 'Jeremy',
};

export interface PromptMemory extends MessageAuthor {
  content: string;
  source_ref?: string;
  origin?: MessageOrigin;
}

const MAX_REPLY_CONTEXT_CHARS = 300;

interface BuzzEvent {
  id?: string;
  pubkey?: string;
  content?: string;
  created_at?: number;
  /** Added by our subscriber when the message is a reply. */
  _thread_context?: { messages?: Array<{ author?: string; text?: string }> };
}

function lastAgentMessage(event: BuzzEvent): string | undefined {
  const people = Object.values(BUZZ_PEOPLE).map((name) => name.toLowerCase());
  const last = event._thread_context?.messages?.filter((message) => !people.includes(message.author?.toLowerCase() ?? '')).at(-1);
  return last?.text && `${last.author}: ${last.text}`.replace(/\s+/g, ' ').slice(0, MAX_REPLY_CONTEXT_CHARS);
}

function buzzMemory(notice: string): PromptMemory | null {
  // The payload is indented JSON, so the first brace at the start of a line closes it.
  const json = notice.match(/^payload:\s*\n(\{[\s\S]*?^\})/m)?.[1];
  let event: BuzzEvent | undefined;
  try {
    event = json ? JSON.parse(json) : undefined;
  } catch {
    // Damaged on the way in; handled below.
  }
  if (event) {
    const author = event.pubkey && BUZZ_PEOPLE[event.pubkey];
    if (!author || !event.content?.trim()) return null;
    const channel = notice.match(/^route: (\S+)/m)?.[1] ?? 'unknown';
    return {
      content: event.content.trim(),
      author,
      author_id: event.pubkey,
      source_ref: `buzz:${channel}:${event.id}`,
      origin: { place: 'Buzz', at: event.created_at && event.created_at * 1000, ref: `event ${event.id}`, replyingTo: lastAgentMessage(event) },
    };
  }
  // Unreadable, but the summary still says who wrote it. Keep a person's message rather than lose it.
  const sender = notice.match(/^summary: Buzz message from ([0-9a-f]{12})/m)?.[1];
  const person = sender && Object.entries(BUZZ_PEOPLE).find(([key]) => key.startsWith(sender));
  return person ? { content: notice.trim(), author: person[1], author_id: person[0], origin: { place: 'Buzz' } } : null;
}

/**
 * What to remember from a prompt a machine wrote, or null when a person wrote it. Background-task
 * notices, restarts and events hold nothing worth keeping, except what a person said in Buzz.
 */
export function memoriesFromNotice(prompt: string): PromptMemory[] | null {
  const text = prompt.trim();
  if (text.startsWith('<task-notification>')) {
    const rest = text.replace(/<task-notification>[\s\S]*?<\/task-notification>/g, '').trim();
    return rest ? [{ content: rest }] : [];
  }
  if (text.startsWith('[Runtime Handoff]')) return [];
  if (!/^\[Event Inbox\] New \S+ event for /.test(text)) return null;
  return text
    .split(/^(?=\[Event Inbox\] New \S+ event for )/m)
    .filter((notice) => /^type: buzz\.message$/m.test(notice))
    .map(buzzMemory)
    .filter((memory) => memory !== null);
}
