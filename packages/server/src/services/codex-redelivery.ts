/**
 * Redelivers submissions that codex recorded and then refused on the usage limit AFTER they
 * were acked (queued behind a busy turn, or submitted by the audit's Enter). Their source
 * inbox will never send them again, so this queue is the only way back. It waits out the
 * hold, then sends each through the normal injection path; a refusal or deferral puts it
 * back, and a bounded number of failures is reported rather than retried forever.
 */
import type { AuditedSubmission } from './codex-delivery-audit.js';

export interface CodexRedeliveryOptions {
  isHeld: () => boolean;
  /** The normal gated delivery. Throws when codex cannot take it now. */
  deliver: (submission: AuditedSubmission) => Promise<void>;
  onGiveUp: (submission: AuditedSubmission, attempts: number, error: unknown) => void;
  log?: (line: string) => void;
  maxAttempts?: number;
}

export interface CodexRedelivery {
  add(submission: AuditedSubmission): void;
  /** Sends at most one queued submission, and only when no hold is on. */
  tick(): Promise<void>;
  size(): number;
}

export function createCodexRedelivery(options: CodexRedeliveryOptions): CodexRedelivery {
  const log = options.log ?? (() => {});
  const maxAttempts = options.maxAttempts ?? 10;
  const queue: { submission: AuditedSubmission; attempts: number }[] = [];
  let inFlight = false;

  return {
    add(submission) {
      if (queue.some((entry) => entry.submission.id === submission.id && entry.submission.label === submission.label)) return;
      queue.push({ submission, attempts: 0 });
      log(`codex redelivery queued ${submission.label} ${submission.id} (refused on the usage limit after ack)`);
    },
    async tick() {
      if (inFlight || queue.length === 0 || options.isHeld()) return;
      const entry = queue.shift()!;
      inFlight = true;
      entry.attempts += 1;
      try {
        await options.deliver(entry.submission);
        log(`codex redelivery sent ${entry.submission.label} ${entry.submission.id} (attempt ${entry.attempts})`);
      } catch (error) {
        if (entry.attempts >= maxAttempts) {
          log(`codex redelivery GAVE UP on ${entry.submission.label} ${entry.submission.id} after ${entry.attempts} attempts: ${String(error)}`);
          try {
            options.onGiveUp(entry.submission, entry.attempts, error);
          } catch (reportError) {
            log(`codex redelivery give-up report failed: ${String(reportError)}`);
          }
        } else {
          queue.unshift(entry);
          log(`codex redelivery of ${entry.submission.label} ${entry.submission.id} not taken (attempt ${entry.attempts}); kept: ${String(error)}`);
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
