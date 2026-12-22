/**
 * Holds codex delivery while its usage limit is exhausted, and releases it at the reset.
 *
 * Without this, a limit window silently eats every message that arrives during it: the
 * prompt is submitted, codex refuses the turn in under a second, and the wrapper acks it as
 * delivered (Eli, 2026-12-21 03:27-03:34Z, four mails). With it, the delivery that hit the
 * limit is NOT acked, the pollers stop pulling new work, and both redeliver once the reset
 * time codex printed has passed.
 */

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
/** Re-probe after this long when codex's text gives no parseable reset time. */
export const DEFAULT_UNPARSED_HOLD_MS = 15 * 60_000;
/** Codex rounds the reset to the minute; do not probe a few seconds early. */
const RESET_SLACK_MS = 60_000;
/**
 * A time-only reset is "tomorrow" only once it is this far in the past. Codex prints the
 * minute, and the refusal is parsed a few seconds after it was printed, so "try again at
 * 11:11 PM" read at 23:11:10 still means tonight (Codex review on PR #60).
 */
const ROLLOVER_GRACE_MS = 10 * 60_000;
/** A parsed reset further out than this is treated as a misparse, not a hold. */
const MAX_PARSED_HOLD_MS = 8 * 24 * 60 * 60_000;
/**
 * A hold that starts within this long of the last one ending, and ends within this long of
 * it, is the same outage re-probed: no second notice. Without it an unreadable reset time
 * would mail the operator every 15 minutes for as long as the limit lasts.
 */
const CONTINUATION_MS = 30 * 60_000;

function to24h(hour: number, ampm: string): number {
  const h = hour % 12;
  return ampm.toUpperCase() === 'PM' ? h + 12 : h;
}

/**
 * Codex prints the reset in LOCAL time, in one of two shapes (measured in Eli's rollout):
 *   "... or try again at 11:11 PM."
 *   "... or try again at Dec 19th, 2026 6:51 AM."
 * Returns epoch ms, or null when the text has neither shape.
 */
export function parseUsageLimitResetAt(message: string, nowMs: number): number | null {
  const dated = message.match(/try again at ([A-Za-z]{3})[a-z]* (\d{1,2})(?:st|nd|rd|th)?,? (\d{4}),? (\d{1,2}):(\d{2})\s*([AP]M)/i);
  if (dated) {
    const month = MONTHS.indexOf(dated[1].toLowerCase());
    if (month === -1) return null;
    const at = new Date(Number(dated[3]), month, Number(dated[2]), to24h(Number(dated[4]), dated[6]), Number(dated[5])).getTime();
    return Number.isFinite(at) ? at : null;
  }
  const timeOnly = message.match(/try again at (\d{1,2}):(\d{2})\s*([AP]M)/i);
  if (timeOnly) {
    const now = new Date(nowMs);
    const at = new Date(now.getFullYear(), now.getMonth(), now.getDate(), to24h(Number(timeOnly[1]), timeOnly[3]), Number(timeOnly[2]));
    if (at.getTime() <= nowMs - ROLLOVER_GRACE_MS) at.setDate(at.getDate() + 1);
    return at.getTime();
  }
  return null;
}

export interface CodexUsageLimitHold {
  /** True while delivery must wait. Logs the release once, on the first check past the reset. */
  isHeld(): boolean;
  /** Starts (or extends) a hold from codex's error text. Returns when it ends. */
  hold(message: string): number;
}

export interface CodexUsageLimitHoldOptions {
  now?: () => number;
  log?: (line: string) => void;
  /** Called once per outage, when its first hold starts (re-probes of it are quiet). Must not throw into delivery. */
  onHoldStart?: (untilMs: number, message: string, parsed: boolean) => void;
}

export function createCodexUsageLimitHold(options: CodexUsageLimitHoldOptions = {}): CodexUsageLimitHold {
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  let untilMs: number | null = null;
  let lastUntilMs: number | null = null;

  return {
    isHeld() {
      if (untilMs === null) return false;
      if (now() < untilMs) return true;
      log(`codex usage-limit hold released (reset ${new Date(untilMs).toISOString()} passed); delivery resumes`);
      lastUntilMs = untilMs;
      untilMs = null;
      return false;
    },
    hold(message) {
      const t = now();
      const parsed = parseUsageLimitResetAt(message, t);
      const usable = parsed !== null && parsed + RESET_SLACK_MS > t && parsed - t <= MAX_PARSED_HOLD_MS;
      const next = usable ? parsed + RESET_SLACK_MS : t + DEFAULT_UNPARSED_HOLD_MS;
      const starting = untilMs === null;
      untilMs = Math.max(untilMs ?? 0, next);
      log(`codex usage-limit hold ${starting ? 'started' : 'extended'} until ${new Date(untilMs).toISOString()} (${usable ? 'reset parsed' : 'reset unparsed, re-probe'})`);
      // untilMs > t, so this also means the hold started within CONTINUATION_MS of the last one ending.
      const continuation = lastUntilMs !== null && untilMs - lastUntilMs <= CONTINUATION_MS;
      if (starting && !continuation) {
        try {
          options.onHoldStart?.(untilMs, message, usable);
        } catch (error) {
          log(`codex usage-limit hold notice failed: ${String(error)}`);
        }
      }
      return untilMs;
    },
  };
}
