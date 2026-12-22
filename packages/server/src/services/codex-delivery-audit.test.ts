import { describe, expect, it, vi } from 'vitest';
import { createCodexDeliveryAudit, type CodexDeliveryAuditOptions } from './codex-delivery-audit.js';

const MIN = 60_000;

function setup(overrides: Partial<CodexDeliveryAuditOptions> = {}) {
  let now = 0;
  const pressEnter = vi.fn(async () => {});
  const onStranded = vi.fn();
  const audit = createCodexDeliveryAudit({
    now: () => now,
    recorded: () => false,
    composerHolds: () => true,
    isIdle: () => true,
    pressEnter,
    onStranded,
    ...overrides,
  });
  return { audit, pressEnter, onStranded, advance: (ms: number) => { now += ms; } };
}

describe('createCodexDeliveryAudit', () => {
  it('a prompt the transcript records later (queued behind a busy turn) drops off silently', async () => {
    let seen = false;
    const { audit, pressEnter, onStranded, advance } = setup({ recorded: () => seen });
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

  it('stranded (Eli 05:18Z): one Enter after 5 min, a report after 10, then forgotten', async () => {
    const { audit, pressEnter, onStranded, advance } = setup();
    audit.track('p', 0, 'event-inbox', '2426');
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

  it('never presses Enter while busy, or into a composer that does not visibly hold the prompt', async () => {
    for (const overrides of [{ isIdle: async () => false }, { composerHolds: () => false }]) {
      const { audit, pressEnter, onStranded, advance } = setup(overrides);
      audit.track('p', 0, 'mail', 'm1');
      advance(6 * MIN);
      await audit.check();
      expect(pressEnter).not.toHaveBeenCalled();
      advance(5 * MIN);
      await audit.check();
      expect(onStranded).toHaveBeenCalledTimes(1);
    }
  });

  it('stops tracking when the transcript becomes unavailable', async () => {
    const { audit, onStranded, advance } = setup({ recorded: () => null });
    audit.track('p', 0, 'mail', 'm1');
    advance(11 * MIN);
    await audit.check();
    expect(audit.size()).toBe(0);
    expect(onStranded).not.toHaveBeenCalled();
  });

  it('a report that throws does not break the audit', async () => {
    const { audit, advance } = setup({ onStranded: () => { throw new Error('mail down'); } });
    audit.track('p', 0, 'mail', 'm1');
    advance(11 * MIN);
    await expect(audit.check()).resolves.toBeUndefined();
  });

  it('is bounded', () => {
    const { audit } = setup({ maxTracked: 2 });
    audit.track('a', 0, 'mail', '1');
    audit.track('b', 0, 'mail', '2');
    audit.track('c', 0, 'mail', '3');
    expect(audit.size()).toBe(2);
  });
});
