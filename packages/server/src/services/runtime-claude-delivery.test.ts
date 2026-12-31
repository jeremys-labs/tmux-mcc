import fs from 'fs';
import os from 'os';
import path from 'path';
import type { AgentMailMessage } from '@agent-comms/mailbox';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EventInboxRecord } from '@agent-comms/event-inbox';
import { deliverRuntimeAgentMail } from './runtime-agent-mail.js';
import { deliverRuntimeEventInbox } from './runtime-event-inbox.js';
import { createRuntimeEventEmitter } from './runtime-events.js';
import { startRuntimeInboxPollers } from './runtime-inbox-pollers.js';
import { createRuntimeTaskQueue } from './runtime-task-queue.js';
import {
  claudeIdleGatePolicy,
  ClaudeNotDeliveredError,
  ClaudeSteppedAsideError,
  createClaudeDelivery,
  createHumanEventAttemptGate,
  eventInboxOriginIsHuman,
  matchesEnding,
  matchesEvent,
  matchesMarker,
  resolveClaudeProjectDir,
  watchTranscripts,
  type PromptMatcher,
} from './runtime-claude-delivery.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function event(): EventInboxRecord {
  return {
    id: 1784,
    source: 'buzz',
    sourceEventId: 'c38f6437',
    eventType: 'buzz.message',
    receivedAt: '2026-12-14T18:53:27.000Z',
    occurredAt: '2026-12-14T18:53:27.000Z',
    ownerAgent: 'zara',
    routeKey: '44d48cf4',
    priority: 'normal',
    risk: 'low',
    status: 'new',
    dedupeKey: 'buzz:c38f6437',
    summary: 'Jeremy left layout feedback',
    payload: { id: 'c38f6437' },
    attempts: 0,
    lastError: null,
    ackedAt: null,
    closedAt: null,
    outcome: null,
  };
}

describe('Claude project directory', () => {
  it('resolves the transcript directory using Claude Code project slugs', () => {
    expect(resolveClaudeProjectDir('/Volumes/Repo-Drive/agents/zara', '/tmp/claude'))
      .toBe('/tmp/claude/projects/-Volumes-Repo-Drive-agents-zara');
    expect(resolveClaudeProjectDir('agents/zara', '/tmp/claude'))
      .toBe(path.join('/tmp/claude/projects', path.resolve('agents/zara').replace(/[^a-zA-Z0-9-]/g, '-')));
  });
});

describe('Claude human-origin delivery policy', () => {
  it('fails open for unknown origins and recognizes pinned fleet-agent Buzz keys', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buzz-pubkeys-'));
    tempDirs.push(dir);
    const pins = path.join(dir, 'agent-pubkeys.json');
    fs.writeFileSync(pins, JSON.stringify({ agents: { isla: 'agent-key' } }));

    expect(eventInboxOriginIsHuman({ source: 'buzz', payload: { pubkey: 'agent-key' } }, pins)).toBe(false);
    expect(eventInboxOriginIsHuman({ source: 'buzz', payload: { pubkey: 'human-key' } }, pins)).toBe(true);
    expect(eventInboxOriginIsHuman({ source: 'buzz', payload: {} }, pins)).toBe(true);
    expect(eventInboxOriginIsHuman({ source: 'unknown', payload: null }, pins)).toBe(true);
    expect(eventInboxOriginIsHuman({ source: 'github', payload: null }, pins)).toBe(false);
    expect(eventInboxOriginIsHuman({ source: 'home_assistant', payload: null }, pins)).toBe(false);
    expect(eventInboxOriginIsHuman({ source: 'buzz', payload: { pubkey: 'agent-key' } }, `${pins}.missing`)).toBe(true);
  });

  it('centralizes idle-gate policy for every wrapper source', () => {
    const attempt = createHumanEventAttemptGate();
    expect(claudeIdleGatePolicy({ source: 'discord' })).toBe(true);
    expect(claudeIdleGatePolicy({ source: 'bluebubbles' })).toBe(true);
    expect(claudeIdleGatePolicy({ source: 'handoff' })).toBe(false);
    expect(claudeIdleGatePolicy({ source: 'agent-mail' })).toBe(false);
    expect(claudeIdleGatePolicy({ source: 'scheduler' })).toBe(false);
    expect(claudeIdleGatePolicy({
      source: 'event-inbox', eventId: '1', event: { source: 'github', payload: {} },
      attemptHumanEventMidTurn: attempt,
    })).toBe(false);
    expect(claudeIdleGatePolicy({
      source: 'event-inbox', eventId: '2', event: { source: 'unknown', payload: {} },
      attemptHumanEventMidTurn: attempt,
    })).toBe(true);
    expect(claudeIdleGatePolicy({
      source: 'event-inbox', eventId: '2', event: { source: 'unknown', payload: {} },
      attemptHumanEventMidTurn: attempt,
    })).toBe(false);
  });

  it('sends every wrapper source through the one delivery path, with its own receipt', () => {
    const wrapper = fs.readFileSync(path.resolve(__dirname, '../claude-wrapper.ts'), 'utf8');
    for (const source of ['discord', 'bluebubbles', 'handoff', 'agent-mail']) {
      expect(wrapper.match(new RegExp(`bypassIdleGate: claudeIdleGatePolicy\\(\\{ source: '${source}' \\}\\)`, 'g'))).toHaveLength(1);
    }
    expect(wrapper.match(/await deliverClaudePrompt\(\{\s*key: /g)).toHaveLength(5);
    expect(wrapper).toContain('matches: matchesMarker(`| id=${message.id} |`)');
    expect(wrapper).toContain('matches: matchesMarker(`message_id="${entry.id}" user=`)');
    expect(wrapper).toContain('matches: matchesMarker(`message_id="${entry.id}"`)');
    // Mail and fleet agents make room for a person; a person's message never does.
    expect(wrapper.match(/shouldStepAside: taskQueue\.personWaiting/g)).toHaveLength(2);
    expect(wrapper).toContain('...(humanOrigin ? {} : { shouldStepAside: taskQueue.personWaiting })');
    expect(wrapper).toContain('if (!(error instanceof ClaudeSteppedAsideError)) incident.failed(request.key, error);');
    // Mail recovered after a restart had its turn already and is brought back on purpose.
    expect(wrapper).toContain("...(message.status === 'new' ? { sentAt: message.createdAt } : {})");
    expect(wrapper).toContain('...(entry.replayed_from ? {} : { sentAt: entry.timestamp })');
    expect(wrapper).toContain('sentAt: event.receivedAt');
    expect(wrapper).toContain('sentAt: entry.ts');
    expect(wrapper).toContain('matches: matchesEnding(prompt)');
    expect(wrapper).toContain('matches: matchesEvent(eventId)');
    // Typing outside the delivery path would bring back a message acked without a turn.
    expect(wrapper.match(/submitRuntimePrompt\(/g)).toHaveLength(1);
    expect(wrapper).not.toMatch(/bypassIdleGate:\s*(?:true|false)/);
  });

  it('allows one human mid-turn attempt, then forces retries through the idle gate', () => {
    const bypass = createHumanEventAttemptGate();
    expect(bypass('1784', true)).toBe(true);
    expect(bypass('1784', true)).toBe(false);
    expect(bypass('1785', true)).toBe(true);
    expect(bypass('1786', false)).toBe(false);
  });
});


const userTurn = (content: unknown) => ({ type: 'user', message: { role: 'user', content } });
const pickedUp = (prompt: string) => ({ type: 'attachment', attachment: { type: 'queued_command', prompt } });
const enqueued = (content: string) => ({ type: 'queue-operation', operation: 'enqueue', content });

function projectDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-delivery-'));
  tempDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'session.jsonl'), '');
  return dir;
}

function record(dir: string, entry: unknown, file = 'session.jsonl'): void {
  fs.appendFileSync(path.join(dir, file), `${JSON.stringify(entry)}\n`);
}

describe('what counts as a turn in the session log', () => {
  const event = '[Event Inbox] New buzz event for zara.\nid: 1784\ntype: buzz.message\n';
  const poll = (matches: PromptMatcher, ...entries: unknown[]) => {
    const dir = projectDir();
    const watch = watchTranscripts(dir, matches);
    entries.forEach((entry) => record(dir, entry));
    return watch.poll();
  };

  it.each([
    ['a user turn', [userTurn(event)], 'received'],
    ['a user turn in parts', [userTurn([{ type: 'text', text: event }])], 'received'],
    ['a queued message that was picked up', [enqueued(event), pickedUp(event)], 'received'],
    ['a message still in the queue', [enqueued(event)], 'queued'],
    ['an answer that mentions it', [{ type: 'assistant', message: { role: 'assistant', content: event } }], 'absent'],
    ['a tool result that quotes it', [userTurn([{ type: 'tool_result', content: event }])], 'absent'],
    ['a prompt that quotes it', [pickedUp(`[Answer Context] quoted:\n${event}`)], 'absent'],
    ['another event with a longer id', [userTurn(event.replace('1784', '17845'))], 'absent'],
  ])('%s', (_name, entries, expected) => {
    expect(poll(matchesEvent('1784'), ...entries)).toBe(expected);
  });

  it('finds a mail id that Claude split with its paste tags', () => {
    const text = '[Answer Context] x\n[Agent Mail] New | subject=Hi | id=msg_c0e0\n<pasted_content id="b47b">\n32fb | requires_response=false\n</pasted_content id="b47b">\n\nbody';
    expect(poll(matchesMarker('| id=msg_c0e032fb |'), userTurn(text))).toBe('received');
    expect(poll(matchesMarker('| id=msg_c0e032 |'), userTurn(text))).toBe('absent');
  });

  it('knows a handoff by its end, not by its start alone', () => {
    const handoff = `[Runtime Handoff]\n\n${'context '.repeat(60)}\nNext: deploy`;
    expect(poll(matchesEnding(handoff), userTurn(handoff))).toBe('received');
    expect(poll(matchesEnding(handoff), userTurn(handoff.slice(0, 300)))).toBe('absent');
  });

  it('reads a line only once it is complete, reads new session files, and ignores old turns', () => {
    const dir = projectDir();
    record(dir, userTurn(event));
    const watch = watchTranscripts(dir, matchesEvent('1784'));
    expect(watch.poll()).toBe('absent');
    const line = `${JSON.stringify(userTurn(event))}\n`;
    fs.appendFileSync(path.join(dir, 'next.jsonl'), line.slice(0, 50));
    expect(watch.poll()).toBe('absent');
    fs.appendFileSync(path.join(dir, 'next.jsonl'), line.slice(50));
    expect(watch.poll()).toBe('received');
  });
});

/** Claude's window as far as delivery can see it: a box, a status line and a session log. */
class FakeClaude {
  readonly dir = projectDir();
  box = '';
  working = false;
  dialog = false;
  /** Enters that do nothing, like Nova's on 2026-12-28. */
  loseEnters = 0;
  /** Texts that go nowhere, like the mails typed into a working agent. */
  swallow = 0;
  recordTurns = true;
  typed: string[] = [];
  enters = 0;
  keys = 0;
  keyAt = 0;

  screen = (): string => {
    const rule = '─'.repeat(40);
    if (this.dialog) return `${rule}\n Do you want to proceed?\n ❯ 1. Yes\n Esc to cancel`;
    return `✻ Brewed for 9s · done\n${rule}\n❯\u00a0${this.box}\n${rule}\n  bypass permissions on${this.working ? ' · esc to interrupt' : ''}`;
  };

  person(text: string): void { this.box += text; this.press(); }
  press(): void { this.keys += 1; this.keyAt = Date.now(); }

  enter = (): void => {
    this.enters += 1;
    if (this.loseEnters > 0) { this.loseEnters -= 1; return; }
    const text = this.box;
    if (!text) return;
    this.box = '';
    if (this.recordTurns) record(this.dir, this.working ? enqueued(text) : userTurn(text));
  };

  type = async (prompt: string): Promise<void> => {
    this.typed.push(prompt);
    if (this.swallow > 0) { this.swallow -= 1; return; }
    this.box = prompt;
    this.enter();
  };

  delivery(overrides: Partial<Parameters<typeof createClaudeDelivery>[0]> = {}) {
    return createClaudeDelivery({
      projectDir: this.dir, readScreen: this.screen, typePrompt: this.type, pressEnter: this.enter,
      exclusive: (run) => run(), keystrokes: () => this.keys, msSinceKeystroke: () => Date.now() - this.keyAt,
      idleTimeoutMs: 60, receiptTimeoutMs: 40, stableMs: 10, enterEveryMs: 10, pollMs: 1, ...overrides,
    });
  }
}

const mail = (id = 'msg_1') => ({
  key: `mail ${id}`,
  prompt: `[Agent Mail] New message from isla | subject=Hi | id=${id} | requires_response=false body of ${id}`,
  matches: matchesMarker(`| id=${id} |`),
});
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A clock that moves 1 ms per step and stands still while the Mac is too busy to run the test. */
function useSteadyClock(): void {
  beforeEach(() => {
    vi.useFakeTimers({
      shouldAdvanceTime: true, advanceTimeDelta: 1,
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
  });
  afterEach(() => { vi.useRealTimers(); });
}

describe('delivering a prompt to Claude', () => {
  useSteadyClock();

  it('types once and resolves on the turn', async () => {
    const claude = new FakeClaude();
    await claude.delivery().deliver(mail());
    expect(claude.typed).toHaveLength(1);
    expect(claude.enters).toBe(1);
  });

  it('presses Enter again when it did not take, and does not type again (Nova, 2026-12-28)', async () => {
    const claude = new FakeClaude();
    claude.loseEnters = 2;
    const log = vi.fn();
    await claude.delivery({ log }).deliver(mail());
    expect(claude.typed).toHaveLength(1);
    expect(claude.enters).toBe(3);
    expect(log).toHaveBeenCalledWith('mail msg_1 is still in the input box; pressing Enter again');
  });

  it('goes on with Enter on the next attempt instead of typing into its own text', async () => {
    const claude = new FakeClaude();
    claude.loseEnters = 1_000;
    const delivery = claude.delivery();
    await expect(delivery.deliver(mail())).rejects.toThrow('our text is in the input box');
    claude.loseEnters = 0;
    await delivery.deliver(mail());
    expect(claude.typed).toHaveLength(1);
  });

  it('knows its text in the box although the retry comes with a newer clock and context', async () => {
    const claude = new FakeClaude();
    claude.loseEnters = 1_000;
    const delivery = claude.delivery();
    const at = (time: string) => ({ ...mail(), prompt: `[Answer Context] It is ${time}.\n${mail().prompt}` });
    await expect(delivery.deliver(at('3:51 PM'))).rejects.toThrow('our text is in the input box');
    claude.loseEnters = 0;
    await delivery.deliver(at('3:53 PM'));
    expect(claude.typed).toHaveLength(1);
  });

  it.each([
    ['typed behind our text', (claude: FakeClaude) => claude.person(' wait')],
    ['touched and put back', (claude: FakeClaude) => { claude.keys += 1; }],
  ])('never sends a box a person has %s', async (_name, touch) => {
    const claude = new FakeClaude();
    claude.loseEnters = 1;
    const delivery = claude.delivery({ enterEveryMs: 15 });
    const result = expect(delivery.deliver(mail())).rejects.toBeInstanceOf(ClaudeNotDeliveredError);
    await sleep(3);
    if (claude.typed.length === 0) await vi.waitFor(() => expect(claude.typed).toHaveLength(1), { interval: 1 });
    touch(claude);
    await result;
    await expect(delivery.deliver(mail())).rejects.toBeInstanceOf(ClaudeNotDeliveredError);
    expect(claude.enters).toBe(1);
    expect(claude.typed).toHaveLength(1);
  });

  it.each([false, true])('neither types over a person nor sends their text (person waiting: %s)', async (bypassIdleGate) => {
    const claude = new FakeClaude();
    claude.person('half a sentence');
    await expect(claude.delivery().deliver({ ...mail(), bypassIdleGate })).rejects.toThrow('the input box holds other text');
    expect(claude).toMatchObject({ typed: [], enters: 0, box: 'half a sentence' });
  });

  it.each([false, true])('types nothing while someone is typing, even if the box still looks empty (person waiting: %s)', async (bypassIdleGate) => {
    const claude = new FakeClaude();
    claude.press(); // pressed, not on the screen yet
    const typing = setInterval(() => claude.press(), 5);
    const delivery = claude.delivery({ stableMs: 25 });
    await expect(delivery.deliver({ ...mail(), bypassIdleGate })).rejects.toThrow('someone is typing');
    expect(claude).toMatchObject({ typed: [], enters: 0 });
    clearInterval(typing);
    await delivery.deliver({ ...mail(), bypassIdleGate });
    expect(claude.typed).toHaveLength(1);
  });

  it('does not type when a key is pressed at the last moment', async () => {
    const claude = new FakeClaude();
    const delivery = claude.delivery({ exclusive: (run) => { claude.press(); return run(); } });
    await expect(delivery.deliver(mail())).rejects.toThrow('someone is typing');
    expect(claude).toMatchObject({ typed: [], enters: 0 });
  });

  it('does not type when a key comes during the step before typing (model switch, 1.5 s)', async () => {
    const claude = new FakeClaude();
    const delivery = claude.delivery();
    await expect(delivery.deliver({ ...mail(), onBeforeType: () => claude.press() })).rejects.toThrow('someone is typing');
    expect(claude).toMatchObject({ typed: [], enters: 0 });
    await delivery.deliver(mail());
    expect(claude.typed).toHaveLength(1);
  });

  it('does not press Enter again when a key came while it was typing', async () => {
    const claude = new FakeClaude();
    claude.loseEnters = 1_000;
    const delivery = claude.delivery({ typePrompt: async (prompt) => { await claude.type(prompt); claude.press(); } });
    await expect(delivery.deliver(mail())).rejects.toThrow('our text is in the input box');
    expect(claude.enters).toBe(1);
  });

  it('types a lost text again', async () => {
    const claude = new FakeClaude();
    claude.swallow = 1;
    const delivery = claude.delivery();
    await expect(delivery.deliver(mail())).rejects.toThrow('the input box is empty');
    await delivery.deliver(mail());
    expect(claude.typed).toHaveLength(2);
  });

  it('stops after three typings when the session log never shows the turn', async () => {
    const claude = new FakeClaude();
    claude.recordTurns = false;
    const delivery = claude.delivery();
    for (let i = 0; i < 5; i += 1) await expect(delivery.deliver(mail())).rejects.toBeInstanceOf(ClaudeNotDeliveredError);
    expect(claude.typed).toHaveLength(3);
    await expect(delivery.deliver(mail())).rejects.toThrow('typed 3 times');
  });

  it('does not type into a question box', async () => {
    const claude = new FakeClaude();
    claude.dialog = true;
    await expect(claude.delivery().deliver({ ...mail(), bypassIdleGate: true })).rejects.toThrow('no input box');
    expect(claude.typed).toHaveLength(0);
  });

  it('waits while Claude works, and says so', async () => {
    const claude = new FakeClaude();
    claude.working = true;
    await expect(claude.delivery().deliver(mail())).rejects.toMatchObject({ busy: true, reason: 'Claude is working' });
    expect(claude.typed).toHaveLength(0);
  });

  it('is not fooled by a working agent that looks idle for a moment', async () => {
    const claude = new FakeClaude();
    claude.working = true;
    let looks = 0;
    const readScreen = () => {
      looks += 1;
      claude.working = looks % 5 !== 0; // idle for one look in five
      const seen = claude.screen();
      claude.working = true;
      return seen;
    };
    await expect(claude.delivery({ readScreen }).deliver(mail())).rejects.toBeInstanceOf(ClaudeNotDeliveredError);
    expect(looks).toBeGreaterThan(10);
    expect(claude.typed).toHaveLength(0);
  });

  it('lets Claude queue a person\'s message mid-turn, and never types it a second time', async () => {
    const claude = new FakeClaude();
    claude.working = true;
    const delivery = claude.delivery();
    const message = { ...mail(), bypassIdleGate: true };
    await expect(delivery.deliver(message)).rejects.toThrow('waiting in its queue');
    claude.working = false;
    await expect(delivery.deliver(message)).rejects.toThrow('waiting in its queue');
    record(claude.dir, pickedUp(message.prompt));
    await delivery.deliver(message);
    expect(claude.typed).toHaveLength(1);
  });

  it('accepts a receipt that comes between two attempts', async () => {
    const claude = new FakeClaude();
    claude.recordTurns = false;
    const delivery = claude.delivery();
    await expect(delivery.deliver(mail())).rejects.toBeInstanceOf(ClaudeNotDeliveredError);
    record(claude.dir, userTurn(mail().prompt));
    claude.working = true;
    await delivery.deliver(mail());
    expect(claude.typed).toHaveLength(1);
  });

  it('does not type a message whose turn came before a restart of the wrapper', async () => {
    const claude = new FakeClaude();
    record(claude.dir, userTurn(mail().prompt));
    await claude.delivery().deliver({ ...mail(), sentAt: new Date(Date.now() - 60_000).toISOString() });
    expect(claude.typed).toHaveLength(0);
  });

  it('types a message that only waited in the queue of a session that ended', async () => {
    const claude = new FakeClaude();
    record(claude.dir, enqueued(mail().prompt));
    await claude.delivery().deliver({ ...mail(), sentAt: new Date(Date.now() - 60_000).toISOString() });
    expect(claude.typed).toHaveLength(1);
  });

  it('types a message again that is resent on purpose although it had a turn', async () => {
    const claude = new FakeClaude();
    record(claude.dir, userTurn(mail().prompt));
    await claude.delivery().deliver(mail());
    expect(claude.typed).toHaveLength(1);
  });

  it('still wants the turn when there is no screen to read', async () => {
    const claude = new FakeClaude();
    claude.swallow = 1;
    const delivery = claude.delivery({ readScreen: undefined });
    await expect(delivery.deliver(mail())).rejects.toThrow('no turn in the session log');
    await delivery.deliver(mail());
    expect(claude.typed).toHaveLength(2);
  });
});

describe('acking', () => {
  useSteadyClock();
  const events = () => createRuntimeEventEmitter({ agent: 'nova', runtime: 'claude', sinks: [] });
  beforeEach(() => { vi.stubEnv('OPEN_BRAIN_RUNTIME_DISABLED', '1'); vi.stubEnv('AGENTS_ROOT', projectDir()); });
  afterEach(() => vi.unstubAllEnvs());

  it.each([[0, 1], [1_000, 0]])('acks a mail only when its turn is there (%i lost Enters)', async (loseEnters, acks) => {
    const claude = new FakeClaude();
    claude.loseEnters = loseEnters;
    const delivery = claude.delivery();
    const ackMessage = vi.fn();
    const run = deliverRuntimeAgentMail({
      agentKey: 'nova',
      message: {
        id: 'msg_1', correlationId: 'c', fromAgent: 'isla', toAgent: 'nova', type: 'note', priority: 'normal', subject: 'Hi',
        bodyMd: 'Post this', relatedProject: null, requiresResponse: false, status: 'new', createdAt: '2026-12-28T20:50:00.000Z', ackedAt: null, closedAt: null,
      } as unknown as AgentMailMessage,
      mailStore: { ackMessage },
      events: events(),
      runtimeLogPath: path.join(claude.dir, 'runtime.log'),
      submitPrompt: (prompt, message) => delivery.deliver({ key: message.id, prompt, matches: matchesMarker(`| id=${message.id} |`) }),
    });
    if (acks) await run; else await expect(run).rejects.toBeInstanceOf(ClaudeNotDeliveredError);
    expect(ackMessage).toHaveBeenCalledTimes(acks);
  });

  it('acks an event that arrives during a turn only after its own turn', async () => {
    const claude = new FakeClaude();
    claude.working = true;
    const delivery = claude.delivery({ idleTimeoutMs: 1_000 });
    const ackEvent = vi.fn();
    const run = deliverRuntimeEventInbox({
      agentKey: 'zara', event: event(), eventInbox: { ackEvent }, events: events(),
      runtimeLogPath: path.join(claude.dir, 'runtime.log'),
      submitPrompt: (prompt, item) => delivery.deliver({ key: 'event', prompt, matches: matchesEvent(String(item.id)) }),
    });
    await sleep(15);
    expect(claude.typed).toHaveLength(0);
    claude.working = false;
    await run;
    expect(ackEvent).toHaveBeenCalledExactlyOnceWith('zara', 1784);
  });
});

// 2026-12-31: Jeremy's message to Marcus waited behind three mails, each waiting for a free moment.
describe('a person writes while mail waits for a working agent', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    vi.stubEnv('OPEN_BRAIN_RUNTIME_DISABLED', '1');
    vi.stubEnv('AGENTS_ROOT', projectDir());
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

  async function pass(ms: number): Promise<void> {
    for (let t = 0; t < ms; t += 250) {
      await vi.advanceTimersByTimeAsync(250);
      await new Promise((resolve) => setImmediate(resolve)); // file reads of the context lookup
    }
  }

  /** The real queue, pollers and delivery, with the times the wrapper uses. */
  function agent() {
    const claude = new FakeClaude();
    claude.working = true;
    claude.keyAt = -Infinity;
    const queue = createRuntimeTaskQueue({ defaultTimeoutMs: 180_000 });
    const delivery = claude.delivery({ idleTimeoutMs: 90_000, receiptTimeoutMs: 20_000, stableMs: 2_000, enterEveryMs: 3_000, pollMs: 250 });
    const mails: AgentMailMessage[] = [];
    const inbox: EventInboxRecord[] = [];
    const acked: string[] = [];
    const midTurn = createHumanEventAttemptGate();
    const runtimeLogPath = path.join(claude.dir, 'runtime.log');
    const pollers = startRuntimeInboxPollers({
      agentKey: 'marcus', contentRoot: claude.dir, events: createRuntimeEventEmitter({ agent: 'marcus', runtime: 'claude', sinks: [] }),
      openBrainConfig: null, runtimeLogPath, enqueue: queue.enqueue,
      discord: { submitPrompt: async () => {} },
      blueBubbles: { submitPrompt: async () => {} },
      agentMail: {
        mailStore: {
          listInbox: ({ status }: { status?: string }) => (status === 'new' ? mails.filter((m) => !acked.includes(m.id)) : []),
          ackMessage: (_agent: string, id: string) => { acked.push(id); },
        } as never,
        submitPrompt: (prompt, message) => delivery.deliver({
          key: `mail ${message.id}`, prompt, matches: matchesMarker(`| id=${message.id} |`), shouldStepAside: queue.personWaiting,
        }),
      },
      eventInbox: {
        eventInbox: {
          listInbox: () => inbox.filter((e) => !acked.includes(String(e.id))),
          ackEvent: (_agent: string, id: number) => { acked.push(String(id)); },
        } as never,
        submitPrompt: (prompt, item) => delivery.deliver({
          key: `event-inbox ${item.id}`, prompt, matches: matchesEvent(String(item.id)),
          bypassIdleGate: claudeIdleGatePolicy({ source: 'event-inbox', eventId: String(item.id), event: item, attemptHumanEventMidTurn: midTurn }),
        }),
      },
    });
    const send = (id: string) => mails.push({
      id, correlationId: 'c', fromAgent: 'isla', toAgent: 'marcus', type: 'note', priority: 'normal', subject: 'Hi', bodyMd: 'Read this',
      relatedProject: null, requiresResponse: false, status: 'new', createdAt: new Date().toISOString(), ackedAt: null, closedAt: null,
    } as unknown as AgentMailMessage);
    const typedCount = (id: string) => claude.typed.filter((text) => text.includes(`id=${id} |`)).length;
    return { claude, pollers, inbox, acked, send, typedCount, runtimeLogPath };
  }

  it('gets the message in within 10 seconds, and each mail arrives once afterwards', async () => {
    const { claude, pollers, inbox, acked, send, typedCount } = agent();
    const ids = ['msg_1', 'msg_2', 'msg_3'];
    ids.forEach(send);
    await pass(30_000);
    expect(claude.typed).toHaveLength(0);

    inbox.push(event());
    // Claude takes a queued message in at its next step, here within 2 seconds.
    const steps = setInterval(() => {
      const last = claude.typed.at(-1);
      if (claude.working && last) record(claude.dir, pickedUp(last));
    }, 2_000);
    await pass(10_000);
    clearInterval(steps);
    expect(acked).toEqual(['1784']);
    expect(claude.typed).toHaveLength(1);

    await pass(100_000);
    expect(acked).toEqual(['1784']);
    claude.working = false;
    await pass(60_000);
    pollers.stop();
    expect([...acked].sort()).toEqual(['1784', ...ids]);
    expect(ids.map(typedCount)).toEqual([1, 1, 1]);
    expect(claude.typed).toHaveLength(4);
  });

  it('does not let another agent\'s Buzz message push in', async () => {
    const pins = path.join(projectDir(), 'pins.json');
    fs.writeFileSync(pins, JSON.stringify({ agents: { isla: 'agent-key' } }));
    vi.stubEnv('BUZZ_AGENT_PUBKEYS', pins);
    const { claude, pollers, inbox, send, runtimeLogPath } = agent();
    send('msg_1');
    await pass(10_000);
    inbox.push({ ...event(), payload: { pubkey: 'agent-key' } });
    await pass(20_000);
    pollers.stop();
    expect(claude.typed).toHaveLength(0);
    expect(fs.existsSync(runtimeLogPath) ? fs.readFileSync(runtimeLogPath, 'utf8') : '').not.toContain('goes first');
  });
});

describe('stepping aside for a person', () => {
  useSteadyClock();

  it('ends the wait without typing, and the next attempt delivers once', async () => {
    const claude = new FakeClaude();
    claude.working = true;
    const delivery = claude.delivery();
    let person = true;
    const message = { ...mail(), shouldStepAside: () => person };
    await expect(delivery.deliver(message)).rejects.toBeInstanceOf(ClaudeSteppedAsideError);
    expect(claude.typed).toHaveLength(0);
    person = false;
    claude.working = false;
    await delivery.deliver(message);
    expect(claude.typed).toHaveLength(1);
  });

  it('first presses Enter on its own text, which would block the person\'s message too', async () => {
    const claude = new FakeClaude();
    claude.loseEnters = 1_000;
    const delivery = claude.delivery();
    let person = false;
    const message = { ...mail(), shouldStepAside: () => person };
    await expect(delivery.deliver(message)).rejects.toThrow('our text is in the input box');
    person = true;
    claude.loseEnters = 0;
    await delivery.deliver(message);
    expect(claude.typed).toHaveLength(1);
  });
});
