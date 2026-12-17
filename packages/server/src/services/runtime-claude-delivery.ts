import fs from 'fs';
import os from 'os';
import path from 'path';

export interface ClaudeIdleWaitOptions {
  readScreen: () => string | null;
  timeoutMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface ClaudeTranscriptCursor {
  projectDir: string;
  offsets: Map<string, number>;
}

export interface ClaudeReceiptWaitOptions {
  timeoutMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface ClaudeEventDeliveryOptions {
  readScreen?: () => string | null;
  projectDir: string;
  eventId: string;
  submit: () => Promise<void>;
  idleTimeoutMs?: number;
  receiptTimeoutMs?: number;
  pollMs?: number;
  bypassIdleGate?: boolean;
  receiptCursor?: ClaudeTranscriptCursor;
}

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
// Measured 2026-12-16 across 285 consumed event-inbox turns: max PTY-submit to
// transcript receipt gap 3.270s, p95 0.666s. Twenty seconds retains >6x margin
// for the one allowed mid-turn attempt as well as ordinary idle delivery.
const DEFAULT_RECEIPT_TIMEOUT_MS = 20_000;
const DEFAULT_POLL_MS = 250;
const DEFAULT_BUZZ_AGENT_PUBKEYS = '/Volumes/Repo-Drive/agents/SHARED/buzz/agent-pubkeys.json';
const KNOWN_MACHINE_EVENT_SOURCES = new Set(['github', 'home_assistant']);

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Claude shows the composer while working too. It is idle only when the prompt is visible
 * and the active-turn interrupt affordance is absent. */
export function claudeScreenIsIdle(screen: string | null): boolean {
  if (screen === null) return false;
  const lines = screen.split('\n');
  const viewportTail = lines.slice(-8);
  const hasPrompt = viewportTail.some((line) => /^\s*❯(?:\s|$)/u.test(line));
  return hasPrompt && !viewportTail.some((line) => /esc to interrupt/i.test(line));
}

export async function waitForClaudeIdle(options: ClaudeIdleWaitOptions): Promise<void> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const deadline = now() + timeoutMs;

  for (;;) {
    if (claudeScreenIsIdle(options.readScreen())) return;
    if (now() >= deadline) throw new Error(`Claude idle prompt not visible after ${timeoutMs}ms`);
    await sleep(pollMs);
  }
}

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

export function snapshotClaudeTranscripts(projectDir: string): ClaudeTranscriptCursor {
  const offsets = new Map<string, number>();
  for (const file of transcriptFiles(projectDir)) {
    try {
      offsets.set(file, fs.statSync(file).size);
    } catch {
      // A session can rotate between listing and stat. A new file is read from byte zero later.
    }
  }
  return { projectDir, offsets };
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

function eventInboxTexts(record: Record<string, unknown>): string[] {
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
    return typedAttachment.type === 'queued_command' && typeof typedAttachment.prompt === 'string'
      ? [typedAttachment.prompt]
      : [];
  }

  return [];
}

function isEventInboxConsumption(line: string, eventId: string): boolean {
  let record: Record<string, unknown>;
  try {
    record = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return false;
  }
  // Event-inbox prompts are not prefixed with answer context, so the marker is the
  // first text in both ordinary user turns and consumed queued-command attachments.
  return eventInboxTexts(record).some((text) =>
    text.startsWith('[Event Inbox]') && new RegExp(`(?:^|\\n)id: ${eventId}(?:\\n|$)`).test(text));
}

export function claudeTranscriptHasEventReceipt(cursor: ClaudeTranscriptCursor, eventId: string): boolean {
  for (const file of transcriptFiles(cursor.projectDir)) {
    const offset = cursor.offsets.get(file) ?? 0;
    let size: number;
    try {
      size = fs.statSync(file).size;
    } catch {
      continue;
    }
    if (size <= offset) continue;
    const length = size - offset;
    const fd = fs.openSync(file, 'r');
    try {
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, offset);
      if (buffer.toString('utf8').split('\n').some((line) => isEventInboxConsumption(line, eventId))) {
        return true;
      }
    } finally {
      fs.closeSync(fd);
    }
  }
  return false;
}

export async function waitForClaudeEventReceipt(
  cursor: ClaudeTranscriptCursor,
  eventId: string,
  options: ClaudeReceiptWaitOptions = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_RECEIPT_TIMEOUT_MS;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const deadline = now() + timeoutMs;

  for (;;) {
    if (claudeTranscriptHasEventReceipt(cursor, eventId)) return;
    if (now() >= deadline) throw new Error(`Claude transcript did not consume event-inbox ${eventId} after ${timeoutMs}ms`);
    await sleep(pollMs);
  }
}

/** The event-inbox delivery boundary: terminal submission is not success. Success requires
 * a matching user turn in Claude's transcript, which is what allows the caller to ACK. */
export async function deliverClaudeEventWithReceipt(options: ClaudeEventDeliveryOptions): Promise<void> {
  const cursor = options.receiptCursor ?? snapshotClaudeTranscripts(options.projectDir);
  if (claudeTranscriptHasEventReceipt(cursor, options.eventId)) return;
  if (options.readScreen && !options.bypassIdleGate) {
    await waitForClaudeIdle({
      readScreen: options.readScreen,
      timeoutMs: options.idleTimeoutMs,
      pollMs: options.pollMs,
    });
  }
  if (claudeTranscriptHasEventReceipt(cursor, options.eventId)) return;
  await options.submit();
  await waitForClaudeEventReceipt(cursor, options.eventId, {
    timeoutMs: options.receiptTimeoutMs,
    pollMs: options.pollMs,
  });
}
