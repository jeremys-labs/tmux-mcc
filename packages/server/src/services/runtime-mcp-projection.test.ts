import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync, spawn, spawnSync } from 'child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { MCP_REMOTE_SPEC, projectRuntimeMcpServers } from './runtime-mcp-projection.js';

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function readJson<T>(filePath: string): T {
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
}

describe('runtime MCP projection', () => {
  const tempRoots: string[] = [];

  afterEach(() => {
    for (const root of tempRoots.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
    delete process.env.BLUEBUBBLES_CHANNEL_ROOT;
    delete process.env.BLUEBUBBLES_STATE_DIR;
    delete process.env.BLUEBUBBLES_MCP_AGENTS;
  });

  function makeFixture(agent = 'hercule') {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-mcp-projection-'));
    tempRoots.push(root);
    const agentsRoot = path.join(root, 'agents');
    const openBrainRoot = path.join(root, 'open-brain');
    const agentDir = path.join(agentsRoot, agent);

    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(path.join(openBrainRoot, 'credentials'), { recursive: true });
    fs.writeFileSync(path.join(openBrainRoot, 'credentials', 'ob1.env'), 'SUPABASE_PROJECT_URL=https://example.supabase.co\n');
    fs.writeFileSync(path.join(openBrainRoot, 'credentials', 'mcp-access-key.txt'), 'first-line-key\nstray-line\n');

    return { agent, agentsRoot, openBrainRoot, agentDir };
  }

  it('removes legacy direct Discord MCP and projects Open Brain while preserving custom entries', () => {
    const fixture = makeFixture();
    writeJson(path.join(fixture.agentDir, '.mcp.json'), {
      mcpServers: {
        simplefunctions: {
          type: 'http',
          url: 'https://simplefunctions.test/mcp',
        },
        plugin_discord_discord: {
          command: path.join(fixture.agentDir, 'bin', 'discord-mcp-wrapper'),
          type: 'stdio',
        },
      },
    });
    writeJson(path.join(fixture.agentDir, '.claude', 'discord', 'access.json'), { groups: { dm: {} } });
    fs.mkdirSync(path.join(fixture.agentDir, '.open-brain'), { recursive: true });
    fs.writeFileSync(path.join(fixture.agentDir, '.open-brain', 'memory.env'), 'AGENT_MEMORY_AGENT_ID=hercule\nAGENT_MEMORY_KEY=amk_test\n');

    const result = projectRuntimeMcpServers(fixture);
    const config = readJson<{
      mcpServers: Record<string, { command?: string; type?: string; url?: string }>;
    }>(path.join(fixture.agentDir, '.mcp.json'));

    expect(result.projectedServers).toEqual(['open-brain']);
    expect(config.mcpServers.simplefunctions.url).toBe('https://simplefunctions.test/mcp');
    expect(config.mcpServers.plugin_discord_discord).toBeUndefined();
    expect(config.mcpServers['open-brain']).toEqual({
      command: path.join(fixture.agentDir, 'bin', 'open-brain-mcp-wrapper'),
      type: 'stdio',
    });
    expect(fs.statSync(path.join(fixture.agentDir, 'bin', 'open-brain-mcp-wrapper')).mode & 0o111).not.toBe(0);
    expect(fs.readFileSync(path.join(fixture.agentDir, 'bin', 'open-brain-mcp-wrapper'), 'utf8')).toContain('head -n 1');
  });

  // OB1 key rotation (isla msg_cf7a7254; eli msg_92551d6a item 1): keys must never reach argv.
  // These tests RUN the generated wrapper against a stub `npx` that records its argv and spawns a
  // child, then read argv for the wrapper's WHOLE process tree -- only that tree, never ps -A args,
  // because other processes' argv on this Mac carries real keys.
  const DUMMY_BRAIN = 'dummy-brain-key-91c4e2';
  const DUMMY_AGENT = 'dummy-agent-key-5b07aa';
  const DUMMY_SERVICE = 'dummy-service-key-0de1f3';

  function wrapperFixture(agentKeyLine: string) {
    const fixture = makeFixture();
    fs.writeFileSync(path.join(fixture.openBrainRoot, 'credentials', 'mcp-access-key.txt'), `${DUMMY_BRAIN}\nstray-line\n`);
    // ob1.env also holds the Supabase service key; it must stay a shell variable, not reach mcp-remote's env.
    fs.appendFileSync(path.join(fixture.openBrainRoot, 'credentials', 'ob1.env'), `SUPABASE_SECRET_KEY=${DUMMY_SERVICE}\n`);
    fs.mkdirSync(path.join(fixture.agentDir, '.open-brain'), { recursive: true });
    fs.writeFileSync(path.join(fixture.agentDir, '.open-brain', 'memory.env'), `AGENT_MEMORY_AGENT_ID=hercule\n${agentKeyLine}\n`);
    projectRuntimeMcpServers(fixture);
    const stubBin = path.join(fixture.agentDir, 'stub-bin');
    const record = path.join(fixture.agentDir, 'npx-record');
    fs.mkdirSync(stubBin, { recursive: true });
    fs.writeFileSync(path.join(stubBin, 'npx'), [
      '#!/bin/sh',
      `{ for a in "$@"; do printf '%s\\n' "$a"; done; printf 'ENV_BRAIN=%s\\nENV_AGENT=%s\\nENV_SERVICE=%s\\n' "$OB1_BRAIN_KEY" "$OB1_AGENT_KEY" "\${SUPABASE_SECRET_KEY:-}"; } > "${record}.tmp"`,
      'sleep 30 &',
      `mv "${record}.tmp" "${record}"`,
      'wait',
      '',
    ].join('\n'), { mode: 0o755 });
    return { fixture, stubBin, record, wrapper: path.join(fixture.agentDir, 'bin', 'open-brain-mcp-wrapper') };
  }

  function descendants(root: number): number[] {
    const rows = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' })
      .trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number));
    const out = [root];
    for (let grew = true; grew;) {
      grew = false;
      for (const [pid, ppid] of rows) {
        if (out.includes(ppid) && !out.includes(pid)) { out.push(pid); grew = true; }
      }
    }
    return out;
  }

  it('the generated wrapper puts NO key in argv anywhere in its process tree (dummy keys, run for real)', async () => {
    const { stubBin, record, wrapper } = wrapperFixture(`AGENT_MEMORY_KEY=${DUMMY_AGENT}`);
    const child = spawn(wrapper, [], { detached: true, stdio: 'ignore', env: { ...process.env, PATH: `${stubBin}:${process.env.PATH}` } });
    try {
      for (let i = 0; i < 100 && !fs.existsSync(record); i++) await new Promise((r) => setTimeout(r, 50));
      expect(fs.existsSync(record)).toBe(true);
      const pids = descendants(child.pid!);
      expect(pids.length).toBeGreaterThanOrEqual(2);
      const argv = execFileSync('ps', ['-o', 'args=', '-p', pids.join(',')], { encoding: 'utf8' });
      expect(argv.includes(DUMMY_BRAIN)).toBe(false);
      expect(argv.includes(DUMMY_AGENT)).toBe(false);

      const lines = fs.readFileSync(record, 'utf8').trim().split('\n');
      // The pin is the property, so it is spelled out here, not read back from the constant.
      expect(lines.slice(0, 4)).toEqual(['--offline', '-y', 'mcp-remote@0.19.1', 'https://example.supabase.co/functions/v1/open-brain-mcp']);
      expect(MCP_REMOTE_SPEC).toBe('mcp-remote@0.19.1');
      expect(lines).toContain('x-brain-key:${OB1_BRAIN_KEY}');
      expect(lines).toContain('x-agent-memory-key:${OB1_AGENT_KEY}');
      expect(lines.join('\n').includes('key=')).toBe(false);
      // ...and the values ARE in the child's environment, which is what mcp-remote expands from.
      expect(lines).toContain(`ENV_BRAIN=${DUMMY_BRAIN}`);
      expect(lines).toContain(`ENV_AGENT=${DUMMY_AGENT}`);
      expect(lines).toContain('ENV_SERVICE=');
      expect(argv.includes(DUMMY_SERVICE)).toBe(false);
    } finally {
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* already gone */ }
    }
  });

  it('the generated wrapper refuses to start when the agent key is empty, and never calls npx', () => {
    const { stubBin, record, wrapper } = wrapperFixture('AGENT_MEMORY_KEY=');
    const run = spawnSync(wrapper, [], { encoding: 'utf8', env: { ...process.env, PATH: `${stubBin}:${process.env.PATH}` } });
    expect(run.status).toBe(78);
    expect(run.stderr).toContain('refusing to start');
    expect(fs.existsSync(record)).toBe(false);
  });

  it('does not add Open Brain when the agent has no memory key', () => {
    const fixture = makeFixture('jordan');
    writeJson(path.join(fixture.agentDir, '.mcp.json'), {
      mcpServers: {
        simplefunctions: {
          type: 'http',
          url: 'https://simplefunctions.test/mcp',
        },
      },
    });

    const result = projectRuntimeMcpServers(fixture);
    const config = readJson<{ mcpServers: Record<string, unknown> }>(path.join(fixture.agentDir, '.mcp.json'));

    expect(result.projectedServers).toEqual([]);
    expect(config.mcpServers).toEqual({
      simplefunctions: {
        type: 'http',
        url: 'https://simplefunctions.test/mcp',
      },
    });
  });

  it('projects BlueBubbles MCP for Isla in outbound-only mode', () => {
    const fixture = makeFixture('isla');
    const blueBubblesRoot = path.join(fixture.agentsRoot, '..', 'bluebubbles-channel');
    const blueBubblesStateDir = path.join(fixture.agentsRoot, '..', 'bluebubbles-state');
    fs.mkdirSync(blueBubblesRoot, { recursive: true });
    fs.mkdirSync(blueBubblesStateDir, { recursive: true });
    fs.writeFileSync(path.join(blueBubblesRoot, 'server.ts'), 'server');
    fs.writeFileSync(path.join(blueBubblesStateDir, '.env'), 'BLUEBUBBLES_PASSWORD=test\n');
    process.env.BLUEBUBBLES_CHANNEL_ROOT = blueBubblesRoot;
    process.env.BLUEBUBBLES_STATE_DIR = blueBubblesStateDir;

    const result = projectRuntimeMcpServers(fixture);
    const config = readJson<{
      mcpServers: Record<string, { command?: string; type?: string }>;
    }>(path.join(fixture.agentDir, '.mcp.json'));
    const wrapperPath = path.join(fixture.agentDir, 'bin', 'bluebubbles-mcp-wrapper');

    expect(result.projectedServers).toEqual(['plugin_bluebubbles']);
    expect(config.mcpServers.plugin_bluebubbles).toEqual({
      command: wrapperPath,
      type: 'stdio',
    });
    expect(fs.statSync(wrapperPath).mode & 0o111).not.toBe(0);
    expect(fs.readFileSync(wrapperPath, 'utf8')).toContain('BLUEBUBBLES_WEBHOOK_ENABLED=0');
  });
});
