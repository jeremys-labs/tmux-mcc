import { EventEmitter } from 'events';
import { describe, expect, it, vi } from 'vitest';
import { runRuntimeLaunch } from '../runtime-launch.js';
import { runScheduledRuntimeJob } from '../runtime-scheduled-job.js';
import { assertActiveRosterAgent } from './runtime-launch-admission.js';
import type { RuntimeLaunchPlan } from './runtime-launch-plan.js';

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
});

describe('roster admission retries only a transient timeout', () => {
  function spawnFailure(code: string, message = `spawnSync /usr/bin/python3 ${code}`) {
    return { status: null, stdout: '', stderr: '', error: Object.assign(new Error(message), { code }) };
  }

  it('retries a roster check that timed out, then admits', () => {
    const run = vi.fn()
      .mockReturnValueOnce(spawnFailure('ETIMEDOUT'))
      .mockReturnValueOnce(rosterResult('eli', 'active'));
    const sleep = vi.fn();
    expect(() => assertActiveRosterAgent('eli', { run: run as never, sleep })).not.toThrow();
    expect(run).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it('fails closed once every attempt times out, and names the timeout', () => {
    const run = vi.fn(() => spawnFailure('ETIMEDOUT'));
    const sleep = vi.fn();
    expect(() => assertActiveRosterAgent('eli', { run: run as never, sleep }))
      .toThrow(/roster check timed out after 3 attempts/);
    expect(run).toHaveBeenCalledTimes(3);
    // No trailing sleep: a wait after the final attempt delays the failure and buys nothing.
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it('backs off for longer between each retry', () => {
    const run = vi.fn(() => spawnFailure('ETIMEDOUT'));
    const delays: number[] = [];
    expect(() => assertActiveRosterAgent('eli', {
      run: run as never, sleep: (ms: number) => { delays.push(ms); },
    })).toThrow();
    expect(delays).toEqual([500, 1_000]);
    expect(delays[1]).toBeGreaterThan(delays[0]);
  });

  it.each(['ENOENT', 'EACCES'])('does not retry %s, which is not transient', (code) => {
    const run = vi.fn(() => spawnFailure(code));
    const sleep = vi.fn();
    expect(() => assertActiveRosterAgent('eli', { run: run as never, sleep }))
      .toThrow('roster check failed');
    expect(run).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  // The whole point of the admission gate. A timeout is not a roster "no", but a roster "no"
  // must never be retried: retrying it would turn a correct refusal into three refusals and
  // read as flakiness in the logs of a gate that is working exactly as designed.
  it.each(['dormant', 'retired', 'unrostered'])('never retries a roster %s refusal', (status) => {
    const run = vi.fn(() => rosterResult('sleepy', status));
    const sleep = vi.fn();
    expect(() => assertActiveRosterAgent('sleepy', { run: run as never, sleep }))
      .toThrow(`roster status is ${status}`);
    expect(run).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('never retries unreadable JSON', () => {
    const run = vi.fn(() => ({ ...rosterResult('eli', 'active'), stdout: 'not-json' }));
    const sleep = vi.fn();
    expect(() => assertActiveRosterAgent('eli', { run: run as never, sleep }))
      .toThrow('unreadable JSON');
    expect(run).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('keeps the per-attempt timeout on every retry', () => {
    const run = vi.fn(() => spawnFailure('ETIMEDOUT'));
    expect(() => assertActiveRosterAgent('eli', { run: run as never, sleep: vi.fn() })).toThrow();
    for (const call of run.mock.calls) {
      expect(call[2]).toEqual({ encoding: 'utf8', timeout: 5_000 });
    }
  });
});

describe('roster admission exhaustion guard', () => {
  function timeoutFailure() {
    return { status: null, stdout: '', stderr: '',
      error: Object.assign(new Error('spawnSync /usr/bin/python3 ETIMEDOUT'), { code: 'ETIMEDOUT' }) };
  }

  // Reaches the post-loop throw. Without an injectable attempt count this line is unreachable,
  // and an unreachable guard is decoration: a mutant turning it into `return` survives, which
  // is exactly what happened before this control existed.
  it('fails closed when the attempt loop never runs', () => {
    const run = vi.fn(() => timeoutFailure());
    expect(() => assertActiveRosterAgent('eli', { run: run as never, attempts: 0, sleep: vi.fn() }))
      .toThrow('exhausted without a verdict');
    expect(run).not.toHaveBeenCalled();
  });

  it('never hands sleep an undefined delay, however many attempts are configured', () => {
    const run = vi.fn(() => timeoutFailure());
    const delays: number[] = [];
    expect(() => assertActiveRosterAgent('eli', {
      run: run as never, attempts: 5, sleep: (ms: number) => { delays.push(ms); },
    })).toThrow(/timed out after 5 attempts/);
    expect(delays).toEqual([500, 1_000, 2_000, 4_000]);
    for (const ms of delays) expect(Number.isFinite(ms)).toBe(true);
  });
});
