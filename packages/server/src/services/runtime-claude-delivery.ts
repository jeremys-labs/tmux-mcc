import fs from 'fs';
import os from 'os';
import path from 'path';
import { claudeBoxState, readClaudeScreen, type ClaudeScreen } from './claude-composer.js';

export interface EventInboxOrigin {
  source: string;
  payload: unknown;
}

export type ClaudeDeliverySource = 'discord' | 'bluebubbles' | 'handoff' | 'agent-mail' | 'scheduler' | 'event-inbox';

export interface ClaudeIdleGatePolicyInput {
  source: ClaudeDeliverySource;
  eventId?: string;
  event?: EventInboxOrigin;
  attemptHumanEventMidTurn?: (eventId: string, humanOrigin: boolean) => boolean;
  agentPubkeysPath?: string;
}

const DEFAULT_IDLE_TIMEOUT_MS = 90_000;
// Measured 2026-12-28 over a week of typed prompts on nine agents: prompt to session log took
// at most 10.0s when nothing went wrong.
const DEFAULT_RECEIPT_TIMEOUT_MS = 20_000;
const DEFAULT_POLL_MS = 250;
// One look at the screen is not enough: on 2026-12-28 a working agent looked idle for over
// half a second, and the mail typed into that gap was gone.
const DEFAULT_STABLE_MS = 2_000;
const DEFAULT_ENTER_EVERY_MS = 3_000;
// If Claude ever changes its session log, receipts stop matching. Then a message is repeated
// this often and reported, instead of being typed again and again without end.
const DEFAULT_MAX_TYPINGS = 3;
const DEFAULT_BUZZ_AGENT_PUBKEYS = '/Volumes/Repo-Drive/agents/SHARED/buzz/agent-pubkeys.json';
const KNOWN_MACHINE_EVENT_SOURCES = new Set(['github', 'home_assistant']);

export function resolveClaudeProjectDir(cwd: string, configDir?: string): string {
  const root = configDir ?? process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude');
  const slug = path.resolve(cwd).replace(/[^a-zA-Z0-9-]/g, '-');
  return path.join(root, 'projects', slug);
}

export function eventInboxOriginIsHuman(
  event: EventInboxOrigin,
  agentPubkeysPath = process.env.BUZZ_AGENT_PUBKEYS ?? DEFAULT_BUZZ_AGENT_PUBKEYS,
): boolean {
  if (KNOWN_MACHINE_EVENT_SOURCES.has(event.source)) return false;
  if (event.source !== 'buzz') return true;
  const payload = typeof event.payload === 'object' && event.payload !== null
    ? event.payload as Record<string, unknown>
    : undefined;
  const pubkey = typeof payload?.pubkey === 'string' ? payload.pubkey : undefined;
  if (!pubkey) return true;
  try {
    const parsed = JSON.parse(fs.readFileSync(agentPubkeysPath, 'utf8')) as { agents?: Record<string, unknown> };
    const agentPubkeys = new Set(Object.values(parsed.agents ?? {}).filter((value): value is string => typeof value === 'string'));
    return !agentPubkeys.has(pubkey);
  } catch {
    return true;
  }
}

export function claudeIdleGatePolicy(input: ClaudeIdleGatePolicyInput): boolean {
  if (input.source === 'discord' || input.source === 'bluebubbles') return true;
  if (input.source !== 'event-inbox') return false;
  if (!input.eventId || !input.event || !input.attemptHumanEventMidTurn) return false;
  return input.attemptHumanEventMidTurn(
    input.eventId,
    eventInboxOriginIsHuman(input.event, input.agentPubkeysPath),
  );
}

export function createHumanEventAttemptGate(): (eventId: string, humanOrigin: boolean) => boolean {
  const attemptedMidTurn = new Set<string>();
  return (eventId, humanOrigin) => {
    if (!humanOrigin || attemptedMidTurn.has(eventId)) return false;
    attemptedMidTurn.add(eventId);
    return true;
  };
}

function transcriptFiles(projectDir: string): string[] {
  try {
    return fs.readdirSync(projectDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
      .map((entry) => path.join(projectDir, entry.name));
  } catch {
    return [];
  }
}

function contentTexts(content: unknown): string[] {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((part) => {
    if (typeof part !== 'object' || part === null) return [];
    const record = part as Record<string, unknown>;
    return record.type === 'text' && typeof record.text === 'string' ? [record.text] : [];
  });
}

/** Text of a turn Claude has taken in: a user turn, or a queued message it has picked up. */
function receivedTexts(record: Record<string, unknown>): string[] {
  if (record.type === 'user') {
    const message = record.message;
    if (typeof message !== 'object' || message === null) return [];
    const typedMessage = message as Record<string, unknown>;
    if (typedMessage.role !== 'user') return [];
    return contentTexts(typedMessage.content);
  }

  if (record.type === 'attachment') {
    const attachment = record.attachment;
    if (typeof attachment !== 'object' || attachment === null) return [];
    const typedAttachment = attachment as Record<string, unknown>;
    return typedAttachment.type === 'queued_command' ? contentTexts(typedAttachment.prompt) : [];
  }

  return [];
}

/** Claude wraps what it took for pasted text in tags, at any position, also inside an id. */
function withoutPasteTags(text: string): string {
  return text.replace(/\n*<\/?pasted_content[^>]*>\n*/g, '');
}

function squash(text: string): string {
  return withoutPasteTags(text).replace(/\s+/g, '');
}

export type PromptMatcher = (text: string) => boolean;

/** For prompts that carry their own id, such as `| id=msg_… |` or `message_id="…"`. */
export function matchesMarker(marker: string): PromptMatcher {
  const wanted = squash(marker);
  return (text) => squash(text).includes(wanted);
}

/** For prompts without an id (handoffs): the end of the text, the part a cut would lose. */
export function matchesEnding(prompt: string): PromptMatcher {
  return matchesMarker(squash(prompt).slice(-200));
}

/** An event prompt has no answer context before it, so its header must come first. */
export function matchesEvent(eventId: string): PromptMatcher {
  const idLine = new RegExp(`(?:^|\\n)id: ${eventId}(?:\\n|$)`);
  return (text) => text.startsWith('[Event Inbox]') && idLine.test(text);
}

/**
 * - `received`: a turn with this prompt is in the session log.
 * - `queued`: Claude holds it and takes it in when the running step ends. Do not type it again.
 * - `absent`: no trace of it.
 */
export type TranscriptState = 'received' | 'queued' | 'absent';

function parseRecord(line: string): Record<string, unknown> | null {
  try {
    return JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function hasTurn(line: string, matches: PromptMatcher): boolean {
  const record = parseRecord(line);
  return record !== null && receivedTexts(record).some(matches);
}

export interface TranscriptWatch {
  poll(): TranscriptState;
}

/**
 * Follows the session logs from now on. Each poll reads only what was added since the last.
 * With `sentAt` a turn already logged since then counts too: before a restart of the wrapper the
 * message may have got its turn without being acked, and doing its work twice is worse than late.
 */
export function watchTranscripts(projectDir: string, matches: PromptMatcher, sentAt?: string): TranscriptWatch {
  const offsets = new Map<string, number>();
  let state: TranscriptState = 'absent';
  for (const file of transcriptFiles(projectDir)) {
    try {
      const { size, mtimeMs } = fs.statSync(file);
      offsets.set(file, size);
      if (sentAt !== undefined && mtimeMs >= Date.parse(sentAt)) {
        for (const line of fs.readFileSync(file, 'utf8').split('\n')) if (hasTurn(line, matches)) state = 'received';
      }
    } catch {
      // Gone between listing and stat. If it comes back it is read from its start.
    }
  }

  const take = (line: string): void => {
    const record = parseRecord(line);
    if (hasTurn(line, matches)) state = 'received';
    else if (record?.type === 'queue-operation' && record.operation === 'enqueue'
      && typeof record.content === 'string' && matches(record.content)) state = 'queued';
  };

  return {
    poll() {
      for (const file of transcriptFiles(projectDir)) {
        if (state === 'received') break;
        const offset = offsets.get(file) ?? 0;
        let added: Buffer;
        try {
          const size = fs.statSync(file).size;
          if (size <= offset) continue;
          added = Buffer.alloc(size - offset);
          const fd = fs.openSync(file, 'r');
          try {
            added = added.subarray(0, fs.readSync(fd, added, 0, added.length, offset));
          } finally {
            fs.closeSync(fd);
          }
        } catch {
          continue;
        }
        const end = added.lastIndexOf(0x0a) + 1; // a line still being written waits for the next poll
        offsets.set(file, offset + end);
        for (const line of added.subarray(0, end).toString('utf8').split('\n')) {
          if (line) take(line);
          if ((state as TranscriptState) === 'received') break;
        }
      }
      return state;
    },
  };
}

/** Not delivered. The caller must not ack; the next attempt continues where this one stopped. */
export class ClaudeNotDeliveredError extends Error {
  constructor(
    readonly key: string,
    readonly reason: string,
    /** Claude was working: normal waiting, not a fault. */
    readonly busy: boolean,
  ) {
    super(`Claude did not take in ${key}: ${reason}`);
    this.name = 'ClaudeNotDeliveredError';
  }
}

/** It waited for a free moment while a person's message came in. Nothing was typed; it comes again. */
export class ClaudeSteppedAsideError extends ClaudeNotDeliveredError {
  constructor(key: string) {
    super(key, "a person's message goes first", true);
    this.name = 'ClaudeSteppedAsideError';
  }
}

export interface ClaudeDeliveryOptions {
  projectDir: string;
  /** The rendered screen with its colors. Absent outside tmux: no idle check, no Enter again. */
  readScreen?: () => string | null;
  /** Clears the line, types the prompt and presses Enter. */
  typePrompt: (prompt: string) => Promise<void>;
  pressEnter: () => void;
  /** Holds back a person's keystrokes while it runs. */
  exclusive: <T>(run: () => Promise<T>) => Promise<T>;
  /** Counts what a person typed into the window; a change means the box may not be ours. */
  keystrokes: () => number;
  msSinceKeystroke: () => number;
  log?: (line: string) => void;
  idleTimeoutMs?: number;
  receiptTimeoutMs?: number;
  stableMs?: number;
  enterEveryMs?: number;
  pollMs?: number;
  maxTypings?: number;
}

export interface ClaudeDeliveryRequest {
  /** Source and id, e.g. `mail msg_1`. The same key on a retry continues the same delivery. */
  key: string;
  prompt: string;
  matches: PromptMatcher;
  /** When it was sent. Leave out for a message that is brought back on purpose. */
  sentAt?: string;
  /** A person is waiting: type it even while Claude works, and let Claude queue it. */
  bypassIdleGate?: boolean;
  /** For messages no person waits on: true ends the wait for a free moment, before typing. */
  shouldStepAside?: () => boolean;
  onBeforeType?: () => void | Promise<void>;
}

export interface ClaudeDelivery {
  /** Resolves only when the session log shows the turn. Rejects with ClaudeNotDeliveredError. */
  deliver(request: ClaudeDeliveryRequest): Promise<void>;
}

interface Attempt {
  watch: TranscriptWatch;
  typings: number;
  /** What we typed last. A retry brings a prompt with a newer clock and context, not this one. */
  typed: string;
  /** Keystroke count when we last typed. */
  keystrokes: number;
}

/**
 * The one way a prompt gets into Claude. Typing is not delivery: until 2026-12-28 agent mail
 * was acked once it was typed. Nova's Enter did not take, the mail sat in the input box marked
 * as delivered, and nothing else got through for 2h20. That week seven more mails were typed
 * into a working agent and vanished, also acked.
 */
export function createClaudeDelivery(options: ClaudeDeliveryOptions): ClaudeDelivery {
  const { projectDir, readScreen, exclusive, keystrokes, msSinceKeystroke } = options;
  const log = options.log ?? (() => {});
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const receiptTimeoutMs = options.receiptTimeoutMs ?? DEFAULT_RECEIPT_TIMEOUT_MS;
  const stableMs = options.stableMs ?? DEFAULT_STABLE_MS;
  const enterEveryMs = options.enterEveryMs ?? DEFAULT_ENTER_EVERY_MS;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const maxTypings = options.maxTypings ?? DEFAULT_MAX_TYPINGS;
  // Kept between attempts, so a late receipt still counts and nothing is typed twice for it.
  const attempts = new Map<string, Attempt>();

  const look = (): ClaudeScreen | null => (readScreen ? readClaudeScreen(readScreen()) : null);
  const holdsOurs = (screen: ClaudeScreen | null, attempt: Attempt): boolean =>
    screen !== null && attempt.typings > 0 && keystrokes() === attempt.keystrokes
    && claudeBoxState(screen, attempt.typed) === 'ours';
  // A key just pressed may not be on the screen yet, and typing starts by clearing the line.
  const someoneTypes = (): boolean => msSinceKeystroke() < stableMs;
  const canType = (screen: ClaudeScreen | null, bypass: boolean): boolean =>
    !someoneTypes() && (screen === null || (claudeBoxState(screen) === 'empty' && (bypass || !screen.working)));

  const describe = (screen: ClaudeScreen | null, typed: string, state: TranscriptState): string => {
    if (state === 'queued') return 'Claude has it waiting in its queue';
    if (typed === '' && someoneTypes()) return 'someone is typing';
    if (screen === null) return 'no turn in the session log';
    if (screen.working) return 'Claude is working';
    const box = claudeBoxState(screen, typed);
    if (box === 'none') return 'no input box on the screen';
    if (box === 'ours') return 'our text is in the input box';
    if (box === 'other') return 'the input box holds other text';
    return 'no turn in the session log, and the input box is empty';
  };

  /** Waits for a moment to act. `enter`: our text is still in the box from the last attempt. */
  async function waitForTurn(request: ClaudeDeliveryRequest, attempt: Attempt): Promise<'received' | 'type' | 'enter'> {
    const deadline = Date.now() + idleTimeoutMs;
    let readySince: number | null = null;
    for (;;) {
      const state = attempt.watch.poll();
      if (state === 'received') return 'received';
      const screen = look();
      if (state === 'absent') {
        if (holdsOurs(screen, attempt)) return 'enter';
        if (attempt.typings < maxTypings && canType(screen, Boolean(request.bypassIdleGate))) {
          readySince ??= Date.now();
          if (screen === null || request.bypassIdleGate || Date.now() - readySince >= stableMs) return 'type';
        } else {
          readySince = null;
        }
      }
      if (request.shouldStepAside?.()) throw new ClaudeSteppedAsideError(request.key);
      if (Date.now() >= deadline) {
        const reason = state === 'absent' && attempt.typings >= maxTypings
          ? `typed ${attempt.typings} times without a turn in the session log`
          : describe(screen, attempt.typed, state);
        throw new ClaudeNotDeliveredError(request.key, reason, screen?.working ?? false);
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  async function typeOnce(request: ClaudeDeliveryRequest, attempt: Attempt): Promise<void> {
    await exclusive(async () => {
      // Look again now that a person's keys are held back: the screen may have changed.
      const screen = look();
      if (!canType(screen, Boolean(request.bypassIdleGate))) {
        throw new ClaudeNotDeliveredError(request.key, describe(screen, attempt.typed, 'absent'), screen?.working ?? false);
      }
      // Counted before the hook: it can take seconds, and keys held back meanwhile land in the box after our text.
      const before = keystrokes();
      await request.onBeforeType?.();
      if (keystrokes() !== before) throw new ClaudeNotDeliveredError(request.key, 'someone is typing', false);
      attempt.typings += 1;
      attempt.typed = request.prompt;
      attempt.keystrokes = before;
      await options.typePrompt(request.prompt);
    });
  }

  /** Presses Enter only when the box holds exactly what we typed and nobody touched it. */
  async function enterAgain(request: ClaudeDeliveryRequest, attempt: Attempt): Promise<void> {
    await exclusive(async () => {
      if (!holdsOurs(look(), attempt)) return;
      log(`${request.key} is still in the input box; pressing Enter again`);
      options.pressEnter();
    });
  }

  return {
    async deliver(request) {
      const attempt = attempts.get(request.key)
        ?? { watch: watchTranscripts(projectDir, request.matches, request.sentAt), typings: 0, typed: '', keystrokes: 0 };
      attempts.set(request.key, attempt);

      const next = await waitForTurn(request, attempt);
      if (next === 'type') await typeOnce(request, attempt);
      if (next === 'enter') await enterAgain(request, attempt);

      const deadline = Date.now() + receiptTimeoutMs;
      let enterAt = Date.now() + enterEveryMs;
      for (;;) {
        const state = attempt.watch.poll();
        if (state === 'received') {
          attempts.delete(request.key);
          return;
        }
        if (Date.now() >= deadline) {
          const screen = look();
          throw new ClaudeNotDeliveredError(request.key, describe(screen, attempt.typed, state), screen?.working ?? false);
        }
        if (state === 'absent' && Date.now() >= enterAt) {
          enterAt = Date.now() + enterEveryMs;
          await enterAgain(request, attempt);
        }
        await new Promise((resolve) => setTimeout(resolve, pollMs));
      }
    },
  };
}
