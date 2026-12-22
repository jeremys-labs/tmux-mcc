/**
 * Wraps codex prompt injection with the readiness gate plus a bounded unacked-retry budget.
 *
 * The caller acks a delivery only after `deliver` resolves. If the injection window never
 * opens, `deliver` throws {@link CodexInjectionDeferredError} instead of submitting — so the
 * delivery is NOT acked and is redelivered on the next poll. This is retried up to
 * `retryBudget` times; once the budget is spent the prompt is submitted without confirmation
 * (best-effort, at-least-once) rather than being retried forever.
 */

import { formatInjectionLog } from './runtime-log.js';
export class CodexInjectionDeferredError extends Error {
  constructor(label: string, id: string, attempts: number) {
    super(`codex injection deferred for ${label} ${id} (attempt ${attempts})`);
    this.name = 'CodexInjectionDeferredError';
  }
}

/**
 * Codex refused the turn on its usage limit, or a hold from an earlier refusal is still on.
 * A deferral like the one above (not acked, redelivered), but it never spends the retry
 * budget: injecting "without confirmation" into an exhausted limit only loses the message.
 */
export class CodexUsageLimitedError extends CodexInjectionDeferredError {
  constructor(label: string, id: string) {
    super(label, id, 0);
    this.message = `codex usage limit: ${label} ${id} held for redelivery after the reset`;
    this.name = 'CodexUsageLimitedError';
  }
}

export interface CodexInjectionGateOptions {
  /** Resolves 'idle' when the codex TUI is ready to receive input, 'timeout' otherwise. */
  waitForWindow: () => Promise<'idle' | 'timeout'>;
  submit: (prompt: string, id: string, label: string) => Promise<void>;
  /** True while a usage-limit hold is on: deliver refuses before typing anything. */
  isHeld?: () => boolean;
  /** Number of times a delivery may be deferred before it is submitted without confirmation. */
  retryBudget: number;
  /** Prevents best-effort injection during startup, before Codex has reached its first prompt. */
  canInjectWithoutConfirmation?: () => boolean;
  log?: (line: string) => void;
  /**
   * Consecutive never-reached-a-prompt deferrals after which the gate reports a FAULT.
   *
   * The retry budget bounds one delivery; nothing bounded the STATE. "Not ready yet" and
   * "never going to be ready" produced identical log lines forever, which is why Eli sat
   * undeliverable for seven hours on 2026-08-24 with 171,655 readiness lines and no
   * monitoring anywhere firing. A negative result that cannot distinguish not-yet from
   * never is not a signal. Default 25 — several minutes of retries, not a hair trigger.
   */
  neverReadyFaultThreshold?: number;
  /**
   * Routes the FAULT somewhere a human reads. A runtime log is not such a place.
   *
   * 2026-10-01: this FAULT fired correctly 8 times across 5 restarts while every codex agent
   * sat undeliverable for three days, and was read zero times. The detector was never the
   * missing piece — the ROUTE was. A control whose only consumer is a log file is
   * indistinguishable from no control at all.
   *
   * Must never throw into the delivery path: reporting a fault may not create one.
   */
  onFault?: (message: string) => void;
}

export interface CodexDeliverOptions {
  /**
   * Never take the "inject without confirmation" path: a closed window always defers, and
   * neither the retry budget nor the never-ready streak is touched. For redelivery of a
   * message already lost once — typing it into a busy composer is exactly how Jeremy's
   * 2026-12-22 Buzz message was stranded (isla, PR #60).
   */
  windowRequired?: boolean;
}

export interface CodexInjectionGate {
  deliver: (prompt: string, id: string, label: string, opts?: CodexDeliverOptions) => Promise<void>;
}

export function createCodexInjectionGate(options: CodexInjectionGateOptions): CodexInjectionGate {
  const { waitForWindow, submit, retryBudget } = options;
  const canInjectWithoutConfirmation = options.canInjectWithoutConfirmation ?? (() => true);
  const log = options.log ?? (() => {});
  const deferrals = new Map<string, number>();
  const neverReadyFaultThreshold = options.neverReadyFaultThreshold ?? 25;
  let neverReadyStreak = 0;

  return {
    async deliver(prompt, id, label, opts) {
      if (options.isHeld?.()) throw new CodexUsageLimitedError(label, id);
      const window = await waitForWindow();

      if (window === 'timeout' && opts?.windowRequired) {
        log(`codex readiness wait timed out for ${label} ${id}; window required, deferring (no budget spent)`);
        throw new CodexInjectionDeferredError(label, id, 0);
      }
      if (window === 'timeout') {
        const priorDeferrals = deferrals.get(id) ?? 0;
        if (priorDeferrals < retryBudget) {
          const attempts = priorDeferrals + 1;
          deferrals.set(id, attempts);
          log(`codex readiness wait timed out for ${label} ${id}; deferring for retry (attempt ${attempts}/${retryBudget})`);
          throw new CodexInjectionDeferredError(label, id, attempts);
        }
        if (!canInjectWithoutConfirmation()) {
          neverReadyStreak += 1;
          log(`codex readiness budget exhausted for ${label} ${id}, but startup has not reached a prompt; deferring`);
          // Report the STATE once, not the event every time: a line repeated 171,655 times
          // is indistinguishable from noise, which is how this stayed invisible. Delivery
          // semantics are deliberately unchanged — this is a fault report, not a new
          // failure mode, so a bad threshold cannot drop a message.
          if (neverReadyStreak === neverReadyFaultThreshold) {
            const fault =
              `FAULT: codex has not reached a prompt after ${neverReadyStreak} consecutive ` +
              `deferrals; this runtime is not merely busy, it is undeliverable. ` +
              `Nothing will be injected until it reaches a prompt.`;
            log(fault);
            try {
              options.onFault?.(fault);
            } catch (error) {
              log(`FAULT route failed: ${String(error)}`);
            }
          }
          throw new CodexInjectionDeferredError(label, id, priorDeferrals + 1);
        }
        log(`codex readiness budget exhausted for ${label} ${id}; injecting without confirmation`);
      }

      deferrals.delete(id);
      neverReadyStreak = 0;
      // dc-20261001-002: LENGTH, NEVER THE BODY. `log` here is the wrapper's routed sink, so
      // the bound is already applied upstream; what this line owed was to stop writing the
      // prompt itself. This is the site the row named -- there were seven.
      log(formatInjectionLog(label, id, prompt));
      await submit(prompt, id, label);
    },
  };
}
