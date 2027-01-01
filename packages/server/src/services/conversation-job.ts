import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { settleCopies, type SetCopy } from './conversation-copies.js';
import { readAll, write } from './conversation-folder.js';
import { redactString } from './open-brain-hook-helpers.js';
import {
  answerOf, applyCheck, checkPrompt, conversationPrompt, MAX_ANSWER_TOKENS, mergePlans, planConversation, secondLook,
  type ConversationInput, type ConversationPlan,
} from './conversation-review.js';

/** The most a day may cost. What doesn't fit waits for the next day. */
export const DAILY_LIMIT_USD = 0.15;
/** Below this the job stops, so that searching memory, which uses the same key, always comes first. */
export const KEY_FLOOR_USD = 2;
/** What a call counts for when OpenRouter doesn't say what it cost. */
const UNKNOWN_COST_USD = 0.05;
const QUIET_MS = 60 * 60_000;
const MAX_MESSAGES = 40;
const EARLIER_MESSAGES = 4;
/** A conversation that fails in this many runs is left for a person, so that it can't use up every day's money. */
export const MAX_FAILED_RUNS = 3;
const FINDER = 'anthropic/claude-haiku-5.5', CHECKER = 'anthropic/claude-sonnet-5.6';

/** One message of a person, as the Buzz subscriber leaves it in the folder `waiting`. */
export interface WaitingMessage {
  id: string;
  channel: string;
  /** The first message of the thread, or null for a message outside a thread. */
  root: string | null;
  owner: string;
  author: string;
  /** Seconds since 1970. */
  at: number;
  text: string;
  before?: string;
}

interface Conversation { key: string; messages: WaitingMessage[] }
/** What is known of a conversation once it has been judged. Written before the first fact is saved. */
export interface Judged {
  key: string;
  owner: string;
  judgedAt: string;
  messages: WaitingMessage[];
  plan: ConversationPlan;
  /** The memory of each saved fact, in the order of plan.save. */
  ids: string[];
  removed?: string[];
  /** Everything was taken back, so the hook's copies of these messages are not hidden again. */
  copiesStay?: boolean;
  reported?: boolean;
}

export interface JobDependencies {
  folder: string;
  now: () => Date;
  agentNames: string[];
  keyLeft: () => Promise<number>;
  /** One paid question. `cost` is null when it isn't known. Throws ServiceDown or NoAnswer. */
  ask: (model: string, messages: { role: string; content: string }[]) => Promise<{ response: unknown; cost: number | null }>;
  /** Gives back the id of the memory. Saving the same fact again gives the same id. */
  save: (owner: string, fact: { content: string; sourceRef: string; channel: string }) => Promise<string>;
  setCopy: SetCopy;
}

export interface JobOutcome { judged: number; saved: number; review: number; waiting: number; setAside: number; stopped: string | null; errors: string[] }

class OutOfMoney extends Error {}
/** A request without a usable reply. `cost`: 0 when it is free, null when it may be on the bill but isn't known. */
class Unanswered extends Error {
  constructor(message: string, readonly cost: number | null) { super(message); }
}
/** The service failed, as far as one can tell. It can still be the fault of this one conversation. */
export class ServiceDown extends Unanswered {}
/** The service can't answer this conversation. That counts against it. */
export class NoAnswer extends Unanswered {}

const day = (date: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(date);
export const minute = (seconds: number) => {
  const date = new Date(seconds * 1000);
  return `${day(date)} ${new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit' }).format(date)} ET`;
};

/** Throws when the amount can't be read: not knowing is no reason to spend. */
export function spentToday(folder: string, now: Date): number {
  const file = path.join(folder, 'spent', `${day(now)}.json`);
  if (!fs.existsSync(file)) return 0;
  const spent: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (typeof spent !== 'number') throw new Error(`${file} holds no amount`);
  return spent;
}

/** Switched off, the job neither asks nor saves. Messages are still collected, so none is lost. */
export const isOff = (folder: string): boolean => fs.existsSync(path.join(folder, 'off'));
export function switchJob(folder: string, on: boolean): void {
  if (on) fs.rmSync(path.join(folder, 'off'), { force: true });
  else write(path.join(folder, 'off'), true);
}

export const failedRuns = (folder: string, key: string): number => {
  const file = path.join(folder, 'failed', `${key}.json`);
  return fs.existsSync(file) ? Number(JSON.parse(fs.readFileSync(file, 'utf8'))) : 0;
};

/** A thread is one conversation. Outside threads, an hour of silence ends it. */
export function conversationsOf(messages: WaitingMessage[]): Conversation[] {
  const open = new Map<string, Conversation>();
  const all: Conversation[] = [];
  const roots = new Set(messages.map((message) => message.root));
  for (const message of [...messages].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))) {
    // The message that started a thread doesn't know that it did.
    const root = message.root ?? (roots.has(message.id) ? message.id : null);
    const place = `${message.channel}:${root ?? ''}`;
    const last = open.get(place);
    const goesOn = last && last.messages.length < MAX_MESSAGES
      && (root || (message.at - last.messages.at(-1)!.at) * 1000 <= QUIET_MS);
    if (goesOn) last.messages.push(message);
    else {
      const next = { key: message.id, messages: [message] };
      open.set(place, next);
      all.push(next);
    }
  }
  return all;
}

const isOver = (conversation: Conversation, now: Date) =>
  conversation.messages.length >= MAX_MESSAGES || now.getTime() - conversation.messages.at(-1)!.at * 1000 >= QUIET_MS;

async function judge(conversation: Conversation, earlier: Judged[], dependencies: JobDependencies): Promise<ConversationPlan> {
  const { folder, now } = dependencies;
  const shape = (message: WaitingMessage) => ({ id: message.id, at: minute(message.at), author: message.author, text: message.text, ...(message.before ? { before: message.before } : {}) });
  const root = conversation.messages.at(-1)!.root;
  const same = root ? earlier.filter((item) => item.messages.some((message) => message.id === root || message.root === root)) : [];
  const input: ConversationInput = {
    agent: conversation.messages[0].owner,
    agentNames: dependencies.agentNames,
    messages: conversation.messages.map(shape),
    earlier: same.flatMap((item) => item.messages).sort((a, b) => a.at - b.at).slice(-EARLIER_MESSAGES).map(shape),
    saved: same.flatMap((item) => [...item.plan.save, ...item.plan.review].map((fact) => fact.text)),
  };
  const ask = async <T>(model: string, question: { role: string; content: string }[], read: (answer: Record<string, unknown>) => T): Promise<T> => {
    let failure: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      const spent = spentToday(folder, now());
      if (spent >= DAILY_LIMIT_USD) throw new OutOfMoney();
      // Written down at once: a crash later must not make the day look cheaper than it was.
      const book = (cost: number | null) => write(path.join(folder, 'spent', `${day(now())}.json`), spent + (cost ?? UNKNOWN_COST_USD));
      const { response, cost } = await dependencies.ask(model, question).catch((error: unknown) => {
        if (error instanceof Unanswered) book(error.cost);
        throw error;
      });
      book(cost);
      try {
        return read(answerOf(response as Parameters<typeof answerOf>[0]));
      } catch (error) {
        failure = error;
      }
    }
    throw failure;
  };

  let plan = await ask(FINDER, conversationPrompt(input), (answer) => planConversation(answer, input));
  const rest = secondLook(input, plan);
  if (rest) plan = mergePlans(plan, await ask(FINDER, conversationPrompt(rest, 'second'), (answer) => planConversation(answer, rest)));
  const check = checkPrompt(input, plan);
  return check ? await ask(CHECKER, check, (answer) => applyCheck(answer, input, plan)) : plan;
}

/** Saves what is left of a plan. Each fact carries the ids of the messages it rests on. */
export async function saveFacts(item: Judged, dependencies: Pick<JobDependencies, 'folder' | 'save'>): Promise<number> {
  const file = path.join(dependencies.folder, 'judged', `${item.key}.json`);
  let count = 0;
  while (item.ids.length < item.plan.save.length) {
    const fact = item.plan.save[item.ids.length];
    const last = item.messages.filter((message) => fact.from.includes(message.id)).at(-1)!;
    const id = await dependencies.save(item.owner, {
      // The second line keeps equal facts of two agents apart: OB1 tells memories apart by their text alone.
      content: `${fact.text}\n(${last.author} to ${item.owner} in Buzz, ${minute(last.at)}, message ${fact.from.join(', ')})`,
      sourceRef: `buzz-conversation:${last.channel}:${fact.from.join('+')}`,
      channel: last.channel,
    });
    item.ids.push(id);
    count += 1;
    write(file, item);
  }
  return count;
}

/** Runs `work` unless another process is at it; then null. The system frees the lock when a process dies. */
export async function alone<T>(folder: string, work: () => Promise<T>): Promise<T | null> {
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const lock = new Database(path.join(folder, 'lock.db'), { timeout: 0 });
  try {
    lock.exec('BEGIN EXCLUSIVE');
  } catch (error) {
    lock.close();
    if ((error as { code?: string }).code === 'SQLITE_BUSY') return null;
    throw error;
  }
  try {
    return await work();
  } finally {
    lock.close();
  }
}

/** One run: judges the conversations that are over, oldest first, as far as the money goes. */
export async function runConversationJob(dependencies: JobDependencies): Promise<JobOutcome> {
  const outcome = await alone(dependencies.folder, async () => {
    const result = await run(dependencies);
    write(path.join(dependencies.folder, 'last-run'), { at: dependencies.now().toISOString(), stopped: result.stopped, errors: result.errors });
    return result;
  });
  return outcome ?? { judged: 0, saved: 0, review: 0, waiting: 0, setAside: 0, stopped: 'another run is still going', errors: [] };
}

async function run(dependencies: JobDependencies): Promise<JobOutcome> {
  const { folder, now } = dependencies;
  const outcome: JobOutcome = { judged: 0, saved: 0, review: 0, waiting: 0, setAside: 0, stopped: null, errors: [] };
  const waitingFolder = path.join(folder, 'waiting');
  if (isOff(folder)) return { ...outcome, stopped: 'switched off', waiting: readAll(waitingFolder).length };
  const judged = readAll<Judged>(path.join(folder, 'judged'));
  const done = new Set(judged.flatMap((item) => item.messages.map((message) => message.id)));
  // A run that broke off after judging: the answer is paid for, so only the saving is left.
  for (const id of done) fs.rmSync(path.join(waitingFolder, `${id}.json`), { force: true });
  for (const item of judged) {
    try {
      outcome.saved += await saveFacts(item, dependencies);
    } catch (error) {
      outcome.errors.push(`saving: ${String(error).slice(0, 200)}`);
    }
  }

  const waiting = readAll<WaitingMessage>(waitingFolder).map((message) => {
    const clean = { ...message, text: redactString(message.text), ...(message.before ? { before: redactString(message.before) } : {}) };
    if (clean.text !== message.text || clean.before !== message.before) write(path.join(waitingFolder, `${message.id}.json`), clean);
    return clean;
  });
  // Last time these got no reply. They go last, so that they can't keep the others from their turn.
  const later = (key: string) => path.join(folder, 'later', `${key}.json`);
  const over = conversationsOf(waiting).filter((item) => isOver(item, now()));
  const isLate = (item: Conversation) => Number(fs.existsSync(later(item.key)));
  over.sort((a, b) => isLate(a) - isLate(b));

  const count = (key: string, error: unknown) => {
    write(path.join(folder, 'failed', `${key}.json`), failedRuns(folder, key) + 1);
    outcome.errors.push(`${key.slice(0, 8)}: ${String(error).slice(0, 200)}`);
  };
  // A failed request can be an outage or the fault of one conversation, for example a flagged text. If the
  // conversation right before or after it got an answer, it was the conversation. Two in a row are an outage.
  let suspect: { key: string; error: ServiceDown; answerBefore: boolean } | null = null;
  let answerBefore = false;
  for (const conversation of over) {
    if (isOff(folder)) { outcome.stopped = 'switched off'; break; }
    if (failedRuns(folder, conversation.key) >= MAX_FAILED_RUNS) { outcome.setAside += 1; continue; }
    let spent: number, left: number;
    try {
      spent = spentToday(folder, now());
      left = await dependencies.keyLeft();
      if (Number.isNaN(left)) throw new Error('the balance is not a number');
    } catch (error) {
      outcome.stopped = 'the balance or the amount spent today could not be read';
      outcome.errors.push(String(error).slice(0, 200));
      break;
    }
    if (spent >= DAILY_LIMIT_USD) { outcome.stopped = 'the daily limit is reached'; break; }
    if (left < KEY_FLOOR_USD) { outcome.stopped = `less than ${KEY_FLOOR_USD} dollars left on the key`; break; }
    let answered = false;
    const settleSuspect = () => {
      if (suspect && answered) { count(suspect.key, suspect.error); suspect = null; }
    };
    try {
      const plan = await judge(conversation, judged, {
        ...dependencies,
        ask: async (...question) => {
          const answer = await dependencies.ask(...question);
          answered = true;
          return answer;
        },
      });
      settleSuspect();
      fs.rmSync(later(conversation.key), { force: true });
      const item: Judged = { key: conversation.key, owner: conversation.messages[0].owner, judgedAt: now().toISOString(), messages: conversation.messages, plan, ids: [] };
      write(path.join(folder, 'judged', `${item.key}.json`), item);
      judged.push(item);
      for (const message of item.messages) fs.rmSync(path.join(waitingFolder, `${message.id}.json`), { force: true });
      outcome.judged += 1;
      outcome.review += plan.review.length;
      outcome.saved += await saveFacts(item, dependencies);
    } catch (error) {
      if (error instanceof OutOfMoney) { settleSuspect(); outcome.stopped = 'the daily limit is reached'; break; }
      if (judged.some((item) => item.key === conversation.key)) {
        outcome.errors.push(`saving: ${String(error).slice(0, 200)}`);
      } else {
        // A refusal is a reply too: the service is there.
        if (error instanceof NoAnswer && error.cost === 0) answered = true;
        settleSuspect();
        if (error instanceof ServiceDown || suspect) write(later(conversation.key), true);
        if (suspect) { suspect.answerBefore = false; break; }
        if (error instanceof ServiceDown) suspect = { key: conversation.key, error, answerBefore };
        else count(conversation.key, error);
      }
    }
    answerBefore = answered;
  }
  if (suspect?.answerBefore) count(suspect.key, suspect.error);
  else if (suspect) {
    outcome.stopped ??= 'OpenRouter is not answering';
    outcome.errors.push(suspect.error.message);
  }
  if (!isOff(folder)) {
    const copies = await settleCopies(folder, dependencies.setCopy).catch((error: unknown) => ({ errors: [`copies: ${String(error).slice(0, 200)}`] }));
    outcome.errors.push(...copies.errors);
  }
  outcome.waiting = readAll(waitingFolder).length;
  return outcome;
}
