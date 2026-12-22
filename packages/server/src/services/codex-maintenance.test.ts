import { describe, expect, it, vi } from 'vitest';
import { createCodexMaintenance } from './codex-maintenance.js';
import { createRuntimeTaskQueue } from './runtime-task-queue.js';

function fakes(auditSize = 1, redeliverySize = 1) {
  const queued: { task: () => Promise<void>; onTimeout: () => void }[] = [];
  const audit = { size: vi.fn(() => auditSize), check: vi.fn(async () => {}) };
  const redelivery = { size: vi.fn(() => redeliverySize), tick: vi.fn(async () => {}) };
  return { queued, audit, redelivery, enqueue: (task: () => Promise<void>, onTimeout: () => void) => { queued.push({ task, onTimeout }); } };
}

describe('createCodexMaintenance', () => {
  it('never runs the audit or redelivery beside the queue: only when the queued task runs (Codex review, PR #60)', async () => {
    const f = fakes();
    const m = createCodexMaintenance({ enqueue: f.enqueue, audit: f.audit, redelivery: f.redelivery, isHeld: () => false });
    m.tick();
    expect(f.audit.check).not.toHaveBeenCalled();
    expect(f.redelivery.tick).not.toHaveBeenCalled();
    expect(f.queued).toHaveLength(2);
    for (const q of f.queued) await q.task();
    expect(f.audit.check).toHaveBeenCalledTimes(1);
    expect(f.redelivery.tick).toHaveBeenCalledTimes(1);
  });

  it('an audit nudge cannot land between another prompt\'s paste chunks on the real task queue', async () => {
    const writes: string[] = [];
    const queue = createRuntimeTaskQueue({ defaultTimeoutMs: 5_000 });
    const audit = { size: () => 1, check: vi.fn(async () => { writes.push('audit Enter'); }) };
    const m = createCodexMaintenance({ enqueue: (t, onTimeout) => queue.enqueue(t, { onTimeout }), audit, redelivery: { size: () => 0, tick: async () => {} }, isHeld: () => false });
    let done!: () => void;
    const finished = new Promise<void>((resolve) => { done = resolve; });
    queue.enqueue(async () => {
      writes.push('first chunk');
      m.tick(); // the interval fires mid-paste
      await new Promise((resolve) => setTimeout(resolve, 20));
      writes.push('last chunk', 'submit Enter');
    });
    queue.enqueue(async () => { done(); });
    await finished;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(writes).toEqual(['first chunk', 'last chunk', 'submit Enter', 'audit Enter']);
  });

  it('queues at most one of each until it has run, and nothing when there is nothing to do', async () => {
    const f = fakes();
    const m = createCodexMaintenance({ enqueue: f.enqueue, audit: f.audit, redelivery: f.redelivery, isHeld: () => false });
    m.tick();
    m.tick();
    expect(f.queued).toHaveLength(2);
    await f.queued[0].task();
    m.tick();
    expect(f.queued).toHaveLength(3);
    const idle = fakes(0, 0);
    createCodexMaintenance({ enqueue: idle.enqueue, audit: idle.audit, redelivery: idle.redelivery, isHeld: () => false }).tick();
    expect(idle.queued).toHaveLength(0);
  });

  it('does not queue redelivery while held', () => {
    const f = fakes(0, 1);
    createCodexMaintenance({ enqueue: f.enqueue, audit: f.audit, redelivery: f.redelivery, isHeld: () => true }).tick();
    expect(f.queued).toHaveLength(0);
  });

  it('a task the queue abandons on timeout does not wedge the next tick', () => {
    const f = fakes();
    const m = createCodexMaintenance({ enqueue: f.enqueue, audit: f.audit, redelivery: f.redelivery, isHeld: () => false });
    m.tick();
    for (const q of f.queued) q.onTimeout();
    m.tick();
    expect(f.queued).toHaveLength(4);
  });

  it('a failing check is logged, not thrown, and frees the slot', async () => {
    const f = fakes(1, 0);
    f.audit.check.mockRejectedValueOnce(new Error('boom'));
    const log = vi.fn();
    const m = createCodexMaintenance({ enqueue: f.enqueue, audit: f.audit, redelivery: f.redelivery, isHeld: () => false, log });
    m.tick();
    await expect(f.queued[0].task()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('boom'));
    m.tick();
    expect(f.queued).toHaveLength(2);
  });
});
