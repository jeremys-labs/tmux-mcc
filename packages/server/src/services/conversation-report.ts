import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  DAILY_LIMIT_USD, failedRuns, isOff, MAX_FAILED_RUNS, minute, saveFacts, spentToday, type JobDependencies, type Judged, type WaitingMessage,
} from './conversation-job.js';
import { settleCopies, type SetCopy } from './conversation-copies.js';
import { readAll, write } from './conversation-folder.js';
import { redactString } from './open-brain-hook-helpers.js';

/** What the subscribers logged about one of the person's messages. */
export interface LogLine { ts: string | number; event: string; id?: string; channel?: string; reason?: string }

/** Both mean that the message reached the agent; the second, that only the eyes under it are missing. */
const RECEIVED = ['receipt_reacted', 'receipt_failed'];
const RECORDED = 'conversation_recorded', LEFT_OUT = 'conversation_left_out', NOT_RECORDED = 'conversation_not_recorded';

const SHOWN_MISSING = 10;

/** What a person calls a fact that waits for a decision. One message can hold several, so its id won't do. */
const nameOf = (item: Judged, fact: { text: string }) => createHash('sha256').update(`${item.key}\n${fact.text}`).digest('hex').slice(0, 8);

/** The daily mail to Isla: whether every message arrived, what it cost, and what a person has to decide. */
export function dailyReport(folder: string, log: LogLine[], now: Date): { subject: string; body: string; done: () => void } {
  const since = now.getTime() - 24 * 3_600_000;
  const recent = log.filter((line) => (typeof line.ts === 'number' ? line.ts * 1000 : Date.parse(line.ts)) >= since);
  const idsOf = (...events: string[]) => new Set(recent.filter((line) => events.includes(line.event) && line.id).map((line) => line.id!));
  const received = idsOf(...RECEIVED), recorded = idsOf(RECORDED), leftOut = idsOf(LEFT_OUT);
  const lost = [...received].filter((id) => !recorded.has(id) && !leftOut.has(id));

  // By message, because several agents can log the same one.
  const reasons = new Map<string, Set<string>>();
  for (const line of recent) {
    if (line.event !== LEFT_OUT && line.event !== NOT_RECORDED) continue;
    const reason = `${line.reason ?? 'no reason given'} (channel ${line.channel?.slice(0, 8) ?? 'unknown'})`;
    reasons.set(reason, (reasons.get(reason) ?? new Set()).add(line.id ?? line.ts.toString()));
  }

  const open = readAll<Judged>(path.join(folder, 'judged')).filter((item) => !item.reported);
  const waiting = readAll<WaitingMessage>(path.join(folder, 'waiting'));
  const setAside = waiting.filter((message) => failedRuns(folder, message.id) >= MAX_FAILED_RUNS).map((message) => message.id);
  const unsaved = open.filter((item) => item.ids.length < item.plan.save.length).length;
  const review = open.flatMap((item) => item.plan.review.map((fact) =>
    `- ${nameOf(item, fact)}, ${item.owner}: ${fact.text}\n  Why: ${fact.reason}. Message ${fact.from.join(', ')}`));
  const oldest = waiting.length ? `, the oldest from ${minute(Math.min(...waiting.map((message) => message.at)))}` : '';

  const lastRunFile = path.join(folder, 'last-run');
  const lastRun = fs.existsSync(lastRunFile) ? JSON.parse(fs.readFileSync(lastRunFile, 'utf8')) as { at: string; stopped: string | null; errors: string[] } : null;
  let spent: string;
  try { spent = (spentToday(folder, now) * 100).toFixed(1); } catch { spent = 'AN UNREADABLE AMOUNT, so the job stands still,'; }

  const body = [
    ...(isOff(folder) ? ['**The job is switched off.** Messages are still collected.', ''] : []),
    `**Messages in the last 24 hours:** ${received.size} received, ${recorded.size} stored for review, ${leftOut.size} left out on purpose, ${lost.length} missing.`,
    ...(lost.length ? [`Missing: ${lost.slice(0, SHOWN_MISSING).map((id) => id.slice(0, 12)).join(', ')}${lost.length > SHOWN_MISSING ? `, and ${lost.length - SHOWN_MISSING} more` : ''}`] : []),
    ...[...reasons].map(([reason, ids]) => `- ${ids.size}: ${reason}`),
    '',
    `**Since the last report:** ${open.length} conversations read, ${open.reduce((sum, item) => sum + item.ids.length, 0)} facts saved, ${review.length} to decide.`,
    ...(unsaved ? [`**Not fully saved yet:** ${unsaved} conversations. The next run tries again.`] : []),
    `**Waiting:** ${waiting.length} messages${oldest}.`,
    `**Last run:** ${lastRun ? `${minute(Date.parse(lastRun.at) / 1000)}, ${[lastRun.stopped ?? 'finished', ...lastRun.errors].join('; ')}` : 'NONE YET'}.`,
    `**Spent today:** ${spent} of ${DAILY_LIMIT_USD * 100} cents.`,
    ...(setAside.length ? [`**Failed ${MAX_FAILED_RUNS} times and set aside:** ${setAside.join(', ')}`] : []),
    ...(review.length ? ['', '**To decide** (`keep ID ["better words"]` saves one; the rest needs nothing):', ...review] : []),
  ].join('\n');

  return {
    subject: `Buzz conversations: ${review.length} to decide, ${lost.length} missing`,
    body,
    // Only once the mail is out, so that a mail that fails is made again.
    done: () => {
      for (const item of open) {
        if (item.ids.length >= item.plan.save.length) write(path.join(folder, 'judged', `${item.key}.json`), { ...item, reported: true });
      }
    },
  };
}

/** Everything the job decided since a day (YYYY-MM-DD, or all), next to the messages it came from. */
export function listSaved(folder: string, since = ''): string {
  const items = readAll<Judged>(path.join(folder, 'judged')).filter((item) => minute(Date.parse(item.judgedAt) / 1000) >= since)
    .sort((a, b) => a.judgedAt.localeCompare(b.judgedAt));
  const count = items.reduce((sum, item) => sum + item.ids.length, 0);
  return [`${items.length} conversations, ${count} facts saved`, ...items.flatMap((item) => [
    '', `## ${item.owner}, read ${minute(Date.parse(item.judgedAt) / 1000)}`,
    ...item.messages.map((message) => `> ${message.id.slice(0, 8)}, ${message.author}, ${minute(message.at)}: ${message.text.replace(/\n/g, '\n> ')}`),
    '',
    ...item.plan.save.map((fact, n) => {
      const id = item.ids[n];
      const state = !id ? 'NOT YET SAVED' : item.removed?.includes(id) ? 'REMOVED' : 'saved';
      return `- ${state}: ${fact.text} [from ${fact.from.map((from) => from.slice(0, 8)).join(', ')}; memory ${id ?? 'none'}]`;
    }),
    ...item.plan.review.map((fact) => `- to decide, ${nameOf(item, fact)}: ${fact.text} (${fact.reason}) [from ${fact.from.map((from) => from.slice(0, 8)).join(', ')}]`),
    ...(item.plan.save.length + item.plan.review.length ? [] : ['- nothing kept']),
  ])].join('\n');
}

/**
 * Saves a fact that waited for a decision, in better words if given. It joins the facts the job saves by itself,
 * so list and remove know it, and the next run finishes a saving that fails here.
 */
export async function keepFact(folder: string, name: string, words: string | undefined, save: JobDependencies['save']): Promise<{ owner: string; text: string; id: string }> {
  for (const item of readAll<Judged>(path.join(folder, 'judged'))) {
    const fact = item.plan.review.find((held) => nameOf(item, held) === name);
    if (!fact) continue;
    const text = words === undefined ? fact.text : redactString(words.trim());
    if (!text) throw new Error('The new words are empty.');
    item.plan.review = item.plan.review.filter((held) => held !== fact);
    item.plan.save.push({ text, from: fact.from, topic: 'kept by a person' });
    write(path.join(folder, 'judged', `${item.key}.json`), item);
    await saveFacts(item, { folder, save });
    return { owner: item.owner, text, id: item.ids.at(-1)! };
  }
  throw new Error(`Nothing waits for a decision under ${name}. The command list shows what does.`);
}

/**
 * Takes one saved memory, or all of them, out of the agents' search, and makes the hook's copies of those
 * messages active again. OB1 keeps the text, so this can be undone. Repeating it finishes what failed.
 */
export async function removeSaved(folder: string, which: string, reject: (owner: string, id: string) => Promise<void>, setCopy: SetCopy): Promise<{ removed: number; broughtBack: number; errors: string[] }> {
  let removed = 0;
  const errors: string[] = [];
  for (const item of readAll<Judged>(path.join(folder, 'judged'))) {
    const keep = () => write(path.join(folder, 'judged', `${item.key}.json`), item);
    if (which === 'all' && !item.copiesStay) { item.copiesStay = true; keep(); }
    for (const id of item.ids) {
      if ((which !== 'all' && which !== id) || item.removed?.includes(id)) continue;
      try {
        await reject(item.owner, id);
        item.removed = [...item.removed ?? [], id];
        keep();
        removed += 1;
      } catch (error) {
        errors.push(`memory ${id}: ${String(error).slice(0, 200)}`);
      }
    }
  }
  const copies = await settleCopies(folder, setCopy, true);
  return { removed, broughtBack: copies.broughtBack, errors: [...errors, ...copies.errors] };
}

/** Lines of every subscriber's log. A half-written last line is skipped. */
export function readLogs(folder: string): LogLine[] {
  const folders = [folder, ...fs.readdirSync(folder, { withFileTypes: true }).filter((item) => item.isDirectory()).map((item) => path.join(folder, item.name))];
  return folders.map((item) => path.join(item, 'subscriber.jsonl')).filter((file) => fs.existsSync(file))
    .flatMap((file) => fs.readFileSync(file, 'utf8').split('\n').flatMap((line) => {
      try { return [JSON.parse(line) as LogLine]; } catch { return []; }
    }));
}
