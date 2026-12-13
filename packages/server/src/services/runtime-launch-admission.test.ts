import { EventEmitter } from 'events';
import { describe, expect, it, vi } from 'vitest';
import { runRuntimeLaunch } from '../runtime-launch.js';
import { runScheduledRuntimeJob } from '../runtime-scheduled-job.js';
import { assertActiveRosterAgent } from './runtime-launch-admission.js';
import type { RuntimeLaunchPlan } from './runtime-launch-plan.js';
import {
  OPENAI_API_KEY_REF,
  OP_AGENTS,
  codexSecretSpawn,
  withoutOpenAiApiKey,
} from './runtime-codex-secret.js';

function rosterResult(agent: string, status: string, exit = status === 'active' ? 0 : 1) {
  return {
    status: exit,
    stdout: JSON.stringify({
      contract: 1,
      ok: exit === 0,
      error: null,
      recipients: { [agent]: { status, reachable: status === 'active' } },
    }),
    stderr: '',
    error: undefined,
  };
}

describe('runtime launch roster admission', () => {
  it('removes a plaintext OpenAI key from the long-lived parent environment', () => {
    expect(withoutOpenAiApiKey({ OPENAI_API_KEY: 'must-not-survive', KEEP: 'yes' })).toEqual({ KEEP: 'yes' });
  });

  it('resolves the key only at the final Codex exec through the allowlisted 1Password wrapper', () => {
    expect(codexSecretSpawn(['--model', 'gpt-test'])).toEqual({
      command: OP_AGENTS,
      args: ['run', `OPENAI_API_KEY=${OPENAI_API_KEY_REF}`, '--', 'codex', '--model', 'gpt-test'],
    });
  });

  it('admits only the canonical active result', () => {
    const run = vi.fn(() => rosterResult('eli', 'active'));
    expect(() => assertActiveRosterAgent('eli', { run: run as never })).not.toThrow();
    expect(run).toHaveBeenCalledWith(
      '/usr/bin/python3',
      ['/Volumes/Repo-Drive/agents/SHARED/scripts/roster.py', '--reachable', 'eli', '--json'],
      { encoding: 'utf8', timeout: 5_000 },
    );
  });

  it.each(['dormant', 'retired', 'unrostered'])(
    'fails closed for %s agents',
    (status) => {
      const run = vi.fn(() => rosterResult('sleepy', status));
      expect(() => assertActiveRosterAgent('sleepy', { run: run as never }))
        .toThrow(`roster status is ${status}`);
    },
  );

  it('fails closed when the roster is unreadable or malformed', () => {
    const unreadable = vi.fn(() => ({ ...rosterResult('eli', 'active', 2),
      stdout: JSON.stringify({ contract: 1, ok: false, error: 'TEAM.md unreadable', recipients: {} }) }));
    expect(() => assertActiveRosterAgent('eli', { run: unreadable as never }))
      .toThrow('TEAM.md unreadable');

    const malformed = vi.fn(() => ({ ...rosterResult('eli', 'active'), stdout: 'not-json' }));
    expect(() => assertActiveRosterAgent('eli', { run: malformed as never }))
      .toThrow('unreadable JSON');
  });

  it.each([
    ['a non-active status even when reachable', {
      status: 0,
      stdout: JSON.stringify({
        contract: 1, ok: true, error: null,
        recipients: { eli: { status: 'dormant', reachable: true } },
      }), stderr: '', error: undefined,
    }],
    ['an unsupported contract', {
      status: 0,
      stdout: JSON.stringify({
        contract: 2, ok: true, error: null,
        recipients: { eli: { status: 'active', reachable: true } },
      }), stderr: '', error: undefined,
    }],
    ['a nonzero process exit even when the payload says active', {
      status: 1,
      stdout: JSON.stringify({
        contract: 1, ok: true, error: null,
        recipients: { eli: { status: 'active', reachable: true } },
      }), stderr: '', error: undefined,
    }],
  ])('fails closed for %s', (_label, result) => {
    expect(() => assertActiveRosterAgent('eli', { run: vi.fn(() => result) as never }))
      .toThrow('Runtime launch refused for eli');
  });

  it.each(['claude', 'codex'])(
    'a dormant fixture never reaches the %s plan or runtime spawn',
    (runtime) => {
      const buildPlan = vi.fn();
      const spawnRuntime = vi.fn();
      const admit = vi.fn(() => { throw new Error('roster status is dormant'); });
      expect(() => runRuntimeLaunch(
        ['--agent', 'sleepy', '--runtime', runtime, '--cd', '/tmp/sleepy'],
        {
          admit,
          buildPlan: buildPlan as never,
          parseRuntime: vi.fn() as never,
          projectMcp: vi.fn(),
          spawnRuntime: spawnRuntime as never,
          write: vi.fn(),
        },
      )).toThrow('roster status is dormant');
      expect(admit).toHaveBeenCalledWith('sleepy');
      expect(buildPlan).not.toHaveBeenCalled();
      expect(spawnRuntime).not.toHaveBeenCalled();
    },
  );

  it.each(['claude', 'codex'] as const)(
    'an active fixture still reaches the %s runtime spawn',
    (runtime) => {
      const child = new EventEmitter();
      const spawnRuntime = vi.fn(() => child);
      const admit = vi.fn();
      const plan: RuntimeLaunchPlan = {
        agent: 'eli', runtime, command: `launch-${runtime}`, args: ['--fixture'],
        cwd: '/tmp/eli', env: {},
      };
      runRuntimeLaunch(
        ['--agent', 'eli', '--runtime', runtime, '--cd', '/tmp/eli'],
        {
          admit,
          buildPlan: vi.fn(() => plan),
          parseRuntime: vi.fn(() => runtime),
          projectMcp: vi.fn(),
          spawnRuntime: spawnRuntime as never,
          write: vi.fn(),
        },
      );
      expect(admit).toHaveBeenCalledWith('eli');
      expect(spawnRuntime).toHaveBeenCalledWith(
        `launch-${runtime}`, ['--fixture'], expect.objectContaining({ cwd: '/tmp/eli' }),
      );
    },
  );

  it('does not pass an inherited OpenAI key through the long-lived Codex launcher', () => {
    const prior = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'plaintext-must-not-reach-wrapper';
    try {
      const child = new EventEmitter();
      let spawnedEnv: NodeJS.ProcessEnv | undefined;
      const spawnRuntime = vi.fn((_command: string, _args: string[], options: { env?: NodeJS.ProcessEnv }) => {
        spawnedEnv = options.env;
        return child;
      });
      const plan: RuntimeLaunchPlan = {
        agent: 'eli', runtime: 'codex', command: 'npm', args: ['run:codex-wrapper'],
        cwd: '/tmp/eli', env: {},
      };
      runRuntimeLaunch(
        ['--agent', 'eli', '--runtime', 'codex', '--cd', '/tmp/eli'],
        {
          admit: vi.fn(),
          buildPlan: vi.fn(() => plan),
          parseRuntime: vi.fn(() => 'codex' as const),
          projectMcp: vi.fn(),
          spawnRuntime: spawnRuntime as never,
          write: vi.fn(),
        },
      );
      expect(spawnedEnv).not.toHaveProperty('OPENAI_API_KEY');
    } finally {
      if (prior === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prior;
    }
  });

  it.each(['claude', 'codex'] as const)(
    'a dormant scheduled fixture reaches neither the %s plan nor runtime spawn',
    (runtime) => {
      const buildPlan = vi.fn();
      const spawnRuntime = vi.fn();
      const readFile = vi.fn();
      const admit = vi.fn(() => { throw new Error('roster status is dormant'); });
      expect(() => runScheduledRuntimeJob(
        ['--agent', 'sleepy', '--runtime', runtime, '--prompt-file', '/tmp/prompt'],
        {
          admit,
          buildPlan: buildPlan as never,
          parseRuntime: vi.fn() as never,
          runtimeFromExecutor: vi.fn() as never,
          readFile: readFile as never,
          spawnRuntime: spawnRuntime as never,
          write: vi.fn(),
        },
      )).toThrow('roster status is dormant');
      expect(admit).toHaveBeenCalledWith('sleepy');
      expect(readFile).not.toHaveBeenCalled();
      expect(buildPlan).not.toHaveBeenCalled();
      expect(spawnRuntime).not.toHaveBeenCalled();
    },
  );

  it.each(['claude', 'codex'] as const)(
    'an active scheduled fixture still reaches the %s runtime spawn',
    (runtime) => {
      const child = new EventEmitter();
      const spawnRuntime = vi.fn(() => child);
      const admit = vi.fn();
      const plan = {
        agent: 'eli', runtime, command: `scheduled-${runtime}`, args: ['--fixture'],
        cwd: '/tmp/eli', env: {},
      };
      runScheduledRuntimeJob(
        ['--agent', 'eli', '--runtime', runtime, '--prompt-file', '/tmp/prompt'],
        {
          admit,
          buildPlan: vi.fn(() => plan) as never,
          parseRuntime: vi.fn(() => runtime),
          runtimeFromExecutor: vi.fn() as never,
          readFile: vi.fn(() => 'prompt') as never,
          spawnRuntime: spawnRuntime as never,
          write: vi.fn(),
        },
      );
      expect(admit).toHaveBeenCalledWith('eli');
      expect(spawnRuntime).toHaveBeenCalledWith(
        `scheduled-${runtime}`, ['--fixture'], expect.objectContaining({ cwd: '/tmp/eli' }),
      );
    },
  );

  it('does not pass an inherited OpenAI key through a scheduled Codex launcher', () => {
    const prior = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'plaintext-must-not-reach-wrapper';
    try {
      const child = new EventEmitter();
      let spawnedEnv: NodeJS.ProcessEnv | undefined;
      const spawnRuntime = vi.fn((_command: string, _args: string[], options: { env?: NodeJS.ProcessEnv }) => {
        spawnedEnv = options.env;
        return child;
      });
      const plan: RuntimeLaunchPlan = {
        agent: 'eli', runtime: 'codex', command: 'npm', args: ['run:codex-wrapper'],
        cwd: '/tmp/eli', env: {},
      };
      runScheduledRuntimeJob(
        ['--agent', 'eli', '--runtime', 'codex', '--prompt-file', '/tmp/prompt'],
        {
          admit: vi.fn(),
          buildPlan: vi.fn(() => plan) as never,
          parseRuntime: vi.fn(() => 'codex' as const),
          runtimeFromExecutor: vi.fn() as never,
          readFile: vi.fn(() => 'prompt') as never,
          spawnRuntime: spawnRuntime as never,
          write: vi.fn(),
        },
      );
      expect(spawnedEnv).not.toHaveProperty('OPENAI_API_KEY');
    } finally {
      if (prior === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prior;
    }
  });
});

// A clock the test drives. Both the per-attempt spawn timeout and the backoff sleep consume
// real wall time in production, so a fake clock that only advanced on sleep would let the
// deadline arithmetic pass a test it fails in the field.
function fakeClock() {
  let t = 0;
  return {
    now: () => t,
    sleep(ms: number) { t += ms; this.slept.push(ms); },
    burnTimeout() { t += 5_000; },
    slept: [] as number[],
  };
}

describe('roster admission retries only a transient timeout', () => {
  function timeoutFailure() {
    return { status: null, stdout: '', stderr: '',
      error: Object.assign(new Error('spawnSync /usr/bin/python3 ETIMEDOUT'), { code: 'ETIMEDOUT' }) };
  }
  function spawnFailure(code: string) {
    return { status: null, stdout: '', stderr: '',
      error: Object.assign(new Error(`spawnSync /usr/bin/python3 ${code}`), { code }) };
  }

  it('retries a roster check that timed out, then admits', () => {
    const clock = fakeClock();
    const run = vi.fn()
      .mockImplementationOnce(() => { clock.burnTimeout(); return timeoutFailure(); })
      .mockImplementationOnce(() => rosterResult('eli', 'active'));
    expect(() => assertActiveRosterAgent('eli', {
      run: run as never, now: clock.now, sleep: (ms) => clock.sleep(ms),
    })).not.toThrow();
    expect(run).toHaveBeenCalledTimes(2);
    expect(clock.slept).toEqual([500]);
  });

  // isla's must-change on PR #55. Today's transient outlasted a ~16.5s budget: eli's check
  // timed out at ~11:46:59 and the watchdog only relaunched dana/simone successfully at ~11:48.
  // This is the control that would have caught the too-short budget, so it asserts the real
  // shape of today's outage rather than a round number.
  it('keeps retrying across a 90s transient and then admits', () => {
    const clock = fakeClock();
    let calls = 0;
    const run = vi.fn(() => {
      calls += 1;
      if (clock.now() < 90_000) { clock.burnTimeout(); return timeoutFailure(); }
      return rosterResult('eli', 'active');
    });
    expect(() => assertActiveRosterAgent('eli', {
      run: run as never, now: clock.now, sleep: (ms) => clock.sleep(ms),
    })).not.toThrow();
    expect(calls).toBeGreaterThan(3);
    expect(clock.now()).toBeGreaterThanOrEqual(90_000);
    expect(clock.now()).toBeLessThanOrEqual(120_000);
  });

  it('fails closed once the deadline is spent, and names the deadline', () => {
    const clock = fakeClock();
    const run = vi.fn(() => { clock.burnTimeout(); return timeoutFailure(); });
    expect(() => assertActiveRosterAgent('eli', {
      run: run as never, now: clock.now, sleep: (ms) => clock.sleep(ms),
    })).toThrow(/roster check timed out after \d+ attempts within 120000ms/);
    // Never overruns the budget it promised.
    expect(clock.now()).toBeLessThanOrEqual(120_000);
  });

  it('backs off for longer each time, capped so one wait cannot eat the budget', () => {
    const clock = fakeClock();
    const run = vi.fn(() => { clock.burnTimeout(); return timeoutFailure(); });
    expect(() => assertActiveRosterAgent('eli', {
      run: run as never, now: clock.now, sleep: (ms) => clock.sleep(ms),
    })).toThrow();
    expect(clock.slept.slice(0, 5)).toEqual([500, 1_000, 2_000, 4_000, 8_000]);
    expect(Math.max(...clock.slept)).toBe(10_000);
    for (let i = 1; i < clock.slept.length; i += 1) {
      expect(clock.slept[i]).toBeGreaterThanOrEqual(clock.slept[i - 1]);
    }
  });

  it.each(['ENOENT', 'EACCES'])('does not retry %s, which is not transient', (code) => {
    const clock = fakeClock();
    const run = vi.fn(() => spawnFailure(code));
    expect(() => assertActiveRosterAgent('eli', {
      run: run as never, now: clock.now, sleep: (ms) => clock.sleep(ms),
    })).toThrow('roster check failed');
    expect(run).toHaveBeenCalledTimes(1);
    expect(clock.slept).toEqual([]);
  });

  // The whole point of the admission gate. A timeout is not a roster "no", but a roster "no"
  // must never be retried: retrying it would turn a correct refusal into a two-minute stall
  // and read as flakiness in the logs of a gate working exactly as designed.
  it.each(['dormant', 'retired', 'unrostered'])('never retries a roster %s refusal', (status) => {
    const clock = fakeClock();
    const run = vi.fn(() => rosterResult('sleepy', status));
    expect(() => assertActiveRosterAgent('sleepy', {
      run: run as never, now: clock.now, sleep: (ms) => clock.sleep(ms),
    })).toThrow(`roster status is ${status}`);
    expect(run).toHaveBeenCalledTimes(1);
    expect(clock.slept).toEqual([]);
  });

  it('never retries unreadable JSON', () => {
    const clock = fakeClock();
    const run = vi.fn(() => ({ ...rosterResult('eli', 'active'), stdout: 'not-json' }));
    expect(() => assertActiveRosterAgent('eli', {
      run: run as never, now: clock.now, sleep: (ms) => clock.sleep(ms),
    })).toThrow('unreadable JSON');
    expect(run).toHaveBeenCalledTimes(1);
    expect(clock.slept).toEqual([]);
  });

  it('keeps the per-attempt timeout on every retry', () => {
    const clock = fakeClock();
    const run = vi.fn(() => { clock.burnTimeout(); return timeoutFailure(); });
    expect(() => assertActiveRosterAgent('eli', {
      run: run as never, now: clock.now, sleep: (ms) => clock.sleep(ms),
    })).toThrow();
    for (const call of run.mock.calls) {
      expect(call[2]).toEqual({ encoding: 'utf8', timeout: 5_000 });
    }
  });
});

describe('roster admission exhaustion guard', () => {
  // Reaches the post-loop throw. Without an injectable clock and deadline this line is
  // unreachable, and an unreachable fail-closed guard is decoration: a mutant turning it into
  // `return` SURVIVED the first battery, which is how this control came to exist.
  it('fails closed when the deadline is spent before the first attempt', () => {
    const run = vi.fn();
    expect(() => assertActiveRosterAgent('eli', {
      run: run as never, deadlineMs: 0, now: () => 0, sleep: vi.fn(),
    })).toThrow('exhausted without a verdict');
    expect(run).not.toHaveBeenCalled();
  });

  it('never hands sleep an undefined delay, however long the deadline', () => {
    const clock = fakeClock();
    const run = vi.fn(() => { clock.burnTimeout(); return timeoutFailure2(); });
    function timeoutFailure2() {
      return { status: null, stdout: '', stderr: '',
        error: Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }) };
    }
    expect(() => assertActiveRosterAgent('eli', {
      run: run as never, deadlineMs: 300_000, now: clock.now, sleep: (ms) => clock.sleep(ms),
    })).toThrow();
    expect(clock.slept.length).toBeGreaterThan(5);
    for (const ms of clock.slept) expect(Number.isFinite(ms)).toBe(true);
  });
});
