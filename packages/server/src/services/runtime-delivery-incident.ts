import { ClaudeNotDeliveredError } from './runtime-claude-delivery.js';

/**
 * Reports a message that does not get through, once per incident.
 *
 * The clock runs only while the agent is not working. Waiting behind a long turn is normal and
 * would page for every healthy agent; the age limit covers a screen that wrongly reads as
 * working forever. One stuck window holds up everything behind it, so an incident belongs to
 * the agent: it opens with the first report and closes with the next message that gets through.
 */
export interface DeliveryIncidentOptions {
  report: (key: string, reason: string, minutes: number) => void;
  now?: () => number;
  alertAfterMs?: number;
  maxAgeMs?: number;
}

export interface DeliveryIncident {
  failed(key: string, error: unknown): void;
  delivered(key: string): void;
}

export function createDeliveryIncident(options: DeliveryIncidentOptions): DeliveryIncident {
  const now = options.now ?? Date.now;
  const alertAfterMs = options.alertAfterMs ?? 10 * 60_000;
  const maxAgeMs = options.maxAgeMs ?? 3 * 60 * 60_000;
  const failing = new Map<string, { firstMs: number; stuckSinceMs: number | null; reported: boolean }>();
  let open = false;

  return {
    failed(key, error) {
      const t = now();
      const entry = failing.get(key) ?? { firstMs: t, stuckSinceMs: null, reported: false };
      failing.set(key, entry);
      const busy = error instanceof ClaudeNotDeliveredError && error.busy;
      if (busy) entry.stuckSinceMs = null;
      else entry.stuckSinceMs ??= t;
      const stuck = entry.stuckSinceMs !== null && t - entry.stuckSinceMs >= alertAfterMs;
      if (open || entry.reported || !(stuck || t - entry.firstMs >= maxAgeMs)) return;
      const since = stuck ? entry.stuckSinceMs! : entry.firstMs;
      const reason = error instanceof ClaudeNotDeliveredError ? error.reason : String(error);
      options.report(key, reason, Math.round((t - since) / 60_000));
      entry.reported = true;
      open = true;
    },
    delivered(key) {
      failing.delete(key);
      open = false;
    },
  };
}
