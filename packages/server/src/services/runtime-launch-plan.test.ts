import path from 'path';
import { describe, expect, it } from 'vitest';
import { parseArgs as parseRuntimeLaunchArgs } from '../runtime-launch.js';
import {
  buildRuntimeLaunchPlan,
  parseSupportedEffort,
  parseSupportedRuntime,
} from './runtime-launch-plan.js';

describe('runtime launch plan', () => {
  const agentDir = '/Volumes/Repo-Drive/agents/enzo';
  const mccRoot = '/Volumes/Repo-Drive/src/mcc-tmux';

  it('builds the Enzo Claude adapter plan using inbox-based Discord delivery', () => {
    const plan = buildRuntimeLaunchPlan({
      agent: 'enzo',
      agentDir,
      runtime: 'claude',
      mccRoot,
      homeDir: '/Users/jeremy',
      env: {},
    });

    expect(plan).toMatchObject({
      agent: 'enzo',
      runtime: 'claude',
      command: 'npm',
      cwd: agentDir,
      env: {
        CONTENT_ROOT: '/Users/jeremy/.tmux-mcc',
        AGENT_MEMORY_SERVICE_URL: 'http://127.0.0.1:4317',
        AGENT_MEMORY_SERVICE_MODE: 'service',
      },
    });
    expect(plan.args).toEqual([
      'run',
      'run:claude-wrapper',
      '--workspace=@mcc-tmux/server',
      '--prefix',
      mccRoot,
      '--',
      '--agent',
      'enzo',
      '--cd',
      agentDir,
      '--dangerously-skip-permissions',
    ]);
  });

  it('appends --model to Claude args when model is specified', () => {
    const plan = buildRuntimeLaunchPlan({
      agent: 'enzo',
      agentDir,
      runtime: 'claude',
      mccRoot,
      homeDir: '/Users/jeremy',
      model: 'claude-haiku-4-5-20251001',
    });

    expect(plan.args).toContain('--model');
    expect(plan.args).toContain('claude-haiku-4-5-20251001');
    expect(plan.args.indexOf('--model')).toBe(plan.args.indexOf('claude-haiku-4-5-20251001') - 1);
  });

  it('builds the Enzo Codex adapter plan with Codex-only forwarded args', () => {
    const plan = buildRuntimeLaunchPlan({
      agent: 'enzo',
      agentDir,
      runtime: 'codex',
      mccRoot,
      homeDir: '/Users/jeremy',
      env: {},
    });

    expect(plan).toMatchObject({
      agent: 'enzo',
      runtime: 'codex',
      command: 'npm',
      cwd: agentDir,
      env: {
        CONTENT_ROOT: '/Users/jeremy/.tmux-mcc',
        AGENT_MEMORY_SERVICE_URL: 'http://127.0.0.1:4317',
        AGENT_MEMORY_SERVICE_MODE: 'service',
      },
    });
    expect(plan.args).toEqual([
      'run',
      'run:codex-wrapper',
      '--workspace=@mcc-tmux/server',
      '--prefix',
      mccRoot,
      '--',
      '--agent',
      'enzo',
      '--cd',
      agentDir,
      '--',
      '--dangerously-bypass-approvals-and-sandbox',
      '-c',
      'mcp_servers.open-brain.command="/Volumes/Repo-Drive/agents/enzo/bin/open-brain-mcp-wrapper"',
    ]);
  });

  it('binds the Codex OpenBrain MCP command to the declared agent, not shared user config', () => {
    const zaraPlan = buildRuntimeLaunchPlan({
      agent: 'zara',
      agentDir: '/Volumes/Repo-Drive/agents/zara',
      runtime: 'codex',
      mccRoot,
      homeDir: '/Users/jeremy',
      env: {},
    });

    expect(zaraPlan.args).toContain(
      'mcp_servers.open-brain.command="/Volumes/Repo-Drive/agents/zara/bin/open-brain-mcp-wrapper"',
    );
    expect(zaraPlan.args.join(' ')).not.toContain('/agents/eli/bin/open-brain-mcp-wrapper');
  });

  // The Codex plan above passes NO model, which is why this suite stayed green while
  // `--model` was silently dropped on every Codex launch. Absence of a flag in a test
  // that never sets it proves nothing about a code path that handles it.
  it('forwards --model to Codex args when a model is specified', () => {
    const plan = buildRuntimeLaunchPlan({
      agent: 'eli',
      agentDir,
      runtime: 'codex',
      mccRoot,
      homeDir: '/Users/jeremy',
      model: 'gpt-5.6-sol',
      env: {},
    });

    expect(plan.args).toContain('--model');
    expect(plan.args.indexOf('--model')).toBe(plan.args.indexOf('gpt-5.6-sol') - 1);
    // It must land AFTER the `--` that separates wrapper args from runtime args,
    // otherwise the wrapper consumes it instead of forwarding it to codex.
    expect(plan.args.indexOf('--model')).toBeGreaterThan(plan.args.lastIndexOf('--'));
  });

  it('omits --model from Codex args when no model is specified', () => {
    const plan = buildRuntimeLaunchPlan({
      agent: 'cecelia',
      agentDir,
      runtime: 'codex',
      mccRoot,
      homeDir: '/Users/jeremy',
      env: {},
    });

    expect(plan.args).not.toContain('--model');
    expect(plan.args).not.toContain('undefined');
  });

  it.each(['low', 'medium', 'high', 'xhigh', 'max'] as const)(
    'forwards %s effort into both interactive runtime launch plans',
    (effort) => {
      const claude = buildRuntimeLaunchPlan({
        agent: 'eli', agentDir, runtime: 'claude', mccRoot, homeDir: '/Users/jeremy', effort,
      });
      const codex = buildRuntimeLaunchPlan({
        agent: 'eli', agentDir, runtime: 'codex', mccRoot, homeDir: '/Users/jeremy', effort,
      });

      expect(claude.args.slice(claude.args.indexOf('--effort'), claude.args.indexOf('--effort') + 2))
        .toEqual(['--effort', effort]);
      expect(codex.args).toContain(`model_reasoning_effort=${JSON.stringify(effort)}`);
      expect(codex.args.indexOf(`model_reasoning_effort=${JSON.stringify(effort)}`))
        .toBeGreaterThan(codex.args.lastIndexOf('--'));
    },
  );

  it('rejects an effort value neither runtime supports', () => {
    expect(() => parseSupportedEffort('maximum')).toThrow('Unsupported effort: maximum');
  });

  it('rejects --effort without a value instead of silently treating it as unset', () => {
    expect(() => parseRuntimeLaunchArgs(['--agent', 'eli', '--effort']))
      .toThrow('Missing required value for --effort');
  });

  it('lets the harness env stage the memory-service mode (shadow-first cutover)', () => {
    const plan = buildRuntimeLaunchPlan({
      agent: 'enzo',
      agentDir,
      runtime: 'claude',
      mccRoot,
      homeDir: '/Users/jeremy',
      env: {
        AGENT_MEMORY_SERVICE_MODE: 'shadow',
        AGENT_MEMORY_SERVICE_URL: 'http://127.0.0.1:4317',
        AGENT_MEMORY_SERVICE_TOKEN: 'staging-token',
      },
    });

    expect(plan.env).toMatchObject({
      AGENT_MEMORY_SERVICE_URL: 'http://127.0.0.1:4317',
      AGENT_MEMORY_SERVICE_MODE: 'shadow',
      AGENT_MEMORY_SERVICE_TOKEN: 'staging-token',
    });
  });

  it('omits the service token when the harness env does not set one', () => {
    const plan = buildRuntimeLaunchPlan({
      agent: 'enzo',
      agentDir,
      runtime: 'claude',
      mccRoot,
      homeDir: '/Users/jeremy',
      env: {},
    });

    expect(plan.env).not.toHaveProperty('AGENT_MEMORY_SERVICE_TOKEN');
  });

  it('rejects unsupported runtimes before launch', () => {
    expect(() => parseSupportedRuntime('pi')).toThrow('Unsupported runtime: pi');
  });

  it('defaults the wrapper --prefix to the mcc-tmux repo root', () => {
    const plan = buildRuntimeLaunchPlan({
      agent: 'enzo',
      agentDir,
      runtime: 'claude',
    });
    const defaultMccRoot = path.resolve(import.meta.dirname, '../../../..');

    expect(plan.args).toContain(defaultMccRoot);
    expect(defaultMccRoot.endsWith('/packages')).toBe(false);
  });
});
