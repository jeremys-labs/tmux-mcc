import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCodexRolloutLocator, inspectRolloutSubmission, parseRolloutMeta, rolloutSize, watchRolloutSubmission } from './codex-rollout.js';

// Shapes copied from Eli's rollout (codex-cli 0.177.4), 2026-12-21/22, trimmed to the fields read.
const LIMIT_TEXT = 'You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 11:11 PM.';

function meta(cwd: string, originator = 'codex-tui'): string {
  return JSON.stringify({
    timestamp: '2026-12-15T13:43:03.130Z',
    type: 'session_meta',
    payload: { id: 'x', base_instructions: 'b'.repeat(20_000), cwd, originator, cli_version: '0.177.4' },
  });
}
const at = (ms: number) => new Date(ms).toISOString();
const user = (ms: number, text: string) => JSON.stringify({ timestamp: at(ms), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
const started = (ms: number) => JSON.stringify({ timestamp: at(ms), type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } });
const limitFail = (ms: number) => JSON.stringify({ timestamp: at(ms), type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1', last_agent_message: null, error: { message: LIMIT_TEXT, codex_error_info: 'usage_limit_exceeded' } } });
const reasoning = (ms: number) => JSON.stringify({ timestamp: at(ms), type: 'event_msg', payload: { type: 'item_completed', turn_id: 't1', item: { type: 'Reasoning' } } });
const userItem = (ms: number) => JSON.stringify({ timestamp: at(ms), type: 'event_msg', payload: { type: 'item_completed', turn_id: 't1', item: { type: 'UserMessage' } } });
const done = (ms: number) => JSON.stringify({ timestamp: at(ms), type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1', last_agent_message: 'ok' } });

const PROMPT = '[Event Inbox] New buzz event for eli.\nid: 2426\nsummary: Blender question\n\npayload:\n{"text":"is blender free?"}\nReply on Buzz, not only the local session.';
const T0 = Date.parse('2026-12-22T05:18:24.348Z');

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-rollout-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function write(lines: string[], name = 'rollout-a.jsonl'): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, lines.join('\n') + '\n');
  return file;
}

describe('inspectRolloutSubmission', () => {
  it('a turn refused on the usage limit (Eli 03:28Z): recorded, limit text, settled', () => {
    // Codex logs an item_completed for the user item right after it (Eli 13:59:50Z); that is not the model working.
    const file = write([meta('/w'), started(T0 + 500), user(T0 + 510, PROMPT), userItem(T0 + 512), limitFail(T0 + 1300)]);
    expect(inspectRolloutSubmission(file, PROMPT, T0)).toEqual({ recorded: true, usageLimitMessage: LIMIT_TEXT, startedWork: false, settled: true });
  });

  it('a working turn: started work at the first model item, but NOT settled until it ends', () => {
    const file = write([meta('/w'), user(T0 + 10, PROMPT), userItem(T0 + 12), reasoning(T0 + 3000)]);
    expect(inspectRolloutSubmission(file, PROMPT, T0)).toEqual({ recorded: true, usageLimitMessage: null, startedWork: true, settled: false });
  });

  it('refused PARTWAY through a turn that acted (Eli 2026-12-22 15:50Z): limit text, startedWork', () => {
    const agent = (ms: number) => JSON.stringify({ timestamp: at(ms), type: 'event_msg', payload: { type: 'item_completed', turn_id: 't1', item: { type: 'AgentMessage' } } });
    const command = (ms: number) => JSON.stringify({ timestamp: at(ms), type: 'event_msg', payload: { type: 'item_completed', turn_id: 't1', item: { type: 'CommandExecution' } } });
    const file = write([meta('/w'), started(T0 + 5), user(T0 + 10, PROMPT), userItem(T0 + 12), reasoning(T0 + 2100), agent(T0 + 2700), command(T0 + 6700), limitFail(T0 + 7100)]);
    expect(inspectRolloutSubmission(file, PROMPT, T0)).toEqual({ recorded: true, usageLimitMessage: LIMIT_TEXT, startedWork: true, settled: true });
  });

  it('a working turn that ends normally is settled, started work, no limit', () => {
    const file = write([meta('/w'), user(T0 + 10, PROMPT), reasoning(T0 + 3000), done(T0 + 4000)]);
    expect(inspectRolloutSubmission(file, PROMPT, T0)).toEqual({ recorded: true, usageLimitMessage: null, startedWork: true, settled: true });
  });

  it('a normal completion is settled without a limit', () => {
    const file = write([meta('/w'), user(T0 + 10, PROMPT), done(T0 + 4000)]);
    expect(inspectRolloutSubmission(file, PROMPT, T0).usageLimitMessage).toBeNull();
  });

  it('nothing written after the submit (Eli 05:18Z, stranded): not recorded', () => {
    const file = write([meta('/w'), user(T0 - 3_600_000, 'an older prompt'), limitFail(T0 - 3_599_000)]);
    expect(inspectRolloutSubmission(file, PROMPT, T0)).toEqual({ recorded: false, usageLimitMessage: null, startedWork: false, settled: false });
  });

  it('the same prompt recorded BEFORE the submit does not count', () => {
    const file = write([meta('/w'), user(T0 - 60_000, PROMPT), limitFail(T0 - 59_000)]);
    expect(inspectRolloutSubmission(file, PROMPT, T0).recorded).toBe(false);
  });

  it('a prompt sharing only the template tail is not this one', () => {
    const other = PROMPT.replace('id: 2426', 'id: 2399');
    const file = write([meta('/w'), user(T0 + 10, other)]);
    expect(inspectRolloutSubmission(file, PROMPT, T0).recorded).toBe(false);
  });

  it('two prompts submitted as one message (Eli 13:59Z, 2426+2429) each match, whitespace-insensitively', () => {
    const second = PROMPT.replace('2426', '2429');
    const file = write([meta('/w'), user(T0 + 10, PROMPT + second)]);
    expect(inspectRolloutSubmission(file, PROMPT, T0).recorded).toBe(true);
    expect(inspectRolloutSubmission(file, second.replace(/\n/g, '\n  '), T0).recorded).toBe(true);
  });

  it('recorded with nothing after it yet is not settled', () => {
    const file = write([meta('/w'), user(T0 + 10, PROMPT)]);
    expect(inspectRolloutSubmission(file, PROMPT, T0)).toEqual({ recorded: true, usageLimitMessage: null, startedWork: false, settled: false });
  });

  it('reads from the pre-submit offset: only what codex wrote after it counts', () => {
    const file = write([meta('/w'), user(T0 + 10, PROMPT)]);
    const offset = rolloutSize(file);
    expect(inspectRolloutSubmission(file, PROMPT, T0, offset).recorded).toBe(false);
    fs.appendFileSync(file, user(T0 + 20, PROMPT) + '\n' + limitFail(T0 + 900) + '\n');
    expect(inspectRolloutSubmission(file, PROMPT, T0, offset)).toEqual({ recorded: true, usageLimitMessage: LIMIT_TEXT, startedWork: false, settled: true });
  });

  it('an offset past the end (file replaced) falls back to the tail', () => {
    const file = write([meta('/w'), user(T0 + 10, PROMPT)]);
    expect(inspectRolloutSubmission(file, PROMPT, T0, 10 ** 9).recorded).toBe(true);
  });

  it('tolerates a half-written last line', () => {
    const file = path.join(dir, 'rollout-p.jsonl');
    fs.writeFileSync(file, [meta('/w'), user(T0 + 10, PROMPT), '{"timestamp":"2026-12-22T05:18:25'].join('\n'));
    expect(inspectRolloutSubmission(file, PROMPT, T0).recorded).toBe(true);
  });
});

describe('parseRolloutMeta', () => {
  it('reads cwd and originator from session_meta, even when the line is cut short', () => {
    const line = meta('/Volumes/Repo-Drive/agents/eli');
    expect(parseRolloutMeta(line)).toEqual({ cwd: '/Volumes/Repo-Drive/agents/eli', originator: 'codex-tui' });
    expect(parseRolloutMeta(line.slice(0, line.indexOf('"cli_version"')))).toEqual({ cwd: '/Volumes/Repo-Drive/agents/eli', originator: 'codex-tui' });
  });
  it('a non-meta first line identifies nothing', () => {
    expect(parseRolloutMeta(user(T0, 'cwd'))).toEqual({ cwd: null, originator: null });
  });
});

describe('createCodexRolloutLocator', () => {
  function rollout(rel: string, cwd: string, mtimeMs: number, originator = 'codex-tui'): string {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, meta(cwd, originator) + '\n');
    fs.utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
    return file;
  }

  it('picks the newest interactive session for this cwd, through a symlink, across date dirs', () => {
    const real = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-'));
    const link = path.join(dir, 'workspace-link');
    fs.symlinkSync(real, link);
    try {
      const old = rollout('2026/12/01/rollout-old.jsonl', real, T0 - 900_000);
      const live = rollout('2026/12/15/rollout-live.jsonl', real, T0 - 1_000);
      rollout('2026/12/22/rollout-exec.jsonl', real, T0, 'codex_exec'); // newer, same cwd, not interactive
      rollout('2026/12/22/rollout-other.jsonl', '/somewhere/else', T0 + 1_000);
      expect(createCodexRolloutLocator(dir, link).locate()).toBe(live);
      expect(old).not.toBe(live);
    } finally {
      fs.rmSync(real, { recursive: true, force: true });
    }
  });

  it('returns null when no session matches, or the directory is missing', () => {
    rollout('2026/12/22/rollout-other.jsonl', '/somewhere/else', T0);
    expect(createCodexRolloutLocator(dir, '/nope').locate()).toBeNull();
    expect(createCodexRolloutLocator(path.join(dir, 'missing'), '/nope').locate()).toBeNull();
  });
});

describe('watchRolloutSubmission', () => {
  const FLOOD = 5 * 1024 * 1024; // past the 4 MiB tail bound
  const flood = (ms: number) => JSON.stringify({ timestamp: at(ms), type: 'response_item', payload: { type: 'function_call_output', output: 'x'.repeat(FLOOD) } });
  const append = (file: string, lines: string[]) => fs.appendFileSync(file, lines.join('\n') + '\n');
  const pinned = (file: string | null) => () => file;

  it('a refusal already seen survives a later flood past the tail bound (Codex repro, PR #60)', () => {
    const file = write([meta('/a')]);
    const w = watchRolloutSubmission(pinned(file), PROMPT, T0, { file, offset: rolloutSize(file) });
    append(file, [started(T0 + 100), user(T0 + 200, PROMPT), limitFail(T0 + 900)]);
    expect(w.poll()).toEqual({ recorded: true, usageLimitMessage: LIMIT_TEXT, startedWork: false, settled: true });
    append(file, [flood(T0 + 2000)]);
    expect(w.poll()).toEqual({ recorded: true, usageLimitMessage: LIMIT_TEXT, startedWork: false, settled: true });
    expect(inspectRolloutSubmission(file, PROMPT, T0).recorded).toBe(false); // what the one-shot read sees
  });

  it('recorded before a flood, refused after it: the refusal still lands on this submission', () => {
    const file = write([meta('/a')]);
    const w = watchRolloutSubmission(pinned(file), PROMPT, T0, { file, offset: rolloutSize(file) });
    append(file, [started(T0 + 100), user(T0 + 200, PROMPT), userItem(T0 + 210)]);
    expect(w.poll()).toEqual({ recorded: true, usageLimitMessage: null, startedWork: false, settled: false });
    append(file, [flood(T0 + 2000), limitFail(T0 + 3000)]);
    expect(w.poll()).toEqual({ recorded: true, usageLimitMessage: LIMIT_TEXT, startedWork: false, settled: true });
  });

  it('a flood between submit and the first poll is read through, not skipped', () => {
    const file = write([meta('/a')]);
    const w = watchRolloutSubmission(pinned(file), PROMPT, T0, { file, offset: rolloutSize(file) });
    append(file, [started(T0 + 100), user(T0 + 200, PROMPT), flood(T0 + 300), limitFail(T0 + 900)]);
    expect(w.poll()?.usageLimitMessage).toBe(LIMIT_TEXT);
  });

  it('a line still being written is read once it is finished', () => {
    const file = write([meta('/a')]);
    const w = watchRolloutSubmission(pinned(file), PROMPT, T0, { file, offset: rolloutSize(file) });
    const line = user(T0 + 200, PROMPT);
    fs.appendFileSync(file, line.slice(0, 40));
    expect(w.poll()?.recorded).toBe(false);
    fs.appendFileSync(file, line.slice(40) + '\n');
    expect(w.poll()?.recorded).toBe(true);
  });

  it('not yet recorded and codex moved to a new rollout: it is found there', () => {
    const a = write([meta('/a')], 'rollout-a.jsonl');
    let current = a;
    let now = 0;
    const w = watchRolloutSubmission(() => current, PROMPT, T0, { file: a, offset: rolloutSize(a) }, () => now);
    expect(w.poll()?.recorded).toBe(false);
    current = write([meta('/a'), user(T0 + 200, PROMPT), reasoning(T0 + 300)], 'rollout-b.jsonl');
    expect(w.poll()?.recorded).toBe(false); // re-locates at most every 30 s
    now += 30_000;
    expect(w.poll()).toEqual({ recorded: true, usageLimitMessage: null, startedWork: true, settled: false });
  });

  it('relocate() forces the next poll to re-locate, inside the throttle (0.179 rollout created at first submit)', () => {
    const a = write([meta('/a')], 'rollout-a.jsonl');
    let current = a;
    const w = watchRolloutSubmission(() => current, PROMPT, T0, { file: a, offset: rolloutSize(a) }, () => 0);
    expect(w.poll()?.recorded).toBe(false);
    current = write([meta('/a'), user(T0 + 200, PROMPT)], 'rollout-b.jsonl');
    expect(w.poll()?.recorded).toBe(false);
    w.relocate();
    expect(w.poll()?.recorded).toBe(true);
  });

  it('a file truncated below the read position is re-read from its tail', () => {
    const file = write([meta('/a'), started(T0 - 5000), done(T0 - 4000)]);
    const w = watchRolloutSubmission(pinned(file), PROMPT, T0, { file, offset: rolloutSize(file) });
    write([user(T0 + 200, PROMPT)]);
    expect(w.poll()?.recorded).toBe(true);
  });

  it('no transcript at all reads as unavailable', () => {
    expect(watchRolloutSubmission(pinned(null), PROMPT, T0).poll()).toBeNull();
  });
});
