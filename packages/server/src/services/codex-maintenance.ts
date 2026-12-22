/**
 * One tick of the codex wrapper's periodic work: the delivery audit and the redelivery queue.
 *
 * BOTH run through the runtime task queue, never beside it. The audit's Enter nudge typed
 * outside the queue could land between another prompt's paste chunks and submit half of it
 * (`first chunk -> audit Enter -> last chunk -> submit`), and the composer check could mistake
 * that new paste for the stranded one (Codex review, PR #60). Inside the queue, nothing else
 * is typing when the audit looks at the composer and decides.
 */
export interface CodexMaintenanceDeps {
  /** The runtime task queue. `onTimeout` runs if the queue abandons the task, so a flag is never left set. */
  enqueue: (task: () => Promise<void>, onTimeout: () => void) => void;
  audit: { size(): number; check(): Promise<void> };
  redelivery: { size(): number; tick(): Promise<void> };
  isHeld: () => boolean;
  log?: (line: string) => void;
}

export function createCodexMaintenance(deps: CodexMaintenanceDeps): { tick(): void } {
  const log = deps.log ?? (() => {});
  let auditQueued = false;
  let redeliveryQueued = false;
  return {
    tick() {
      if (!redeliveryQueued && deps.redelivery.size() > 0 && !deps.isHeld()) {
        redeliveryQueued = true;
        deps.enqueue(() => deps.redelivery.tick()
          .catch((error) => log(`codex redelivery tick failed: ${String(error)}`))
          .finally(() => { redeliveryQueued = false; }), () => { redeliveryQueued = false; });
      }
      if (!auditQueued && deps.audit.size() > 0) {
        auditQueued = true;
        deps.enqueue(() => deps.audit.check()
          .catch((error) => log(`codex delivery audit failed: ${String(error)}`))
          .finally(() => { auditQueued = false; }), () => { auditQueued = false; });
      }
    },
  };
}
