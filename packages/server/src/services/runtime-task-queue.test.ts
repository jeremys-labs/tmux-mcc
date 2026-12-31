import { describe, expect, it, vi } from 'vitest';
import { createRuntimeTaskQueue, MAX_TRIES_AHEAD } from './runtime-task-queue.js';

describe('runtime task queue', () => {
  it('runs tasks serially in enqueue order', async () => {
    const queue = createRuntimeTaskQueue();
    const seen: string[] = [];

    queue.enqueue(async () => {
      seen.push('first:start');
      await new Promise((resolve) => setTimeout(resolve, 5));
      seen.push('first:end');
    });
    queue.enqueue(async () => {
      seen.push('second');
    });

    await queue.idle();

    expect(seen).toEqual(['first:start', 'first:end', 'second']);
  });

  it('keeps accepting later tasks after a task fails', async () => {
    const queue = createRuntimeTaskQueue();
    const seen: string[] = [];

    queue.enqueue(async () => {
      seen.push('before-failure');
      throw new Error('delivery failed');
    });
    queue.enqueue(async () => {
      seen.push('after-failure');
    });

    await queue.idle();

    expect(seen).toEqual(['before-failure', 'after-failure']);
  });

  // Guards against April-20-class hangs: MCC server was stuck for 5 days after a task
  // entered a hung state (OB1 Obs 9913). Without a timeout, a single wedged task blocks
  // every subsequent task indefinitely with no external signal.
  it('queue continues processing after a stuck task exceeds timeout — guards against April-20-class hangs', async () => {
    const queue = createRuntimeTaskQueue();
    const seen: string[] = [];

    // This task never resolves on its own
    queue.enqueue(
      async () => new Promise<void>(() => { /* intentionally never resolves */ }),
      { timeoutMs: 30 },
    );
    queue.enqueue(async () => {
      seen.push('after-stuck');
    });

    await queue.idle();

    expect(seen).toEqual(['after-stuck']);
  }, 1000);

  it('applies a default timeout so a hung task cannot head-of-line-block the queue', async () => {
    const queue = createRuntimeTaskQueue({ defaultTimeoutMs: 30 });
    const seen: string[] = [];

    // No per-task timeoutMs passed; the queue default must still bound it.
    queue.enqueue(async () => new Promise<void>(() => { /* never resolves */ }));
    queue.enqueue(async () => {
      seen.push('after-hung');
    });

    await queue.idle();

    expect(seen).toEqual(['after-hung']);
  }, 1000);

  it('lets a per-task timeout override the queue default', async () => {
    const queue = createRuntimeTaskQueue({ defaultTimeoutMs: 1000 });
    const seen: string[] = [];

    queue.enqueue(
      async () => new Promise<void>(() => { /* never resolves */ }),
      { timeoutMs: 20 },
    );
    queue.enqueue(async () => {
      seen.push('after-override');
    });

    await queue.idle();

    expect(seen).toEqual(['after-override']);
  }, 1000);

  it('runs onTimeout when a task is abandoned for exceeding its timeout', async () => {
    const queue = createRuntimeTaskQueue();
    const onTimeout = vi.fn();

    queue.enqueue(
      async () => new Promise<void>(() => { /* never resolves */ }),
      { timeoutMs: 20, onTimeout },
    );

    await queue.idle();

    expect(onTimeout).toHaveBeenCalledTimes(1);
  }, 1000);

  it('does not run onTimeout when the task completes before the timeout', async () => {
    const queue = createRuntimeTaskQueue();
    const onTimeout = vi.fn();

    queue.enqueue(async () => { /* resolves immediately */ }, { timeoutMs: 1000, onTimeout });

    await queue.idle();
    // Give any leaked timer a chance to fire before asserting it did not.
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(onTimeout).not.toHaveBeenCalled();
  });

  it('queueDepth reflects tasks pending and running', async () => {
    const queue = createRuntimeTaskQueue();

    let resolve1!: () => void;
    const blocker = new Promise<void>((r) => { resolve1 = r; });

    queue.enqueue(async () => blocker);
    queue.enqueue(async () => { /* second */ });
    queue.enqueue(async () => { /* third */ });

    // While blocker holds, depth should be 3
    expect(queue.queueDepth()).toBe(3);

    resolve1();
    await queue.idle();

    expect(queue.queueDepth()).toBe(0);
  });

  describe("a person's message", () => {
    const setup = () => {
      const queue = createRuntimeTaskQueue();
      const seen: string[] = [];
      const add = (name: string, personKey?: string) =>
        queue.enqueue(async () => { seen.push(name); }, personKey ? { personKey } : undefined);
      return { queue, seen, add };
    };

    it('goes ahead of waiting mail, not ahead of the running task or of people before it', async () => {
      const { queue, seen, add } = setup();
      add('running');
      add('mail 1');
      add('mail 2');
      expect(queue.personWaiting()).toBe(false);
      add('person 1', 'p1');
      add('person 2', 'p2');
      expect(queue.personWaiting()).toBe(true);
      await queue.idle();
      expect(seen).toEqual(['running', 'person 1', 'person 2', 'mail 1', 'mail 2']);
      expect(queue.personWaiting()).toBe(false);
      expect(queue.queueDepth()).toBe(0);
    });

    it('goes back in line after too many failed tries, so mail still gets through', async () => {
      const { queue, seen, add } = setup();
      for (let i = 0; i < MAX_TRIES_AHEAD; i += 1) add(`try ${i + 1}`, 'stuck');
      await queue.idle();
      seen.length = 0;
      add('running');
      add('mail');
      add('stuck again', 'stuck');
      expect(queue.personWaiting()).toBe(false);
      add('someone else', 'other');
      await queue.idle();
      expect(seen).toEqual(['running', 'someone else', 'mail', 'stuck again']);
    });
  });
});
