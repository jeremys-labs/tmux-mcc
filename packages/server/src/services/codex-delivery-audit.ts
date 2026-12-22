/**
 * Follows up every codex submission that the transcript had not yet recorded when submit
 * returned. A prompt queued behind a busy turn is recorded when that turn ends and drops off
 * here quietly; a prompt stranded in the composer is nudged once (Enter, only into a composer
 * that visibly holds it, only while codex is idle) and then reported to a human.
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
  nudgeAfterMs?: number;
  alertAfterMs?: number;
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
}

export function createCodexDeliveryAudit(options: CodexDeliveryAuditOptions): CodexDeliveryAudit {
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  const nudgeAfterMs = options.nudgeAfterMs ?? 5 * 60_000;
  const alertAfterMs = options.alertAfterMs ?? 10 * 60_000;
  const maxTracked = options.maxTracked ?? 50;
  const pending: Pending[] = [];

  return {
    track(prompt, sinceMs, label, id) {
      if (pending.length >= maxTracked) {
        const dropped = pending.shift()!;
        log(`codex delivery audit full; stopped tracking ${dropped.label} ${dropped.id}`);
      }
      pending.push({ prompt, sinceMs, label, id, nudged: false });
      log(`codex delivery audit tracking ${label} ${id} (not yet in transcript)`);
    },
    async check() {
      for (const entry of [...pending]) {
        const age = now() - entry.sinceMs;
        const seen = options.recorded(entry.prompt, entry.sinceMs);
        if (seen !== false) {
          pending.splice(pending.indexOf(entry), 1);
          log(seen ? `codex delivery audit: ${entry.label} ${entry.id} recorded after ${Math.round(age / 1000)}s`
            : `codex delivery audit: transcript unavailable; stopped tracking ${entry.label} ${entry.id}`);
          continue;
        }
        if (age >= alertAfterMs) {
          pending.splice(pending.indexOf(entry), 1);
          log(`codex delivery audit: ${entry.label} ${entry.id} NOT received after ${Math.round(age / 1000)}s; reporting`);
          try {
            options.onStranded(entry.label, entry.id, age);
          } catch (error) {
            log(`codex delivery audit report failed: ${String(error)}`);
          }
          continue;
        }
        if (age >= nudgeAfterMs && !entry.nudged && (await options.isIdle()) && options.composerHolds(entry.prompt)) {
          entry.nudged = true;
          log(`codex delivery audit: ${entry.label} ${entry.id} still in composer after ${Math.round(age / 1000)}s; pressing Enter once`);
          await options.pressEnter();
        }
      }
    },
    size() {
      return pending.length;
    },
  };
}
