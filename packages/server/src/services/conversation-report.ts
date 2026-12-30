import fs from 'fs';
import path from 'path';
import {
  DAILY_LIMIT_USD, failedRuns, MAX_FAILED_RUNS, minute, readAll, spentToday, write, type Judged, type WaitingMessage,
} from './conversation-job.js';

/** What the subscribers logged about one of the person's messages. */
export interface LogLine { ts: string | number; event: string; id?: string; channel?: string; reason?: string }

/** Both mean that the message reached the agent; the second, that only the eyes under it are missing. */
const RECEIVED = ['receipt_reacted', 'receipt_failed'];
const RECORDED = 'conversation_recorded', LEFT_OUT = 'conversation_left_out', NOT_RECORDED = 'conversation_not_recorded';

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
  const unsaved = open.filter((item) => item.saved < item.plan.save.length).length;
  const review = open.flatMap((item) => item.plan.review.map((fact) =>
    `- ${item.owner}: ${fact.text}\n  Why: ${fact.reason}. Message ${fact.from.join(', ')}`));
  const oldest = waiting.length ? `, the oldest from ${minute(Math.min(...waiting.map((message) => message.at)))}` : '';

  const body = [
    `**Messages in the last 24 hours:** ${received.size} received, ${recorded.size} stored for review, ${leftOut.size} left out on purpose, ${lost.length} missing.`,
    ...(lost.length ? [`Missing: ${lost.join(', ')}`] : []),
    ...[...reasons].map(([reason, ids]) => `- ${ids.size}: ${reason}`),
    '',
    `**Since the last report:** ${open.length} conversations read, ${open.reduce((sum, item) => sum + item.saved, 0)} facts saved, ${review.length} to decide.`,
    ...(unsaved ? [`**Not fully saved yet:** ${unsaved} conversations. The next run tries again.`] : []),
    `**Waiting:** ${waiting.length} messages${oldest}.`,
    `**Spent today:** ${(spentToday(folder, now) * 100).toFixed(1)} of ${DAILY_LIMIT_USD * 100} cents.`,
    ...(setAside.length ? [`**Failed ${MAX_FAILED_RUNS} times and set aside:** ${setAside.join(', ')}`] : []),
    ...(review.length ? ['', '**To decide:**', ...review] : []),
  ].join('\n');

  return {
    subject: `Buzz conversations: ${review.length} to decide, ${lost.length} missing`,
    body,
    // Only once the mail is out, so that a mail that fails is made again.
    done: () => {
      for (const item of open) {
        if (item.saved >= item.plan.save.length) write(path.join(folder, 'judged', `${item.key}.json`), { ...item, reported: true });
      }
    },
  };
}

/** Lines of every subscriber's log. A half-written last line is skipped. */
export function readLogs(folder: string): LogLine[] {
  const folders = [folder, ...fs.readdirSync(folder, { withFileTypes: true }).filter((item) => item.isDirectory()).map((item) => path.join(folder, item.name))];
  return folders.map((item) => path.join(item, 'subscriber.jsonl')).filter((file) => fs.existsSync(file))
    .flatMap((file) => fs.readFileSync(file, 'utf8').split('\n').flatMap((line) => {
      try { return [JSON.parse(line) as LogLine]; } catch { return []; }
    }));
}
