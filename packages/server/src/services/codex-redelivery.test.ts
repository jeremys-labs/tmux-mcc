import { describe, expect, it, vi } from 'vitest';
import { createCodexRedelivery } from './codex-redelivery.js';

const SUB = { prompt: 'p', sinceMs: 0, label: 'mail', id: 'm1' };

describe('createCodexRedelivery', () => {
  it('waits out the hold, then sends through the normal delivery once', async () => {
    let held = true;
    const deliver = vi.fn(async () => {});
    const r = createCodexRedelivery({ isHeld: () => held, deliver, onGiveUp: vi.fn() });
    r.add(SUB);
    await r.tick();
    expect(deliver).not.toHaveBeenCalled();
    held = false;
    await r.tick();
    await r.tick();
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledWith(SUB);
    expect(r.size()).toBe(0);
  });

  it('a refusal or deferral keeps it, in front; a bounded number of failures is reported, not retried forever', async () => {
    const deliver = vi.fn(async () => { throw new Error('refused again'); });
    const onGiveUp = vi.fn();
    const r = createCodexRedelivery({ isHeld: () => false, deliver, onGiveUp, maxAttempts: 3 });
    r.add(SUB);
    r.add({ ...SUB, id: 'm2' });
    await r.tick();
    await r.tick();
    expect(deliver.mock.calls.map(([s]) => s.id)).toEqual(['m1', 'm1']);
    expect(onGiveUp).not.toHaveBeenCalled();
    await r.tick();
    expect(onGiveUp).toHaveBeenCalledWith(SUB, 3, expect.any(Error));
    expect(r.size()).toBe(1);
  });

  it('the same submission handed back twice is queued once', () => {
    const r = createCodexRedelivery({ isHeld: () => true, deliver: vi.fn(), onGiveUp: vi.fn() });
    r.add(SUB);
    r.add({ ...SUB });
    expect(r.size()).toBe(1);
  });

  it('never runs two deliveries at once', async () => {
    let release!: () => void;
    const deliver = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
    const r = createCodexRedelivery({ isHeld: () => false, deliver, onGiveUp: vi.fn() });
    r.add(SUB);
    r.add({ ...SUB, id: 'm2' });
    const first = r.tick();
    await r.tick();
    expect(deliver).toHaveBeenCalledTimes(1);
    release();
    await first;
  });
});
