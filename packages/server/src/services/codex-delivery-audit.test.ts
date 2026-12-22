import { describe, expect, it, vi } from 'vitest';
import { createCodexDeliveryAudit, type CodexDeliveryAuditOptions } from './codex-delivery-audit.js';

const MIN = 60_000;
const NOT_RECORDED = { recorded: false, usageLimitMessage: null, startedWork: false, settled: false };
const WORKING = { recorded: true, usageLimitMessage: null, startedWork: true, settled: true };
const RECORDED_PENDING = { recorded: true, usageLimitMessage: null, startedWork: false, settled: false };
const ACTING = { recorded: true, usageLimitMessage: null, startedWork: true, settled: false };
const REFUSED_MIDTURN = { recorded: true, usageLimitMessage: 'try again at 11:51 AM.', startedWork: true, settled: true };
const REFUSED = { recorded: true, usageLimitMessage: 'try again at 11:11 PM.', startedWork: false, settled: true };
const view = (seen: () => boolean) => () => (seen() ? WORKING : NOT_RECORDED);

function setup(overrides: Partial<CodexDeliveryAuditOptions> = {}) {
  let now = 0;
  const pressEnter = vi.fn(async () => {});
  const onStranded = vi.fn();
  const onRefused = vi.fn();
  const audit = createCodexDeliveryAudit({
    now: () => now,
    inspect: () => NOT_RECORDED,
    composerHolds: () => true,
    isIdle: () => true,
    pressEnter,
    onStranded,
    onRefused,
    ...overrides,
  });
  return { audit, pressEnter, onStranded, onRefused, advance: (ms: number) => { now += ms; } };
}

describe('createCodexDeliveryAudit', () => {
  it('a prompt the transcript records later (queued behind a busy turn) drops off silently', async () => {
    let seen = false;
    const { audit, pressEnter, onStranded, advance } = setup({ inspect: view(() => seen) });
    audit.track('p', 0, 'mail', 'm1');
    advance(2 * MIN);
    await audit.check();
    expect(audit.size()).toBe(1);
    seen = true;
    await audit.check();
    expect(audit.size()).toBe(0);
    expect(pressEnter).not.toHaveBeenCalled();
    expect(onStranded).not.toHaveBeenCalled();
  });

  it('stranded (Eli 05:18Z, idle throughout): one Enter after 5 min idle, a report after 10, then forgotten', async () => {
    const { audit, pressEnter, onStranded, advance } = setup();
    audit.track('p', 0, 'event-inbox', '2426');
    await audit.check(); // first idle observation starts the clock
    advance(4 * MIN);
    await audit.check();
    expect(pressEnter).not.toHaveBeenCalled();
    advance(1 * MIN);
    await audit.check();
    await audit.check();
    expect(pressEnter).toHaveBeenCalledTimes(1);
    expect(onStranded).not.toHaveBeenCalled();
    advance(5 * MIN);
    await audit.check();
    expect(onStranded).toHaveBeenCalledWith('event-inbox', '2426', 10 * MIN);
    await audit.check();
    expect(onStranded).toHaveBeenCalledTimes(1);
    expect(audit.size()).toBe(0);
  });

  it('queued behind a 30-minute turn, recorded when it ends: zero Enters, zero alerts (isla, PR #60)', async () => {
    let busy = true;
    let seen = false;
    const { audit, pressEnter, onStranded, advance } = setup({ isIdle: () => !busy, inspect: view(() => seen) });
    audit.track('p', 0, 'mail', 'm1');
    for (let i = 0; i < 30; i += 1) {
      advance(MIN);
      await audit.check();
    }
    busy = false;
    seen = true; // the turn ended and codex recorded the queued prompt
    advance(MIN);
    await audit.check();
    expect(pressEnter).not.toHaveBeenCalled();
    expect(onStranded).not.toHaveBeenCalled();
    expect(audit.size()).toBe(0);
  });

  it('busy time does not count toward the idle clocks: a busy spell resets them', async () => {
    let busy = false;
    const { audit, pressEnter, onStranded, advance } = setup({ isIdle: () => !busy, composerHolds: () => false });
    audit.track('p', 0, 'mail', 'm1');
    await audit.check();
    advance(9 * MIN);
    await audit.check(); // 9 min idle
    busy = true;
    advance(20 * MIN);
    await audit.check(); // a 20-min turn
    busy = false;
    advance(MIN);
    await audit.check(); // clock restarts here
    advance(9 * MIN);
    await audit.check();
    expect(onStranded).not.toHaveBeenCalled();
    advance(MIN);
    await audit.check();
    expect(onStranded).toHaveBeenCalledTimes(1);
    expect(pressEnter).not.toHaveBeenCalled();
  });

  it('a readiness gate stuck on busy cannot silence it forever: reported at the age bound', async () => {
    const { audit, onStranded, advance } = setup({ isIdle: () => false, maxAgeMs: 180 * MIN });
    audit.track('p', 0, 'mail', 'm1');
    advance(179 * MIN);
    await audit.check();
    expect(onStranded).not.toHaveBeenCalled();
    advance(MIN);
    await audit.check();
    expect(onStranded).toHaveBeenCalledTimes(1);
  });

  it('never presses Enter into a composer that does not visibly hold the prompt', async () => {
    const { audit, pressEnter, onStranded, advance } = setup({ composerHolds: () => false });
    audit.track('p', 0, 'mail', 'm1');
    await audit.check();
    advance(6 * MIN);
    await audit.check();
    expect(pressEnter).not.toHaveBeenCalled();
    advance(5 * MIN);
    await audit.check();
    expect(onStranded).toHaveBeenCalledTimes(1);
  });

  it('queued behind a busy turn, then refused on the usage limit: handed back for redelivery, never reported as stranded (Codex P1)', async () => {
    let state: typeof NOT_RECORDED = NOT_RECORDED;
    const { audit, onRefused, onStranded, pressEnter, advance } = setup({ isIdle: () => state === NOT_RECORDED ? false : true, inspect: () => state });
    audit.track('p', 0, 'mail', 'm1');
    advance(20 * MIN);
    await audit.check();
    state = REFUSED;
    advance(MIN);
    await audit.check();
    expect(onRefused).toHaveBeenCalledTimes(1);
    expect(onRefused).toHaveBeenCalledWith({ prompt: 'p', sinceMs: 0, label: 'mail', id: 'm1' }, REFUSED.usageLimitMessage, false);
    expect(onStranded).not.toHaveBeenCalled();
    expect(pressEnter).not.toHaveBeenCalled();
    expect(audit.size()).toBe(0);
  });

  it('a prompt refused after the audit\'s own Enter is handed back too', async () => {
    let state: typeof NOT_RECORDED = NOT_RECORDED;
    const { audit, onRefused, pressEnter, advance } = setup({ inspect: () => state, pressEnter: vi.fn(async () => { state = REFUSED; }) });
    audit.track('p', 0, 'event-inbox', '2426');
    await audit.check();
    advance(5 * MIN);
    await audit.check(); // Enter
    advance(MIN);
    await audit.check();
    expect(onRefused).toHaveBeenCalledTimes(1);
  });

  it('recorded but not yet answered stays tracked until the outcome shows, without stranded clocks', async () => {
    let state: typeof NOT_RECORDED = RECORDED_PENDING;
    const { audit, onRefused, onStranded, pressEnter, advance } = setup({ inspect: () => state });
    audit.track('p', 0, 'mail', 'm1');
    for (let i = 0; i < 15; i += 1) {
      advance(MIN);
      await audit.check();
    }
    expect(audit.size()).toBe(1);
    expect(onStranded).not.toHaveBeenCalled();
    expect(pressEnter).not.toHaveBeenCalled();
    state = WORKING;
    await audit.check();
    expect(audit.size()).toBe(0);
    expect(onRefused).not.toHaveBeenCalled();
  });

  it('recorded with an outcome that never shows is let go at the age bound, quietly', async () => {
    const { audit, onStranded, onRefused, advance } = setup({ inspect: () => RECORDED_PENDING, maxAgeMs: 180 * MIN });
    audit.track('p', 0, 'mail', 'm1');
    advance(180 * MIN);
    await audit.check();
    expect(audit.size()).toBe(0);
    expect(onStranded).not.toHaveBeenCalled();
    expect(onRefused).not.toHaveBeenCalled();
  });

  it('a hand-back that throws does not break the audit', async () => {
    const { audit } = setup({ inspect: () => REFUSED, onRefused: () => { throw new Error('boom'); } });
    audit.track('p', 0, 'mail', 'm1');
    await expect(audit.check()).resolves.toBeUndefined();
    expect(audit.size()).toBe(0);
  });

  it('stops tracking when the transcript becomes unavailable', async () => {
    const { audit, onStranded, advance } = setup({ inspect: () => null });
    audit.track('p', 0, 'mail', 'm1');
    advance(11 * MIN);
    await audit.check();
    expect(audit.size()).toBe(0);
    expect(onStranded).not.toHaveBeenCalled();
  });

  it('a report that throws does not break the audit', async () => {
    const onStranded = vi.fn(() => { throw new Error('mail down'); });
    const { audit, advance } = setup({ onStranded });
    audit.track('p', 0, 'mail', 'm1');
    await audit.check();
    advance(11 * MIN);
    await expect(audit.check()).resolves.toBeUndefined();
    expect(onStranded).toHaveBeenCalledTimes(1);
    expect(audit.size()).toBe(0);
  });

  it('is bounded', () => {
    const { audit } = setup({ maxTracked: 2 });
    audit.track('a', 0, 'mail', '1');
    audit.track('b', 0, 'mail', '2');
    audit.track('c', 0, 'mail', '3');
    expect(audit.size()).toBe(2);
  });
});

describe('createCodexDeliveryAudit watch hand-over', () => {
  it('the watch handed over at track time is what each check reads', async () => {
    const watch = { poll: vi.fn(() => REFUSED) };
    const inspect = vi.fn((_s: unknown, w: typeof watch | undefined) => (w ? w.poll() : null));
    const { audit, onRefused } = setup({ inspect });
    audit.track('p', 0, 'mail', 'm1', watch);
    await audit.check();
    expect(inspect).toHaveBeenCalledWith({ prompt: 'p', sinceMs: 0, label: 'mail', id: 'm1' }, watch);
    expect(onRefused).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'p', id: 'm1', label: 'mail' }), REFUSED.usageLimitMessage, false);
  });
});

describe('createCodexDeliveryAudit mid-turn refusal', () => {
  it('a turn that is acting stays tracked (no clocks) until it ends, then a refusal is handed back as having acted', async () => {
    let state: object = ACTING;
    const { audit, onRefused, onStranded, pressEnter, advance } = setup({ inspect: () => state as never });
    audit.track('p', 0, 'mail', 'm1');
    advance(40 * 60_000);
    await audit.check();
    expect(audit.size()).toBe(1);
    expect(pressEnter).not.toHaveBeenCalled();
    expect(onStranded).not.toHaveBeenCalled();
    state = REFUSED_MIDTURN;
    await audit.check();
    expect(onRefused).toHaveBeenCalledWith({ prompt: 'p', sinceMs: 0, label: 'mail', id: 'm1' }, REFUSED_MIDTURN.usageLimitMessage, true);
    expect(audit.size()).toBe(0);
  });
});
