import path from 'path';
import { readAll, writeCopy, type SavedCopy } from './conversation-folder.js';
import type { Judged } from './conversation-job.js';

/** Hides a memory from the agent's search, or makes it active again. */
export type SetCopy = (agent: string, memory: string, hidden: boolean) => Promise<void>;

const place = (agent: string, message: string) => `${agent}:${message}`;

/** The messages that the saved facts stand for, or that hold nothing worth keeping. */
function replaced(judged: Judged[]): Set<string> {
  const all = new Set<string>();
  for (const item of judged) {
    if (item.copiesStay || item.ids.length < item.plan.save.length) continue;
    // A fact that waits for a decision, or was taken back, is in no memory. Its messages still have to be.
    const open = [...item.plan.review, ...item.plan.save.filter((_fact, n) => item.removed?.includes(item.ids[n]))];
    const needed = new Set(open.flatMap((fact) => fact.from));
    for (const { id } of item.messages) if (!needed.has(id)) all.add(place(item.owner, id));
  }
  return all;
}

/**
 * Hides the copies that a judged conversation replaces, and brings back those it no longer does. Only the
 * owner's copies: another agent who got the same message has no fact from it. What fails is tried again next time.
 */
export async function settleCopies(folder: string, setCopy: SetCopy, onlyBringBack = false): Promise<{ hidden: number; broughtBack: number; errors: string[] }> {
  const outcome = { hidden: 0, broughtBack: 0, errors: [] as string[] };
  const hide = replaced(readAll<Judged>(path.join(folder, 'judged')));
  for (const copy of readAll<SavedCopy>(path.join(folder, 'copies'))) {
    const hidden = hide.has(place(copy.agent, copy.message));
    if (hidden === Boolean(copy.hidden) || (hidden && onlyBringBack)) continue;
    try {
      await setCopy(copy.agent, copy.memory, hidden);
      writeCopy(folder, { ...copy, hidden });
      outcome[hidden ? 'hidden' : 'broughtBack'] += 1;
    } catch (error) {
      outcome.errors.push(`copy ${copy.memory}: ${String(error).slice(0, 200)}`);
    }
  }
  return outcome;
}
