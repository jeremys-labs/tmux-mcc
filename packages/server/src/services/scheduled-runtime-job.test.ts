import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { afterEach, describe, expect, it } from 'vitest';
import { parseArgs as parseScheduledRuntimeArgs } from '../runtime-scheduled-job.js';
import {
  buildScheduledRuntimeJobPlan,
  readAgentRuntime,
  runtimeFromExecutor,
} from './scheduled-runtime-job.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scheduled-runtime-job-'));
  roots.push(dir);
  const openBrainRoot = path.join(dir, 'open-brain');
  const agentDir = path.join(dir, 'agents', 'isla');
  fs.mkdirSync(path.join(agentDir, '.claude', 'discord'), { recursive: true });
  fs.mkdirSync(path.join(agentDir, '.open-brain'), { recursive: true });
  fs.mkdirSync(path.join(openBrainRoot, 'credentials'), { recursive: true });
  fs.writeFileSync(path.join(agentDir, '.claude', 'discord', 'access.json'), '{}');
  fs.writeFileSync(path.join(agentDir, '.open-brain', 'memory.env'), 'AGENT_MEMORY_AGENT_ID=isla\nAGENT_MEMORY_KEY=amk_test\n');
  fs.writeFileSync(path.join(openBrainRoot, 'credentials', 'ob1.env'), 'SUPABASE_PROJECT_URL=https://example.test\n');
  fs.writeFileSync(path.join(openBrainRoot, 'credentials', 'mcp-access-key.txt'), 'mcp_test\n');
  return { dir, openBrainRoot, agentDir };
}

describe('scheduled runtime jobs', () => {
  it('builds Claude print jobs with projected MCP and Discord guardrails', () => {
    const f = fixture();
    const plan = buildScheduledRuntimeJobPlan({
      agent: 'isla',
      agentDir: f.agentDir,
      runtime: 'claude',
      prompt: 'Send the newsletter',
      appendSystemPrompt: 'recall context',
      discordStateDir: path.join(f.agentDir, '.claude', 'discord'),
      claudeBin: 'claude-test',
    });

    expect(plan.command).toBe('claude-test');
    expect(plan.cwd).toBe(f.agentDir);
    expect(plan.env.DISCORD_STATE_DIR).toContain('.claude/discord');
    expect(plan.args).toContain('--print');
    expect(plan.args).toContain('--mcp-config');
    expect(plan.args).toContain('--append-system-prompt');
    expect(plan.args).toContain('--disallowedTools');

    const mcp = JSON.parse(fs.readFileSync(path.join(f.agentDir, '.mcp.json'), 'utf8'));
    expect(Object.keys(mcp.mcpServers)).toEqual(expect.arrayContaining(['open-brain']));
    expect(Object.keys(mcp.mcpServers)).not.toContain('plugin_discord_discord');
  });

  it('builds Codex exec jobs without Claude MCP projection', () => {
    const f = fixture();
    const plan = buildScheduledRuntimeJobPlan({
      agent: 'isla',
      agentDir: f.agentDir,
      runtime: 'codex',
      prompt: 'Review the cache',
      appendSystemPrompt: 'context first',
      model: 'gpt-5.4',
      codexBin: 'codex-test',
    });

    expect(plan.command).toBe('codex-test');
    expect(plan.args.slice(0, 5)).toEqual(['-a', 'never', '-m', 'gpt-5.4', '-C']);
    expect(plan.args).toContain('exec');
    expect(plan.args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(plan.args.at(-1)).toBe('context first\n\nReview the cache');
    expect(fs.existsSync(path.join(f.agentDir, '.mcp.json'))).toBe(false);
  });

  it('bypasses the Codex sandbox only when an explicit job requires it', () => {
    const f = fixture();
    const plan = buildScheduledRuntimeJobPlan({
      agent: 'isla',
      agentDir: f.agentDir,
      runtime: 'codex',
      prompt: 'Generate an image',
      bypassSandbox: true,
      codexBin: 'codex-test',
    });

    expect(plan.args).toContain('--dangerously-bypass-approvals-and-sandbox');
  });

  it.each(['low', 'medium', 'high', 'xhigh', 'max'] as const)(
    'forwards %s effort into both scheduled runtime launch plans',
    (effort) => {
      const f = fixture();
      const claude = buildScheduledRuntimeJobPlan({
        agent: 'isla', agentDir: f.agentDir, runtime: 'claude', prompt: 'work', effort,
      });
      const codex = buildScheduledRuntimeJobPlan({
        agent: 'isla', agentDir: f.agentDir, runtime: 'codex', prompt: 'work', effort,
      });

      expect(claude.args.slice(claude.args.indexOf('--effort'), claude.args.indexOf('--effort') + 2))
        .toEqual(['--effort', effort]);
      expect(codex.args).toContain(`model_reasoning_effort=${JSON.stringify(effort)}`);
      expect(codex.args.indexOf(`model_reasoning_effort=${JSON.stringify(effort)}`))
        .toBeLessThan(codex.args.indexOf('exec'));
    },
  );

  it('rejects --effort without a value instead of silently treating it as unset', () => {
    expect(() => parseScheduledRuntimeArgs(['--agent', 'isla', '--prompt-file', '/tmp/prompt', '--effort']))
      .toThrow('Missing required value for --effort');
  });

  it('can isolate a Codex worker from user configuration and hooks', () => {
    const f = fixture();
    const plan = buildScheduledRuntimeJobPlan({
      agent: 'isla',
      agentDir: f.agentDir,
      runtime: 'codex',
      prompt: 'Generate an image',
      ignoreUserConfig: true,
      codexBin: 'codex-test',
    });

    expect(plan.args).toContain('--ignore-user-config');
  });

  it('forwards --ignore-user-config through the scheduled-job CLI', () => {
    const f = fixture();
    const promptFile = path.join(f.dir, 'prompt.txt');
    fs.writeFileSync(promptFile, 'Generate an image');
    const here = path.dirname(fileURLToPath(import.meta.url));
    const tsx = path.resolve(here, '../../../../node_modules/tsx/dist/cli.mjs');
    const runner = path.resolve(here, '../runtime-scheduled-job.ts');

    const result = spawnSync(process.execPath, [tsx, runner,
      '--agent', 'isla',
      '--runtime', 'codex',
      '--cd', f.agentDir,
      '--prompt-file', promptFile,
      '--ignore-user-config',
      '--dry-run',
    ], { encoding: 'utf8' });

    expect(result.status, result.stderr).toBe(0);
    const plan = JSON.parse(result.stdout) as { args: string[] };
    expect(plan.args).toContain('--ignore-user-config');
  });

  it('stamps scheduled Discord metadata into the runtime environment', () => {
    const f = fixture();
    const plan = buildScheduledRuntimeJobPlan({
      agent: 'isla',
      agentDir: f.agentDir,
      runtime: 'codex',
      prompt: 'Ask Jeremy what he ate',
      scheduledJobId: 'daily-food-check',
      scheduledJobLabel: 'Daily food check-in',
      awaitingReply: true,
      codexBin: 'codex-test',
    });

    expect(plan.env.SCHEDULED_JOB_ID).toBe('daily-food-check');
    expect(plan.env.SCHEDULED_JOB_LABEL).toBe('Daily food check-in');
    expect(plan.env.SCHEDULED_DISCORD_SOURCE).toBe('scheduled_runtime');
    expect(plan.env.SCHEDULED_AWAITING_REPLY).toBe('1');
  });

  it('uses explicit executor over runtime marker', () => {
    const f = fixture();
    fs.writeFileSync(path.join(f.agentDir, '.runtime'), 'codex\n');
    expect(readAgentRuntime(f.agentDir)).toBe('codex');
    expect(runtimeFromExecutor('claude', f.agentDir)).toBe('claude');
    expect(runtimeFromExecutor(undefined, f.agentDir)).toBe('codex');
  });
});
