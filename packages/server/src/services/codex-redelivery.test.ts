import { describe, expect, it, vi } from 'vitest';
import { createCodexRedelivery, refusedHandBack, type CodexRedeliveryOptions } from './codex-redelivery.js';

const SUB = { prompt: 'p', sinceMs: 0, label: 'mail', id: 'm1' };
const MIN = 60_000;
class Busy extends Error {}

function setup(overrides: Partial<CodexRedeliveryOptions> = {}) {
  let now = 0;
  const onGiveUp = vi.fn();
  const r = createCodexRedelivery({
    isHeld: () => false,
    deliver: vi.fn(async () => {}),
    isDeferral: (error) => error instanceof Busy,
    onGiveUp,
    now: () => now,
    ...overrides,
  });
  return { r, onGiveUp, advance: (ms: number) => { now += ms; } };
}

describe('createCodexRedelivery', () => {
  it('waits out the hold, then sends through the normal delivery once', async () => {
    let held = true;
    const deliver = vi.fn(async () => {});
    const { r } = setup({ isHeld: () => held, deliver });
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

  it('30 busy deferrals (a 30-min turn), then the window opens: delivered once, no give-up (isla, PR #60)', async () => {
    let busyFor = 30;
    const deliver = vi.fn(async () => { if (busyFor-- > 0) throw new Busy('window closed'); });
    const { r, onGiveUp, advance } = setup({ deliver, maxAttempts: 3 });
    r.add(SUB);
    for (let i = 0; i < 31; i += 1) {
      await r.tick();
      advance(MIN);
    }
    expect(deliver).toHaveBeenCalledTimes(31);
    expect(onGiveUp).not.toHaveBeenCalled();
    expect(r.size()).toBe(0);
  });

  it('a window that never opens is given up on by AGE, not by count', async () => {
    const deliver = vi.fn(async () => { throw new Busy('window closed'); });
    const { r, onGiveUp, advance } = setup({ deliver, maxDeferMs: 180 * MIN });
    r.add(SUB);
    await r.tick(); // clock starts
    advance(179 * MIN);
    await r.tick();
    expect(onGiveUp).not.toHaveBeenCalled();
    advance(MIN);
    await r.tick();
    expect(onGiveUp).toHaveBeenCalledTimes(1);
    expect(r.size()).toBe(0);
  });

  it('real failures (refusals, errors) spend attempts, keep their place, and are reported at the bound', async () => {
    const deliver = vi.fn(async () => { throw new Error('refused again'); });
    const { r, onGiveUp } = setup({ deliver, maxAttempts: 3 });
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

  it('a real failure resets the deferral clock', async () => {
    let n = 0;
    const deliver = vi.fn(async () => { n += 1; throw n === 2 ? new Error('refused') : new Busy('closed'); });
    const { r, onGiveUp, advance } = setup({ deliver, maxDeferMs: 60 * MIN });
    r.add(SUB);
    await r.tick(); // busy, clock starts at 0
    advance(50 * MIN);
    await r.tick(); // refused: clock cleared
    advance(MIN);
    await r.tick(); // busy, clock restarts at 51
    advance(50 * MIN);
    await r.tick(); // 50 min into the new streak
    expect(onGiveUp).not.toHaveBeenCalled();
  });

  it('the same submission handed back twice is queued once', () => {
    const { r } = setup({ isHeld: () => true });
    r.add(SUB);
    r.add({ ...SUB });
    expect(r.size()).toBe(1);
  });

  it('never runs two deliveries at once', async () => {
    let release!: () => void;
    const deliver = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
    const { r } = setup({ deliver });
    r.add(SUB);
    r.add({ ...SUB, id: 'm2' });
    const first = r.tick();
    await r.tick();
    expect(deliver).toHaveBeenCalledTimes(1);
    release();
    await first;
  });
});

describe('refusedHandBack', () => {
  it('a turn that never acted gets its own prompt back', () => {
    expect(refusedHandBack(SUB, false)).toBe(SUB);
  });

  it('a turn that acted gets ONE resume line naming the original id, not the prompt (isla, 2026-12-22)', () => {
    const back = refusedHandBack({ prompt: 'do the thing', sinceMs: 5, label: 'mail', id: 'msg_e8eaeb84' }, true);
    expect(back.prompt).not.toContain('do the thing');
    expect(back.prompt).toMatch(/^\[Wrapper\] .*cut off by Codex's usage limit/);
    expect(back.prompt).toContain('mail message msg_e8eaeb84');
    expect(back.prompt).toContain('look it up by its id: msg_e8eaeb84.');
    expect(back).toMatchObject({ label: 'mail', id: 'msg_e8eaeb84:resume', sinceMs: 5 });
  });

  it('a resume line cut off again resolves to the same id and still names the original', () => {
    const first = refusedHandBack({ ...SUB, id: 'm1' }, true);
    const second = refusedHandBack(first, true);
    expect(second.id).toBe('m1:resume');
    expect(second.prompt).toContain('look it up by its id: m1.');
    expect(second.prompt).not.toContain('m1:resume');
  });

  it('two mid-turn refusals of one message queue one resume line', () => {
    const { r } = setup({ isHeld: () => true });
    r.add(refusedHandBack({ ...SUB, id: 'm1' }, true));
    r.add(refusedHandBack(refusedHandBack({ ...SUB, id: 'm1' }, true), true));
    expect(r.size()).toBe(1);
  });
});
