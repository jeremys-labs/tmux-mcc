import { EventEmitter } from 'events';
import { describe, expect, it, vi } from 'vitest';
import { runRuntimeLaunch } from '../runtime-launch.js';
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
      { encoding: 'utf8' },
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

  it.each(['claude', 'codex'])(
    'a dormant fixture never reaches the %s plan or runtime spawn',
    (runtime) => {
      const buildPlan = vi.fn();
      const spawnRuntime = vi.fn();
      expect(() => runRuntimeLaunch(
        ['--agent', 'sleepy', '--runtime', runtime, '--cd', '/tmp/sleepy'],
        {
          admit: () => { throw new Error('roster status is dormant'); },
          buildPlan: buildPlan as never,
          parseRuntime: vi.fn() as never,
          projectMcp: vi.fn(),
          spawnRuntime: spawnRuntime as never,
          write: vi.fn(),
        },
      )).toThrow('roster status is dormant');
      expect(buildPlan).not.toHaveBeenCalled();
      expect(spawnRuntime).not.toHaveBeenCalled();
    },
  );

  it.each(['claude', 'codex'] as const)(
    'an active fixture still reaches the %s runtime spawn',
    (runtime) => {
      const child = new EventEmitter();
      const spawnRuntime = vi.fn(() => child);
      const plan: RuntimeLaunchPlan = {
        agent: 'eli', runtime, command: `launch-${runtime}`, args: ['--fixture'],
        cwd: '/tmp/eli', env: {},
      };
      runRuntimeLaunch(
        ['--agent', 'eli', '--runtime', runtime, '--cd', '/tmp/eli'],
        {
          admit: vi.fn(),
          buildPlan: vi.fn(() => plan),
          parseRuntime: vi.fn(() => runtime),
          projectMcp: vi.fn(),
          spawnRuntime: spawnRuntime as never,
          write: vi.fn(),
        },
      );
      expect(spawnRuntime).toHaveBeenCalledWith(
        `launch-${runtime}`, ['--fixture'], expect.objectContaining({ cwd: '/tmp/eli' }),
      );
    },
  );
});
