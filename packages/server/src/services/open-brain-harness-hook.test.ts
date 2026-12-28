import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runOpenBrainHarnessHook } from './open-brain-harness-hook.js';

vi.mock('./open-brain-runtime.js', async (original) => ({
  ...await original<typeof import('./open-brain-runtime.js')>(),
  resolveOpenBrainRuntimeConfig: () => ({ agentId: 'nova', endpointUrl: 'http://ob1.test', agentMemoryKey: 'k' }),
}));

const JOBS = '0fba9456-db21-4775-9710-6df421e8db21';
const OTHER = '4dc2d2a2-6e6b-4745-9153-d3d5a3fe48ab';
const notice = (channel: string) =>
  `[Event Inbox] New buzz event for nova.\nid: 1\ntype: buzz.message\nroute: ${channel}\nsummary: Buzz message from bcba84a083c5…: The interview went well`;
let sent: string[] = [];

beforeEach(() => {
  sent = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    sent.push(String(init?.body));
    return new Response(JSON.stringify({ result: { content: [{ type: 'text', text: 'ok' }] } }), { status: 200 });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

const prompt = (text: string) => runOpenBrainHarnessHook({
  command: 'answer-context', outputFormat: 'claude', cwd: '/x/agents/nova', payload: { prompt: text, session_id: 's' },
});
const toolUse = (command: string) => runOpenBrainHarnessHook({
  command: 'capture', outputFormat: 'claude', cwd: '/x/agents/nova',
  payload: { hook_event_name: 'PostToolUse', tool_name: 'Edit', session_id: 's', tool_input: { file_path: '/x', command, new_string: command } },
});

describe('text from a private channel stays on this machine', () => {
  it.each([JOBS, JOBS.toUpperCase()])('a notice is neither saved nor used as a search (%s)', async (channel) => {
    const output = await prompt(notice(channel));
    expect(sent).toEqual([]);
    expect(output).toContain('current_datetime');
  });

  it('a notice from any other channel is still saved and searched with', async () => {
    await prompt(notice(OTHER));
    expect(sent.some((body) => body.includes('"capture_agent_memory"') && body.includes('interview'))).toBe(true);
    expect(sent.some((body) => body.includes('"search_agent_memory"') && body.includes('interview'))).toBe(true);
  });

  it('a tool call that names the channel is not saved, another one is', async () => {
    await toolUse(`reply --channel ${JOBS} good luck`);
    expect(sent).toEqual([]);
    await toolUse(`reply --channel ${OTHER} good luck`);
    expect(sent).toHaveLength(1);
  });
});
