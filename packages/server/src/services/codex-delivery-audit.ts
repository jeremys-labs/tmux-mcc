/**
 * Follows every codex submission whose OUTCOME was not known when submit returned, until the
 * transcript shows it: recorded and working (done), recorded and refused on the usage limit
 * (handed back for redelivery), or never recorded (nudged once, then reported).
 *
 * The stranded clocks run on IDLE time, not age: codex records a queued prompt when the
 * running turn ends, and Eli's turns routinely run past 10 minutes. Unrecorded-while-busy is
 * normal; unrecorded-while-idle is stranded. Age alone pages on healthy agents (isla, PR #60
 * review). One bound on age remains, for a readiness gate that wrongly reads busy forever.
 *
 * Receipt alone is not success (Codex review, PR #60): a prompt queued behind a busy turn can
 * be recorded and then refused on the usage limit. It was acked at submit, so nothing else
 * will ever redeliver it; `onRefused` is its only way back.
 *
 * 2026-12-22: Jeremy's Buzz message sat in Eli's composer from 00:18 to 08:59 ET. The wrapper
 * had logged it `confirmed` and nothing ever looked again.
 */
import type { RolloutSubmission, RolloutSubmissionWatch } from './codex-rollout.js';

export interface AuditedSubmission {
  prompt: string;
  sinceMs: number;
  label: string;
  id: string;
}

export interface CodexDeliveryAuditOptions {
  now?: () => number;
  /**
   * The transcript's view of this submission; null = transcript unavailable (stop tracking).
   * `watch` is the incremental watch handed over at track time, so evidence seen before a long
   * turn floods the transcript is never lost (Codex review, PR #60).
   */
  inspect: (submission: AuditedSubmission, watch: RolloutSubmissionWatch | undefined) => RolloutSubmission | null;
  /** true = the composer visibly holds this prompt. */
  composerHolds: (prompt: string) => boolean;
  isIdle: () => boolean | Promise<boolean>;
  pressEnter: () => Promise<void>;
  onStranded: (label: string, id: string, ageMs: number) => void;
  /** Recorded, then refused on the usage limit. Already acked: the caller must redeliver it. */
  onRefused: (submission: AuditedSubmission, usageLimitMessage: string, startedWork: boolean) => void;
  log?: (line: string) => void;
  /** Continuous idle time, unrecorded, before the one Enter. */
  nudgeAfterMs?: number;
  /** Continuous idle time, unrecorded, before the report. */
  alertAfterMs?: number;
  /** Total age after which it is reported (unrecorded) or let go (recorded) even while codex looks busy. */
  maxAgeMs?: number;
  maxTracked?: number;
}

export interface CodexDeliveryAudit {
  track(prompt: string, sinceMs: number, label: string, id: string, watch?: RolloutSubmissionWatch): void;
  check(): Promise<void>;
  size(): number;
}

interface Pending extends AuditedSubmission {
  nudged: boolean;
  /** When codex was first seen idle with this still unrecorded; reset whenever it is busy. */
  idleSinceMs: number | null;
  watch: RolloutSubmissionWatch | undefined;
}

export function createCodexDeliveryAudit(options: CodexDeliveryAuditOptions): CodexDeliveryAudit {
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  const nudgeAfterMs = options.nudgeAfterMs ?? 5 * 60_000;
  const alertAfterMs = options.alertAfterMs ?? 10 * 60_000;
  const maxAgeMs = options.maxAgeMs ?? 3 * 60 * 60_000;
  const maxTracked = options.maxTracked ?? 50;
  const pending: Pending[] = [];

  const drop = (entry: Pending) => pending.splice(pending.indexOf(entry), 1);
  const report = (entry: Pending, age: number, why: string) => {
    drop(entry);
    log(`codex delivery audit: ${entry.label} ${entry.id} NOT received after ${Math.round(age / 1000)}s (${why}); reporting`);
    try {
      options.onStranded(entry.label, entry.id, age);
    } catch (error) {
      log(`codex delivery audit report failed: ${String(error)}`);
    }
  };

  return {
    track(prompt, sinceMs, label, id, watch) {
      if (pending.length >= maxTracked) {
        const dropped = pending.shift()!;
        log(`codex delivery audit full; stopped tracking ${dropped.label} ${dropped.id}`);
      }
      pending.push({ prompt, sinceMs, label, id, nudged: false, idleSinceMs: null, watch });
      log(`codex delivery audit tracking ${label} ${id} (outcome not yet in transcript)`);
    },
    async check() {
      if (pending.length === 0) return;
      const idle = await options.isIdle();
      for (const entry of [...pending]) {
        const t = now();
        const age = t - entry.sinceMs;
        const state = options.inspect({ prompt: entry.prompt, sinceMs: entry.sinceMs, label: entry.label, id: entry.id }, entry.watch);
        if (state === null) {
          drop(entry);
          log(`codex delivery audit: transcript unavailable; stopped tracking ${entry.label} ${entry.id}`);
          continue;
        }
        if (state.recorded) {
          if (state.usageLimitMessage) {
            drop(entry);
            log(`codex delivery audit: ${entry.label} ${entry.id} recorded, then REFUSED on the usage limit; handing back for redelivery`);
            try {
              options.onRefused({ prompt: entry.prompt, sinceMs: entry.sinceMs, label: entry.label, id: entry.id }, state.usageLimitMessage, state.startedWork);
            } catch (error) {
              log(`codex delivery audit redelivery hand-back failed: ${String(error)}`);
            }
          } else if (state.settled) {
            drop(entry);
            log(`codex delivery audit: ${entry.label} ${entry.id} recorded and its turn ended after ${Math.round(age / 1000)}s`);
          } else if (age >= maxAgeMs) {
            drop(entry);
            log(`codex delivery audit: ${entry.label} ${entry.id} recorded, outcome never seen; let go at the age bound`);
          }
          continue; // recorded: the stranded clocks do not apply
        }
        if (!idle) {
          entry.idleSinceMs = null; // queued behind a turn: recorded when it ends
          if (age >= maxAgeMs) report(entry, age, 'codex reads busy past the age bound');
          continue;
        }
        entry.idleSinceMs ??= t;
        const idleFor = t - entry.idleSinceMs;
        if (idleFor >= alertAfterMs) {
          report(entry, age, `idle ${Math.round(idleFor / 1000)}s`);
          continue;
        }
        if (idleFor >= nudgeAfterMs && !entry.nudged && options.composerHolds(entry.prompt)) {
          entry.nudged = true;
          log(`codex delivery audit: ${entry.label} ${entry.id} in composer, codex idle ${Math.round(idleFor / 1000)}s; pressing Enter once`);
          await options.pressEnter();
        }
      }
    },
    size() {
      return pending.length;
    },
  };
}
