import { ClaudeNotDeliveredError } from './runtime-claude-delivery.js';

/**
 * Reports messages that do not get through, once per incident.
 *
 * Two clocks. The window's runs across messages: with a long backlog each one fails in turn, and
 * waiting for the first to come round again would take hours. A message's own clock catches the
 * one that keeps failing while others get through.
 *
 * Both run only while the agent is not working. Waiting behind a long turn is normal and would
 * page for every healthy agent; the age limit covers a screen that wrongly reads as working
 * forever. The next message that gets through ends the incident.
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

interface Clock {
  firstMs: number;
  /** Since when it fails although the agent is not working. */
  stuckSinceMs: number | null;
}

export function createDeliveryIncident(options: DeliveryIncidentOptions): DeliveryIncident {
  const now = options.now ?? Date.now;
  const alertAfterMs = options.alertAfterMs ?? 10 * 60_000;
  const maxAgeMs = options.maxAgeMs ?? 3 * 60 * 60_000;
  const clocks = new Map<string, Clock>();
  const reported = new Set<string>();
  let window: Clock | null = null;
  let open = false;

  return {
    failed(key, error) {
      const t = now();
      const busy = error instanceof ClaudeNotDeliveredError && error.busy;
      const own = clocks.get(key) ?? { firstMs: t, stuckSinceMs: null };
      clocks.set(key, own);
      window ??= { firstMs: t, stuckSinceMs: null };
      // Work seen while one message waits is no fault of the others either.
      if (busy) for (const clock of [window, ...clocks.values()]) clock.stuckSinceMs = null;
      let overdueSinceMs = Infinity;
      for (const clock of [own, window]) {
        if (!busy) clock.stuckSinceMs ??= t;
        if (clock.stuckSinceMs !== null && t - clock.stuckSinceMs >= alertAfterMs) overdueSinceMs = Math.min(overdueSinceMs, clock.stuckSinceMs);
        if (t - clock.firstMs >= maxAgeMs) overdueSinceMs = Math.min(overdueSinceMs, clock.firstMs);
      }
      if (open || reported.has(key) || overdueSinceMs === Infinity) return;
      open = true;
      reported.add(key);
      const reason = error instanceof ClaudeNotDeliveredError ? error.reason : String(error);
      options.report(key, reason, Math.round((t - overdueSinceMs) / 60_000));
    },
    delivered(key) {
      clocks.delete(key);
      reported.delete(key);
      window = null;
      open = false;
    },
  };
}
