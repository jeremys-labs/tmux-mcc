import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EventInboxRecord } from '@agent-comms/event-inbox';
import { deliverRuntimeEventInbox } from './runtime-event-inbox.js';
import { createRuntimeEventEmitter } from './runtime-events.js';
import {
  claudeScreenIsIdle,
  claudeIdleGatePolicy,
  createHumanEventAttemptGate,
  deliverClaudeEventWithReceipt,
  eventInboxOriginIsHuman,
  resolveClaudeProjectDir,
  snapshotClaudeTranscripts,
  waitForClaudeEventReceipt,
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

async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error('condition was not reached');
}

describe('Claude idle detection', () => {
  it('requires the visible prompt and rejects the same composer during an active turn', () => {
    expect(claudeScreenIsIdle('✢ Hatching… (9m · thinking)\n  esc to interrupt\n❯ ')).toBe(false);
    expect(claudeScreenIsIdle('✻ Brewed for 9s · done\n────────\n❯ \n  bypass permissions on')).toBe(true);
    expect(claudeScreenIsIdle('no composer yet')).toBe(false);
    expect(claudeScreenIsIdle(null)).toBe(false);
  });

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

  it('wires every wrapper source through the centralized policy', () => {
    const wrapper = fs.readFileSync(path.resolve(__dirname, '../claude-wrapper.ts'), 'utf8');
    for (const source of ['discord', 'bluebubbles', 'handoff', 'agent-mail']) {
      const call = new RegExp(`bypassIdleGate: claudeIdleGatePolicy\\(\\{ source: '${source}' \\}\\)`, 'g');
      expect(wrapper.match(call)).toHaveLength(1);
    }
    expect(wrapper.match(/const bypassIdleGate = claudeIdleGatePolicy\(\{[\s\S]*?source: 'event-inbox',[\s\S]*?\}\);/g))
      .toHaveLength(1);
    expect(wrapper.match(/formatInjectionLog\('event-inbox', event\.id, prompt\)\),\s*bypassIdleGate,\s*receiptCursor,\s*\);/g))
      .toHaveLength(1);
    expect(wrapper.match(/deliverClaudeEventWithReceipt\(\{[\s\S]*?bypassIdleGate,\s*\.\.\.\(receiptCursor \? \{ receiptCursor \} : \{\}\),/g))
      .toHaveLength(1);
    expect(wrapper).not.toMatch(/bypassIdleGate:\s*(?:true|false)/);
    expect(wrapper).toContain('humanEventReceiptCursors.get(eventId) ?? snapshotClaudeTranscripts(claudeProjectDir)');
  });

  it('allows one human mid-turn attempt, then forces retries through the idle gate', () => {
    const bypass = createHumanEventAttemptGate();
    expect(bypass('1784', true)).toBe(true);
    expect(bypass('1784', true)).toBe(false);
    expect(bypass('1785', true)).toBe(true);
    expect(bypass('1786', false)).toBe(false);
  });
});

describe('Claude event-inbox consumption receipt', () => {
  it('reuses the first cursor so a late receipt prevents retry submission', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-receipt-'));
    tempDirs.push(projectDir);
    const transcript = path.join(projectDir, 'session.jsonl');
    fs.writeFileSync(transcript, '');
    const cursor = snapshotClaudeTranscripts(projectDir);
    const submit = vi.fn(async () => undefined);

    await expect(deliverClaudeEventWithReceipt({
      projectDir, eventId: '1784', bypassIdleGate: true, receiptCursor: cursor,
      receiptTimeoutMs: 5, pollMs: 1, submit,
    })).rejects.toThrow('did not consume event-inbox 1784');
    fs.appendFileSync(transcript, `${JSON.stringify({
      type: 'user', message: { role: 'user', content: '[Event Inbox] Late event.\nid: 1784\n' },
    })}\n`);

    await deliverClaudeEventWithReceipt({
      readScreen: () => '✢ Busy\n  esc to interrupt\n❯ ',
      projectDir, eventId: '1784', receiptCursor: cursor,
      idleTimeoutMs: 5, receiptTimeoutMs: 5, pollMs: 1, submit,
    });
    expect(submit).toHaveBeenCalledOnce();
  });

  it('checks the retained cursor after the idle wait before retry submission', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-receipt-'));
    tempDirs.push(projectDir);
    const transcript = path.join(projectDir, 'session.jsonl');
    fs.writeFileSync(transcript, '');
    const cursor = snapshotClaudeTranscripts(projectDir);
    const submit = vi.fn(async () => undefined);

    await expect(deliverClaudeEventWithReceipt({
      projectDir, eventId: '1784', bypassIdleGate: true, receiptCursor: cursor,
      receiptTimeoutMs: 5, pollMs: 1, submit,
    })).rejects.toThrow('did not consume event-inbox 1784');

    let screenReads = 0;
    await deliverClaudeEventWithReceipt({
      readScreen: () => {
        screenReads += 1;
        if (screenReads === 1) return '✢ Busy\n  esc to interrupt\n❯ ';
        fs.appendFileSync(transcript, `${JSON.stringify({
          type: 'user', message: { role: 'user', content: '[Event Inbox] Late event.\nid: 1784\n' },
        })}\n`);
        return '✻ Done\n────────\n❯ ';
      },
      projectDir, eventId: '1784', receiptCursor: cursor,
      idleTimeoutMs: 50, receiptTimeoutMs: 5, pollMs: 1, submit,
    });

    expect(screenReads).toBeGreaterThanOrEqual(2);
    expect(submit).toHaveBeenCalledOnce();
  });
  it('delivers a human event while the pane is busy and ACKs only on its queued-command receipt', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-receipt-'));
    tempDirs.push(projectDir);
    const transcript = path.join(projectDir, 'session.jsonl');
    fs.writeFileSync(transcript, '');

    await deliverClaudeEventWithReceipt({
      readScreen: () => '✢ Hatching…\n  esc to interrupt\n❯ ',
      bypassIdleGate: true,
      projectDir,
      eventId: '1784',
      idleTimeoutMs: 5,
      receiptTimeoutMs: 50,
      pollMs: 1,
      submit: async () => {
        fs.appendFileSync(transcript, `${JSON.stringify({
          type: 'attachment',
          attachment: { type: 'queued_command', prompt: '[Event Inbox] New buzz event.\nid: 1784\n' },
        })}\n`);
      },
    });
  });

  it('delivers without a tmux screen while still requiring a transcript receipt', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-receipt-'));
    tempDirs.push(projectDir);
    const transcript = path.join(projectDir, 'session.jsonl');
    fs.writeFileSync(transcript, '');
    const submit = vi.fn(async () => {
      fs.appendFileSync(transcript, `${JSON.stringify({
        type: 'user',
        message: { role: 'user', content: '[Event Inbox] New buzz event.\nid: 1784\n' },
      })}\n`);
    });

    await deliverClaudeEventWithReceipt({
      projectDir,
      eventId: '1784',
      receiptTimeoutMs: 50,
      pollMs: 1,
      submit,
    });

    expect(submit).toHaveBeenCalledOnce();
  });

  it('rejects without a tmux screen when submission produces no transcript receipt', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-receipt-'));
    tempDirs.push(projectDir);
    fs.writeFileSync(path.join(projectDir, 'session.jsonl'), '');
    const submit = vi.fn(async () => undefined);

    await expect(deliverClaudeEventWithReceipt({
      projectDir,
      eventId: '1784',
      receiptTimeoutMs: 5,
      pollMs: 1,
      submit,
    })).rejects.toThrow('did not consume event-inbox 1784');

    expect(submit).toHaveBeenCalledOnce();
  });

  it('snapshots before submit so a synchronously written user turn is observed', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-receipt-'));
    tempDirs.push(projectDir);
    const transcript = path.join(projectDir, 'session.jsonl');
    fs.writeFileSync(transcript, '');

    await deliverClaudeEventWithReceipt({
      readScreen: () => '✻ Done\n────────\n❯ ',
      projectDir,
      eventId: '1784',
      receiptTimeoutMs: 50,
      pollMs: 1,
      submit: async () => {
        fs.appendFileSync(transcript, `${JSON.stringify({
          type: 'user',
          message: { role: 'user', content: '[Event Inbox] New buzz event.\nid: 1784\n' },
        })}\n`);
      },
    });
  });

  it('does not ACK an event arriving during a tool turn until its transcript user turn exists', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-receipt-'));
    tempDirs.push(projectDir);
    const transcript = path.join(projectDir, 'session.jsonl');
    fs.writeFileSync(transcript, '');

    let screen = '✢ Hatching… (9m · thinking)\n  esc to interrupt\n❯ ';
    let submitted = false;
    const ackEvent = vi.fn();
    const delivery = deliverRuntimeEventInbox({
      agentKey: 'zara',
      event: event(),
      eventInbox: { ackEvent },
      events: createRuntimeEventEmitter({ agent: 'zara', runtime: 'claude', sinks: [] }),
      runtimeLogPath: path.join(projectDir, 'runtime.log'),
      submitPrompt: async (prompt, inboxEvent) => {
        await deliverClaudeEventWithReceipt({
          readScreen: () => screen,
          projectDir,
          eventId: String(inboxEvent.id),
          idleTimeoutMs: 1_000,
          receiptTimeoutMs: 1_000,
          pollMs: 1,
          submit: async () => {
            submitted = true;
            expect(prompt).toContain('id: 1784');
          },
        });
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(submitted).toBe(false);
    expect(ackEvent).not.toHaveBeenCalled();

    screen = '✻ Brewed for 9s · done\n────────\n❯ ';
    await waitUntil(() => submitted);
    expect(ackEvent).not.toHaveBeenCalled();

    fs.appendFileSync(transcript, `${JSON.stringify({
      type: 'assistant',
      message: { role: 'assistant', content: 'not a receipt' },
    })}\n`);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(ackEvent).not.toHaveBeenCalled();

    fs.appendFileSync(transcript, `${JSON.stringify({
      type: 'user',
      message: { role: 'user', content: '[Event Inbox] New buzz event for zara.\nid: 1784\ntype: buzz.message\n' },
    })}\n`);
    await delivery;

    expect(ackEvent).toHaveBeenCalledOnce();
    expect(ackEvent).toHaveBeenCalledWith('zara', 1784);
  });

  it('times out without accepting an assistant mention as consumption', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-receipt-'));
    tempDirs.push(projectDir);
    const transcript = path.join(projectDir, 'session.jsonl');
    fs.writeFileSync(transcript, '');
    const cursor = snapshotClaudeTranscripts(projectDir);
    fs.appendFileSync(transcript, `${JSON.stringify({
      type: 'assistant',
      message: { role: 'assistant', content: '[Event Inbox]\nid: 1784\n' },
    })}\n`);

    await expect(waitForClaudeEventReceipt(cursor, '1784', { timeoutMs: 5, pollMs: 1 }))
      .rejects.toThrow('did not consume event-inbox 1784');
  });

  it('does not accept a longer event id that only shares the requested prefix', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-receipt-'));
    tempDirs.push(projectDir);
    const transcript = path.join(projectDir, 'session.jsonl');
    fs.writeFileSync(transcript, '');
    const cursor = snapshotClaudeTranscripts(projectDir);
    fs.appendFileSync(transcript, `${JSON.stringify({
      type: 'user',
      message: { role: 'user', content: '[Event Inbox] New buzz event.\nid: 1784\n' },
    })}\n`);

    await expect(waitForClaudeEventReceipt(cursor, '178', { timeoutMs: 5, pollMs: 1 }))
      .rejects.toThrow('did not consume event-inbox 178');
  });

  it('does not accept a queue operation before the queued command is consumed', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-receipt-'));
    tempDirs.push(projectDir);
    const transcript = path.join(projectDir, 'session.jsonl');
    fs.writeFileSync(transcript, '');
    const cursor = snapshotClaudeTranscripts(projectDir);
    fs.appendFileSync(transcript, `${JSON.stringify({
      type: 'queue-operation',
      operation: 'enqueue',
      content: '[Event Inbox] New buzz event.\nid: 1784\n',
    })}\n`);

    await expect(waitForClaudeEventReceipt(cursor, '1784', { timeoutMs: 5, pollMs: 1 }))
      .rejects.toThrow('did not consume event-inbox 1784');

    const consumedCursor = snapshotClaudeTranscripts(projectDir);
    fs.appendFileSync(transcript, `${JSON.stringify({
      type: 'attachment',
      attachment: {
        type: 'queued_command',
        prompt: '[Event Inbox] New buzz event.\nid: 1784\n',
      },
    })}\n`);
    await waitForClaudeEventReceipt(consumedCursor, '1784', { timeoutMs: 50, pollMs: 1 });
  });

  it('does not accept an event quoted inside an answer-context queued command', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-receipt-'));
    tempDirs.push(projectDir);
    const transcript = path.join(projectDir, 'session.jsonl');
    fs.writeFileSync(transcript, '');
    const cursor = snapshotClaudeTranscripts(projectDir);
    fs.appendFileSync(transcript, `${JSON.stringify({
      type: 'attachment',
      attachment: {
        type: 'queued_command',
        prompt: '[Answer Context] Prior mail quoted:\n[Event Inbox] New buzz event.\nid: 1784\n',
      },
    })}\n`);

    await expect(waitForClaudeEventReceipt(cursor, '1784', { timeoutMs: 5, pollMs: 1 }))
      .rejects.toThrow('did not consume event-inbox 1784');
  });

  it('does not accept event text embedded in a tool result', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-receipt-'));
    tempDirs.push(projectDir);
    const transcript = path.join(projectDir, 'session.jsonl');
    fs.writeFileSync(transcript, '');
    const cursor = snapshotClaudeTranscripts(projectDir);
    fs.appendFileSync(transcript, `${JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', content: '[Event Inbox] New buzz event.\nid: 1784\n' }],
      },
    })}\n`);

    await expect(waitForClaudeEventReceipt(cursor, '1784', { timeoutMs: 5, pollMs: 1 }))
      .rejects.toThrow('did not consume event-inbox 1784');
  });

  it('leaves the event un-ACKed when the transcript receipt times out', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-receipt-'));
    tempDirs.push(projectDir);
    fs.writeFileSync(path.join(projectDir, 'session.jsonl'), '');
    const ackEvent = vi.fn();

    await expect(deliverRuntimeEventInbox({
      agentKey: 'zara',
      event: event(),
      eventInbox: { ackEvent },
      events: createRuntimeEventEmitter({ agent: 'zara', runtime: 'claude', sinks: [] }),
      runtimeLogPath: path.join(projectDir, 'runtime.log'),
      submitPrompt: async (_prompt, inboxEvent) => {
        const cursor = snapshotClaudeTranscripts(projectDir);
        await waitForClaudeEventReceipt(cursor, String(inboxEvent.id), { timeoutMs: 5, pollMs: 1 });
      },
    })).rejects.toThrow('did not consume event-inbox 1784');

    expect(ackEvent).not.toHaveBeenCalled();
  });
});
