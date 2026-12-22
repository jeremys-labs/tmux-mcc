/**
 * Follows up every codex submission that the transcript had not yet recorded when submit
 * returned. A prompt queued behind a busy turn is recorded when that turn ends and drops off
 * here quietly; a prompt stranded in the composer is nudged once (Enter, only into a composer
 * that visibly holds it, only while codex is idle) and then reported to a human.
 *
 * The clocks run on IDLE time, not age: codex records a queued prompt when the running turn
 * ends, and Eli's turns routinely run past 10 minutes. Unrecorded-while-busy is normal;
 * unrecorded-while-idle is stranded. Age alone pages on healthy agents (isla, PR #60 review).
 * One bound on age remains, for a readiness gate that wrongly reads busy forever.
 *
 * 2026-12-22: Jeremy's Buzz message sat in Eli's composer from 00:18 to 08:59 ET. The wrapper
 * had logged it `confirmed` and nothing ever looked again.
 */
export interface CodexDeliveryAuditOptions {
  now?: () => number;
  /** true = recorded, false = not yet, null = transcript unavailable (stop tracking). */
  recorded: (prompt: string, sinceMs: number) => boolean | null;
  /** true = the composer visibly holds this prompt. */
  composerHolds: (prompt: string) => boolean;
  isIdle: () => boolean | Promise<boolean>;
  pressEnter: () => Promise<void>;
  onStranded: (label: string, id: string, ageMs: number) => void;
  log?: (line: string) => void;
  /** Continuous idle time, unrecorded, before the one Enter. */
  nudgeAfterMs?: number;
  /** Continuous idle time, unrecorded, before the report. */
  alertAfterMs?: number;
  /** Total age after which it is reported even while codex looks busy. */
  maxAgeMs?: number;
  maxTracked?: number;
}

export interface CodexDeliveryAudit {
  track(prompt: string, sinceMs: number, label: string, id: string): void;
  check(): Promise<void>;
  size(): number;
}

interface Pending {
  prompt: string;
  sinceMs: number;
  label: string;
  id: string;
  nudged: boolean;
  /** When codex was first seen idle with this still unrecorded; reset whenever it is busy. */
  idleSinceMs: number | null;
}

export function createCodexDeliveryAudit(options: CodexDeliveryAuditOptions): CodexDeliveryAudit {
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  const nudgeAfterMs = options.nudgeAfterMs ?? 5 * 60_000;
  const alertAfterMs = options.alertAfterMs ?? 10 * 60_000;
  const maxAgeMs = options.maxAgeMs ?? 3 * 60 * 60_000;
  const maxTracked = options.maxTracked ?? 50;
  const pending: Pending[] = [];

  const report = (entry: Pending, age: number, why: string) => {
    pending.splice(pending.indexOf(entry), 1);
    log(`codex delivery audit: ${entry.label} ${entry.id} NOT received after ${Math.round(age / 1000)}s (${why}); reporting`);
    try {
      options.onStranded(entry.label, entry.id, age);
    } catch (error) {
      log(`codex delivery audit report failed: ${String(error)}`);
    }
  };

  return {
    track(prompt, sinceMs, label, id) {
      if (pending.length >= maxTracked) {
        const dropped = pending.shift()!;
        log(`codex delivery audit full; stopped tracking ${dropped.label} ${dropped.id}`);
      }
      pending.push({ prompt, sinceMs, label, id, nudged: false, idleSinceMs: null });
      log(`codex delivery audit tracking ${label} ${id} (not yet in transcript)`);
    },
    async check() {
      if (pending.length === 0) return;
      const idle = await options.isIdle();
      for (const entry of [...pending]) {
        const t = now();
        const age = t - entry.sinceMs;
        const seen = options.recorded(entry.prompt, entry.sinceMs);
        if (seen !== false) {
          pending.splice(pending.indexOf(entry), 1);
          log(seen ? `codex delivery audit: ${entry.label} ${entry.id} recorded after ${Math.round(age / 1000)}s`
            : `codex delivery audit: transcript unavailable; stopped tracking ${entry.label} ${entry.id}`);
          continue;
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
