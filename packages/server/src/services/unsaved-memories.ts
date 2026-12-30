import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { noteCopy, readAll, write } from './conversation-folder.js';
import { redactString } from './open-brain-hook-helpers.js';

/** A memory OB1 didn't take. The hourly OB1 job sends it again. */
interface Unsaved { args: Record<string, unknown>; since: string; error: string; tries: number; told?: boolean }

const folder = (): string => process.env.UNSAVED_MEMORIES_DIR ?? '/Volumes/Repo-Drive/agent_docs/ops/ob1-local/unsaved';
const MAX_PER_RUN = 60;
/** Two in a row mean that OB1 is in trouble. More calls would only make that worse. */
const MAX_FAILURES_IN_A_ROW = 2;
const TRIES_BEFORE_ALERT = 3;

const fileOf = (args: Record<string, unknown>) =>
  path.join(folder(), `${crypto.createHash('sha256').update(`${args.agent_id}\n${args.content}`).digest('hex').slice(0, 32)}.json`);

/** Called when a save failed. Saving a text twice gives one memory, so it doesn't matter if OB1 took it after all. */
export function keepUnsaved(args: Record<string, unknown>, error: unknown): void {
  const kept = { ...args, content: redactString(String(args.content)) };
  if (fs.existsSync(fileOf(kept))) return;
  write(fileOf(kept), { args: kept, since: new Date().toISOString(), error: String(error).slice(0, 200), tries: 0 } satisfies Unsaved);
}

export interface ResendOutcome { saved: number; waiting: number; stopped: boolean }

/** Sends what is waiting, least tried first, so that one bad memory can't keep the others waiting. */
export async function resendUnsaved(
  save: (args: Record<string, unknown>) => Promise<string | undefined>,
  sendAlert: (alert: { subject: string; body: string }) => Promise<void>,
): Promise<ResendOutcome> {
  const all = readAll<Unsaved>(folder()).sort((a, b) => a.tries - b.tries || a.since.localeCompare(b.since));
  let saved = 0, failures = 0;
  for (const item of all.slice(0, MAX_PER_RUN)) {
    if (failures >= MAX_FAILURES_IN_A_ROW) break;
    try {
      const id = await save(item.args);
      fs.rmSync(fileOf(item.args), { force: true });
      saved += 1;
      failures = 0;
      noteCopy(String(item.args.source_ref), String(item.args.agent_id), id);
    } catch (error) {
      failures += 1;
      item.tries += 1;
      item.error = String(error).slice(0, 200);
      write(fileOf(item.args), item);
    }
  }
  const waiting = readAll<Unsaved>(folder());
  const stuck = waiting.filter((item) => item.tries >= TRIES_BEFORE_ALERT && !item.told);
  if (stuck.length) {
    await sendAlert({
      subject: `OB1: ${stuck.length} memories still not saved`,
      body: [
        `OB1 has refused these at least ${TRIES_BEFORE_ALERT} times. They are kept in ${folder()}, and every hourly run tries again. You get this mail once for each.`,
        '', ...stuck.map((item) => `- ${item.args.agent_id}, ${item.args.source_ref}, since ${item.since}: ${item.error}`),
      ].join('\n'),
    });
    for (const item of stuck) write(fileOf(item.args), { ...item, told: true });
  }
  return { saved, waiting: waiting.length, stopped: failures >= MAX_FAILURES_IN_A_ROW };
}
