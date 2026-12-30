import { spawn } from 'child_process';
import fs from 'fs';
import http from 'http';
import { createRequire } from 'module';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { captureAgentMailMessage, captureClaudePromptEvent, captureDiscordInboxEntry } from './open-brain-runtime.js';
import { keepUntilSaved, resendUnsaved } from './unsaved-memories.js';

let folder: string;
beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'unsaved-'));
  vi.stubEnv('UNSAVED_MEMORIES_DIR', path.join(folder, 'unsaved'));
  vi.stubEnv('BUZZ_CONVERSATION_DIR', folder);
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); fs.rmSync(folder, { recursive: true, force: true }); });

const names = () => fs.existsSync(path.join(folder, 'unsaved')) ? fs.readdirSync(path.join(folder, 'unsaved')) : [];
const kept = () => names().map((name) => JSON.parse(fs.readFileSync(path.join(folder, 'unsaved', name), 'utf8')));
const config = { agentId: 'eli', endpointUrl: 'https://example.test/open-brain', agentMemoryKey: 'secret-key' };
const answer = (status: number, body: string) => vi.fn().mockResolvedValue({ ok: status === 200, status, statusText: '', text: async () => body });
const refused = () => vi.stubGlobal('fetch', answer(546, 'WORKER_LIMIT'));
/** One second apart, so that the order is known. */
const keep = (...contents: string[]) => {
  vi.useFakeTimers();
  contents.forEach((content, n) => {
    vi.setSystemTime(Date.parse('2026-12-01T12:00:00Z') + n * 1000);
    keepUntilSaved({ agent_id: 'eli', source_ref: `r:${content}`, content });
  });
  vi.useRealTimers();
};
const noAlert = async () => undefined;

it('keeps a prompt, a mail and a Discord message that OB1 refused with 546, without asking again', async () => {
  refused();
  await captureClaudePromptEvent(config, 'I like tea', { session_id: 's', prompt_id: 'p' });
  await expect(captureAgentMailMessage(config, { id: 'm1', subject: 'Hi', bodyMd: 'body' } as never)).rejects.toThrow('546');
  await expect(captureDiscordInboxEntry(config, { id: 'd1', content: 'hello', author: 'x', authorId: '1' } as never)).rejects.toThrow('546');
  expect(kept().map((item) => item.args.source_ref).sort()).toEqual(['agent-mail:m1', 'claude-prompt:s:p', 'discord:d1']);
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(JSON.stringify(kept())).not.toContain('secret-key');
  for (const name of names()) expect(fs.statSync(path.join(folder, 'unsaved', name)).mode & 0o777).toBe(0o600);
});

it('keeps nothing when the save worked', async () => {
  vi.stubGlobal('fetch', answer(200, 'data: {"result":{"content":[{"type":"text","text":"ok"}]}}\n\n'));
  await captureClaudePromptEvent(config, 'I like tea', { session_id: 's', prompt_id: 'p' });
  expect(kept()).toEqual([]);
});

it('gives up a save that hangs, and keeps it', async () => {
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => AbortSignal.abort(new DOMException('too slow', 'TimeoutError')));
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => { init.signal?.throwIfAborted(); return new Promise(() => undefined); }));
  await captureClaudePromptEvent(config, 'I like tea', { session_id: 's', prompt_id: 'p' });
  expect(timeout).toHaveBeenCalledWith(20_000);
  expect(kept()).toHaveLength(1);
  timeout.mockRestore();
});

it('a folder that cannot be written does not stop the prompt', async () => {
  refused();
  fs.writeFileSync(path.join(folder, 'file'), '');
  vi.stubEnv('UNSAVED_MEMORIES_DIR', path.join(folder, 'file'));
  await expect(captureClaudePromptEvent(config, 'I like tea', { session_id: 's', prompt_id: 'p' })).resolves.toBeUndefined();
  await expect(captureAgentMailMessage(config, { id: 'm1', subject: 'Hi', bodyMd: 'body' } as never)).rejects.toThrow('546');
});

it('keeps the same memory once, and takes passwords out', () => {
  keep('tea', 'tea');
  keepUntilSaved({ agent_id: 'eli', source_ref: 'r', content: 'password=hunter2hunter2' });
  expect(names()).toHaveLength(2);
  expect(JSON.stringify(kept())).not.toContain('hunter2');
});

it('saves what was kept, once, and notes a Buzz message for the conversation job', async () => {
  const event = 'e'.repeat(64);
  vi.useFakeTimers({ now: Date.parse('2026-12-01T12:00:00Z') });
  keepUntilSaved({ agent_id: 'eli', source_ref: `buzz:c1:${event}`, content: 'tea', project: 'p' });
  vi.useRealTimers();
  const save = vi.fn(async () => 'memory-1');
  expect(await resendUnsaved(save, noAlert)).toEqual({ saved: 1, waiting: 0, stopped: false });
  expect(save).toHaveBeenCalledWith({ agent_id: 'eli', source_ref: `buzz:c1:${event}`, content: 'tea', project: 'p' });
  expect(fs.readdirSync(path.join(folder, 'copies'))).toEqual([`${event}.eli.json`]);
  await resendUnsaved(save, noAlert);
  expect(save).toHaveBeenCalledTimes(1);
});

it('stops after two failures in a row, and keeps everything', async () => {
  keep('a', 'b', 'c', 'd');
  const save = vi.fn(async () => { throw new Error('546'); });
  expect(await resendUnsaved(save, noAlert)).toEqual({ saved: 0, waiting: 4, stopped: true });
  expect(save).toHaveBeenCalledTimes(2);
});

it('two bad memories hold up the others for one run at most', async () => {
  keep('bad1', 'bad2', 'good1', 'good2', 'good3');
  const save = async (args: Record<string, unknown>) => { if (String(args.content).startsWith('bad')) throw new Error('refused'); return 'id'; };
  await resendUnsaved(save, noAlert);
  await resendUnsaved(save, noAlert);
  expect(kept().map((item) => item.args.content).sort()).toEqual(['bad1', 'bad2']);
});

it('failures that are not in a row do not stop the run', async () => {
  keep('bad1', 'good1', 'bad2', 'good2');
  const save = async (args: Record<string, unknown>) => { if (String(args.content).startsWith('bad')) throw new Error('refused'); return 'id'; };
  expect(await resendUnsaved(save, noAlert)).toEqual({ saved: 2, waiting: 2, stopped: false });
});

it('tells a person once, after three tries, and tells again if that mail failed', async () => {
  keep('tea');
  const save = async () => { throw new Error('refused by OB1'); };
  const alert = vi.fn(async (_mail: { subject: string; body: string }) => undefined);
  await resendUnsaved(save, alert); await resendUnsaved(save, alert);
  expect(alert).not.toHaveBeenCalled();
  alert.mockRejectedValueOnce(new Error('mail is down'));
  await expect(resendUnsaved(save, alert)).rejects.toThrow('mail is down');
  await resendUnsaved(save, alert); await resendUnsaved(save, alert);
  expect(alert).toHaveBeenCalledTimes(2);
  expect(alert.mock.calls[1][0].body).toContain('eli, r:tea');
  expect(alert.mock.calls[1][0].body).toContain('refused by OB1');
});

const JEREMY = 'bcba84a083c53a35409a1500263346a2521061bf727e02a314ec00e9d0d71a67';
const notice = (letter: string, text: string) => `[Event Inbox] New buzz event for eli.\nid: 1\ntype: buzz.message\nroute: c1\npayload:\n${
  JSON.stringify({ id: letter.repeat(64), pubkey: JEREMY, content: text, created_at: 1798718400 }, null, 2)}\n`;

it('a killed process leaves every message of the prompt behind', async () => {
  const asked: http.IncomingMessage[] = [];
  const server = http.createServer((request) => { asked.push(request); });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const script = path.join(folder, 'hook.mts');
  fs.writeFileSync(script, `import { captureClaudePromptEvent } from ${JSON.stringify(path.resolve(import.meta.dirname, 'open-brain-runtime.ts'))};
    await captureClaudePromptEvent({ agentId: 'eli', endpointUrl: 'http://127.0.0.1:${(server.address() as AddressInfo).port}', agentMemoryKey: 'k' }, ${JSON.stringify(notice('a', 'tea') + notice('b', 'jazz') + notice('c', 'rain'))}, {});`);
  const child = spawn(process.execPath, ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href, script], { env: process.env, stdio: 'ignore' });
  try {
    await vi.waitFor(() => expect(asked).toHaveLength(1), { timeout: 10_000 });
    const gone = new Promise((resolve) => { child.on('exit', resolve); });
    child.kill('SIGKILL');
    await gone;
    expect(kept().map((item) => item.args.source_ref.slice(0, 9)).sort()).toEqual(['buzz:c1:a', 'buzz:c1:b', 'buzz:c1:c']);
  } finally {
    child.kill('SIGKILL');
    server.closeAllConnections();
    server.close();
  }
}, 20_000);

it('after one failure the other messages of the prompt are left to the hourly job', async () => {
  refused();
  await captureClaudePromptEvent(config, notice('a', 'tea') + notice('b', 'jazz'), {});
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(kept()).toHaveLength(2);
});

it('saves each message of a prompt when OB1 answers, or when nothing can be kept', async () => {
  vi.stubGlobal('fetch', answer(200, 'data: {"result":{"content":[{"type":"text","text":"ok"}]}}\n\n'));
  await captureClaudePromptEvent(config, notice('a', 'tea') + notice('b', 'jazz'), {});
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(kept()).toEqual([]);
  refused();
  fs.writeFileSync(path.join(folder, 'file'), '');
  vi.stubEnv('UNSAVED_MEMORIES_DIR', path.join(folder, 'file'));
  await captureClaudePromptEvent(config, notice('a', 'tea') + notice('b', 'jazz'), {});
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('leaves a save alone that is still running', async () => {
  keepUntilSaved({ agent_id: 'eli', source_ref: 'r', content: 'tea' });
  const save = vi.fn(async () => 'id');
  expect(await resendUnsaved(save, noAlert)).toEqual({ saved: 0, waiting: 1, stopped: false });
  expect(save).not.toHaveBeenCalled();
  expect(kept()[0].tries).toBe(0);
});

it('a save that works after all takes the kept one away, also with a password in it', async () => {
  const mail = { id: 'm1', subject: 'Hi', bodyMd: 'body' } as never;
  refused();
  await expect(captureAgentMailMessage(config, mail)).rejects.toThrow('546');
  expect(kept()).toHaveLength(1);
  vi.stubGlobal('fetch', answer(200, 'data: {"result":{"content":[{"type":"text","text":"ok"}]}}\n\n'));
  await captureAgentMailMessage(config, mail);
  await captureClaudePromptEvent(config, 'use password=hunter2hunter2', { session_id: 's', prompt_id: 'p' });
  expect(kept()).toEqual([]);
});

it('takes away a late saved memory that held a password', async () => {
  keep('password=hunter2hunter2');
  expect(await resendUnsaved(async () => 'id', noAlert)).toEqual({ saved: 1, waiting: 0, stopped: false });
});

it('the same memory coming again does not start the count over', async () => {
  keep('tea');
  await resendUnsaved(async () => { throw new Error('refused'); }, noAlert);
  keep('tea');
  expect(kept().map((item) => item.tries)).toEqual([1]);
});
