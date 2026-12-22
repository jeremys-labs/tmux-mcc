import { describe, expect, it, vi } from 'vitest';
import { createCodexUsageLimitHold, DEFAULT_UNPARSED_HOLD_MS, parseUsageLimitResetAt } from './codex-usage-limit.js';

const local = (y: number, mo: number, d: number, h: number, mi: number) => new Date(y, mo, d, h, mi).getTime();
const TIME_ONLY = 'You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 11:11 PM.';
const DATED = 'You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 19th, 2026 6:51 AM.';

describe('parseUsageLimitResetAt', () => {
  it('time only, later today (Eli 12-20 22:27 local -> 23:11)', () => {
    expect(parseUsageLimitResetAt(TIME_ONLY, local(2026, 11, 20, 22, 27))).toBe(local(2026, 11, 20, 23, 11));
  });
  it('time only, well past today -> tomorrow', () => {
    expect(parseUsageLimitResetAt(TIME_ONLY, local(2026, 11, 20, 23, 30))).toBe(local(2026, 11, 21, 23, 11));
  });
  it('read within the printed minute, or a few minutes late, still means tonight (Codex P2)', () => {
    expect(parseUsageLimitResetAt(TIME_ONLY, local(2026, 11, 20, 23, 11) + 10_000)).toBe(local(2026, 11, 20, 23, 11));
    expect(parseUsageLimitResetAt(TIME_ONLY, local(2026, 11, 20, 23, 19))).toBe(local(2026, 11, 20, 23, 11));
    expect(parseUsageLimitResetAt(TIME_ONLY, local(2026, 11, 20, 23, 21))).toBe(local(2026, 11, 21, 23, 11));
  });

  it('12 AM and 12 PM', () => {
    expect(parseUsageLimitResetAt('try again at 12:05 AM.', local(2026, 11, 20, 23, 0))).toBe(local(2026, 11, 21, 0, 5));
    expect(parseUsageLimitResetAt('try again at 12:05 AM.', local(2026, 11, 21, 0, 30))).toBe(local(2026, 11, 22, 0, 5));
    expect(parseUsageLimitResetAt('try again at 12:05 PM.', local(2026, 11, 20, 9, 0))).toBe(local(2026, 11, 20, 12, 5));
  });
  it('dated (Eli 12-15 -> Dec 19th 6:51 AM)', () => {
    expect(parseUsageLimitResetAt(DATED, local(2026, 11, 15, 8, 44))).toBe(local(2026, 11, 19, 6, 51));
  });
  it('anything else is null', () => {
    expect(parseUsageLimitResetAt('You’ve hit your usage limit. Switch to another model now.', Date.now())).toBeNull();
  });
});

describe('createCodexUsageLimitHold', () => {
  it('holds until a minute past the parsed reset, then releases once and logs it', () => {
    let now = local(2026, 11, 20, 22, 27);
    const log = vi.fn();
    const hold = createCodexUsageLimitHold({ now: () => now, log });
    expect(hold.isHeld()).toBe(false);
    expect(hold.hold(TIME_ONLY)).toBe(local(2026, 11, 20, 23, 12));
    now = local(2026, 11, 20, 23, 11);
    expect(hold.isHeld()).toBe(true);
    now = local(2026, 11, 20, 23, 12);
    expect(hold.isHeld()).toBe(false);
    expect(hold.isHeld()).toBe(false);
    expect(log.mock.calls.filter(([line]) => String(line).includes('released'))).toHaveLength(1);
  });

  it('a refusal read 10 s after the printed minute holds about a minute, not a day (Codex P2)', () => {
    const now = local(2026, 11, 20, 23, 11) + 10_000;
    const hold = createCodexUsageLimitHold({ now: () => now });
    expect(hold.hold(TIME_ONLY)).toBe(local(2026, 11, 20, 23, 12));
  });

  it('no readable reset: re-probe after the fallback, never hold forever', () => {
    const now = local(2026, 11, 20, 22, 0);
    const hold = createCodexUsageLimitHold({ now: () => now });
    expect(hold.hold('usage limit, no time given')).toBe(now + DEFAULT_UNPARSED_HOLD_MS);
  });

  it('a reset absurdly far out is treated as unreadable', () => {
    const now = local(2026, 11, 20, 22, 0);
    const hold = createCodexUsageLimitHold({ now: () => now });
    expect(hold.hold('try again at Dec 19th, 2027 6:51 AM.')).toBe(now + DEFAULT_UNPARSED_HOLD_MS);
  });

  it('re-probes of one outage are quiet; a much longer hold, or one much later, is announced', () => {
    let now = local(2026, 11, 20, 22, 0);
    const onHoldStart = vi.fn();
    const hold = createCodexUsageLimitHold({ now: () => now, onHoldStart });
    const noTime = 'You\u2019ve hit your usage limit for gpt-5.6-sol. Switch to another model now.';
    hold.hold(noTime);
    for (let i = 0; i < 4; i += 1) {
      now += DEFAULT_UNPARSED_HOLD_MS;
      expect(hold.isHeld()).toBe(false);
      hold.hold(noTime); // the re-probe is refused again
    }
    expect(onHoldStart).toHaveBeenCalledTimes(1);
    now += DEFAULT_UNPARSED_HOLD_MS;
    expect(hold.isHeld()).toBe(false);
    hold.hold('try again at Dec 24th, 2026 6:51 AM.'); // the weekly limit behind it: days, not minutes
    expect(onHoldStart).toHaveBeenCalledTimes(2);
    now = local(2026, 11, 24, 12, 0);
    expect(hold.isHeld()).toBe(false);
    hold.hold(noTime); // a fresh outage, long after
    expect(onHoldStart).toHaveBeenCalledTimes(3);
  });

  it('a later refusal with an earlier reset never shortens the hold', () => {
    const now = local(2026, 11, 15, 8, 44);
    const hold = createCodexUsageLimitHold({ now: () => now });
    const weekly = hold.hold(DATED);
    expect(hold.hold('try again at 11:11 AM.')).toBe(weekly);
  });

  it('notifies once per episode; a second refusal extends without a second notice; a throwing notice is contained', () => {
    let now = local(2026, 11, 20, 22, 27);
    const onHoldStart = vi.fn(() => { throw new Error('mail down'); });
    const hold = createCodexUsageLimitHold({ now: () => now, onHoldStart });
    hold.hold(TIME_ONLY);
    hold.hold(TIME_ONLY);
    expect(onHoldStart).toHaveBeenCalledTimes(1);
    expect(onHoldStart).toHaveBeenCalledWith(local(2026, 11, 20, 23, 12), TIME_ONLY, true);
    now = local(2026, 11, 20, 23, 13);
    expect(hold.isHeld()).toBe(false);
    hold.hold('try again at 11:50 PM.');
    expect(onHoldStart).toHaveBeenCalledTimes(2);
  });
});
