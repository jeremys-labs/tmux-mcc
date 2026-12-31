export type RuntimeTask = () => Promise<void>;

export interface EnqueueOptions {
  /** Maximum ms to wait for this task before abandoning it and continuing the chain. */
  timeoutMs?: number;
  /**
   * Called if the task is abandoned because it exceeded its timeout. A timed-out task keeps
   * running detached, so its own try/catch never gets to clean up — this hook lets the enqueuer
   * run that cleanup (e.g. release a dedup id so the delivery is retried) at the queue level.
   */
  onTimeout?: () => void;
  /**
   * Set for a message from a person, to its id: it goes ahead of everything that is not from a
   * person. People's messages keep their own order.
   */
  personKey?: string;
}

export interface RuntimeTaskQueue {
  enqueue(task: RuntimeTask, opts?: EnqueueOptions): void;
  /** A person's message is next in line. A running task that only waits should make room. */
  personWaiting(): boolean;
  /** Number of tasks currently queued (includes the running task). */
  queueDepth(): number;
  idle(): Promise<void>;
}

export interface CreateRuntimeTaskQueueOptions {
  /**
   * Default per-task timeout applied when `enqueue` is not given an explicit `timeoutMs`.
   * Guards against one hung injection task (e.g. a wedged network call) head-of-line-blocking
   * every subsequent handoff and inbox delivery for the life of the pane.
   */
  defaultTimeoutMs?: number;
}

/** A message that fails this often goes back in line, or it would hold up everything else for good. */
export const MAX_TRIES_AHEAD = 5;
const MAX_REMEMBERED_TRIES = 500;

interface WaitingTask {
  run: RuntimeTask;
  person: boolean;
}

export function createRuntimeTaskQueue(options: CreateRuntimeTaskQueueOptions = {}): RuntimeTaskQueue {
  const waiting: WaitingTask[] = [];
  const triesAhead = new Map<string, number>();
  let drained: Promise<void> = Promise.resolve();
  let running = false;
  let depth = 0;

  function goesAhead(personKey: string | undefined): boolean {
    if (personKey === undefined) return false;
    const tries = (triesAhead.get(personKey) ?? 0) + 1;
    triesAhead.delete(personKey);
    triesAhead.set(personKey, tries);
    if (triesAhead.size > MAX_REMEMBERED_TRIES) triesAhead.delete(triesAhead.keys().next().value!);
    return tries <= MAX_TRIES_AHEAD;
  }

  async function drain(): Promise<void> {
    running = true;
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      await Promise.resolve(); // never start a task inside enqueue()
      try {
        await next.run();
      } catch {
        // The task's own handler reports it; the next task must still run.
      }
      depth -= 1;
    }
    running = false;
  }

  function withTimeout(task: RuntimeTask, timeoutMs: number, onTimeout?: () => void): RuntimeTask {
    return () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<void>((_, reject) => {
        timer = setTimeout(() => {
          // Fire cleanup before the race rejects so the id is released before the chain moves on.
          onTimeout?.();
          reject(new Error(`Task timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      });
      // Clearing the timer when the task settles first both stops the leak and guarantees
      // onTimeout never runs for a task that actually completed.
      return Promise.race([task(), timeout]).finally(() => {
        if (timer) clearTimeout(timer);
      });
    };
  }

  return {
    enqueue(task, opts) {
      depth += 1;
      const timeoutMs = opts?.timeoutMs ?? options.defaultTimeoutMs;
      const wrapped = timeoutMs ? withTimeout(task, timeoutMs, opts?.onTimeout) : task;
      const entry = { run: wrapped, person: goesAhead(opts?.personKey) };
      const firstOther = entry.person ? waiting.findIndex((task) => !task.person) : -1;
      if (firstOther === -1) waiting.push(entry);
      else waiting.splice(firstOther, 0, entry);
      if (!running) drained = drain();
    },
    personWaiting() {
      return waiting[0]?.person ?? false;
    },
    queueDepth() {
      return depth;
    },
    idle() {
      return drained;
    },
  };
}
