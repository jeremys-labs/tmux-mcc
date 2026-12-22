/**
 * Redelivers submissions that codex recorded and then refused on the usage limit AFTER they
 * were acked (queued behind a busy turn, or submitted by the audit's Enter). Their source
 * inbox will never send them again, so this queue is the only way back. It waits out the
 * hold, then sends each through the normal injection path with the window REQUIRED (never
 * "without confirmation").
 *
 * Only a real failure spends an attempt: a usage refusal, or an error that is not a
 * deferral. Waiting for a busy codex is not a failure — Eli's turns run 50+ minutes, and an
 * attempt count would give up on a message just for waiting (isla, PR #60). A streak of
 * deferrals has its own AGE bound instead, for a window that never opens.
 *
 * IN MEMORY ONLY: a wrapper restart while entries are queued loses them. Accepted (isla,
 * PR #60); the operator gets no notice of that loss, so do not assume otherwise.
 */
import type { AuditedSubmission } from './codex-delivery-audit.js';

export interface CodexRedeliveryOptions {
  isHeld: () => boolean;
  /** The normal gated delivery, window required. Throws when codex cannot take it now. */
  deliver: (submission: AuditedSubmission) => Promise<void>;
  /** True for "not now, try again" (busy window), false for a real failure. */
  isDeferral: (error: unknown) => boolean;
  onGiveUp: (submission: AuditedSubmission, attempts: number, error: unknown) => void;
  log?: (line: string) => void;
  now?: () => number;
  /** Real failures (usage refusals, errors) before giving up. */
  maxAttempts?: number;
  /** Continuous deferral time before giving up: a window that never opens. */
  maxDeferMs?: number;
}

export interface CodexRedelivery {
  add(submission: AuditedSubmission): void;
  /** Sends at most one queued submission, and only when no hold is on. */
  tick(): Promise<void>;
  size(): number;
}

interface Entry {
  submission: AuditedSubmission;
  attempts: number;
  deferringSinceMs: number | null;
}

export function createCodexRedelivery(options: CodexRedeliveryOptions): CodexRedelivery {
  const log = options.log ?? (() => {});
  const now = options.now ?? Date.now;
  const maxAttempts = options.maxAttempts ?? 10;
  const maxDeferMs = options.maxDeferMs ?? 3 * 60 * 60_000;
  const queue: Entry[] = [];
  let inFlight = false;

  const giveUp = (entry: Entry, error: unknown, why: string) => {
    log(`codex redelivery GAVE UP on ${entry.submission.label} ${entry.submission.id} (${why}): ${String(error)}`);
    try {
      options.onGiveUp(entry.submission, entry.attempts, error);
    } catch (reportError) {
      log(`codex redelivery give-up report failed: ${String(reportError)}`);
    }
  };

  return {
    add(submission) {
      if (queue.some((entry) => entry.submission.id === submission.id && entry.submission.label === submission.label)) return;
      queue.push({ submission, attempts: 0, deferringSinceMs: null });
      log(`codex redelivery queued ${submission.label} ${submission.id} (refused on the usage limit after ack)`);
    },
    async tick() {
      if (inFlight || queue.length === 0 || options.isHeld()) return;
      const entry = queue.shift()!;
      inFlight = true;
      try {
        await options.deliver(entry.submission);
        log(`codex redelivery sent ${entry.submission.label} ${entry.submission.id}`);
      } catch (error) {
        if (options.isDeferral(error)) {
          const t = now();
          entry.deferringSinceMs ??= t;
          if (t - entry.deferringSinceMs >= maxDeferMs) {
            giveUp(entry, error, `window closed for ${Math.round((t - entry.deferringSinceMs) / 60_000)} min`);
          } else {
            queue.unshift(entry);
          }
          return;
        }
        entry.attempts += 1;
        entry.deferringSinceMs = null;
        if (entry.attempts >= maxAttempts) {
          giveUp(entry, error, `${entry.attempts} failed attempts`);
        } else {
          queue.unshift(entry);
          log(`codex redelivery of ${entry.submission.label} ${entry.submission.id} failed (attempt ${entry.attempts}/${maxAttempts}); kept: ${String(error)}`);
        }
      } finally {
        inFlight = false;
      }
    },
    size() {
      return queue.length;
    },
  };
}

const RESUME_SUFFIX = ':resume';

/**
 * How a refused submission comes back. A turn that never acted gets its prompt resent. A turn
 * that ACTED before the refusal (replied, ran a command) gets ONE resume line instead: codex
 * still has the prompt and the partial work in its session, and a resend would repeat what
 * was already done (isla, 2026-12-22). The resume line names the original id so the agent can
 * re-read the message if its context lost it, and every resume of one message shares one id,
 * so the queue's dedupe keeps it to a single line.
 */
export function refusedHandBack(submission: AuditedSubmission, startedWork: boolean): AuditedSubmission {
  if (!startedWork) return submission;
  const original = submission.id.endsWith(RESUME_SUFFIX) ? submission.id.slice(0, -RESUME_SUFFIX.length) : submission.id;
  return {
    prompt:
      `[Wrapper] Your previous turn, for ${submission.label} message ${original}, was cut off by Codex's usage limit before it finished. ` +
      `Continue where you left off. If that message is no longer in your context, look it up by its id: ${original}.`,
    sinceMs: submission.sinceMs,
    label: submission.label,
    id: `${original}${RESUME_SUFFIX}`,
  };
}
