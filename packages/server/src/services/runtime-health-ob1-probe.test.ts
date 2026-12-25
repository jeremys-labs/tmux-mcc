import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { probeOpenBrainSearch } from './runtime-health.js';

// OB1 key rotation (isla msg_cf7a7254): the health probe sends the endpoint key as a header and
// puts no key in the URL, because Kong logs the full request URI.
describe('runtime-health OB1 search probe', () => {
  let tmpDir: string;
  let previousEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    previousEnv = { ...process.env };
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob1-probe-'));
    fs.writeFileSync(path.join(tmpDir, 'ob1.env'), 'SUPABASE_PROJECT_URL=https://example.supabase.co\n');
    fs.writeFileSync(path.join(tmpDir, 'mcp-key.txt'), 'mcp-secret\n');
    fs.writeFileSync(path.join(tmpDir, 'memory.env'), 'AGENT_MEMORY_AGENT_ID=eli\nAGENT_MEMORY_KEY=agent-secret\n');
    process.env.OPEN_BRAIN_ENV_PATH = path.join(tmpDir, 'ob1.env');
    process.env.OPEN_BRAIN_ACCESS_KEY_PATH = path.join(tmpDir, 'mcp-key.txt');
    process.env.AGENT_MEMORY_ENV_PATH = path.join(tmpDir, 'memory.env');
    delete process.env.OPEN_BRAIN_MCP_ACCESS_KEY;
    delete process.env.OPEN_BRAIN_RUNTIME_DISABLED;
  });

  afterEach(() => {
    process.env = previousEnv;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('sends x-brain-key and x-agent-memory-key headers to a key-free URL', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, text: async () => 'data: {"result":{}}' });
    vi.stubGlobal('fetch', fetchMock);

    const result = await probeOpenBrainSearch('eli', 1000);

    expect(result.status).toBe('ok');
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('https://example.supabase.co/functions/v1/open-brain-mcp');
    expect(init.headers['x-brain-key']).toBe('mcp-secret');
    expect(init.headers['x-agent-memory-key']).toBe('agent-secret');
  });
});
