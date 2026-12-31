import process from 'process';
import { execFileSync } from 'child_process';
import fs from 'fs';
import { appendRuntimeLogLine, formatInjectionLog } from './services/runtime-log.js';
import path from 'path';
import * as pty from 'node-pty';
import { createAgentMailStore } from '@agent-comms/mailbox';
import { createEventInboxStore } from '@agent-comms/event-inbox';
import { resolveContentRoot } from './config.js';
import { ensureContentDirs } from './content.js';
import { ensureRuntimeStateDir } from './services/codex-inbox.js';
import { resolveOpenBrainRuntimeConfig } from './services/open-brain-runtime.js';
import { appendRuntimeEventToLog, createRuntimeEventEmitter } from './services/runtime-events.js';
import { createSharedActivitySink } from './services/runtime-shared-activity.js';
import { startRuntimeInboxPollers } from './services/runtime-inbox-pollers.js';
import { detectModelSwitch, injectModelSwitch } from './services/runtime-model-switch.js';
import {
  buildPreSessionPrompt,
  writePreSessionPromptFile,
} from './services/runtime-pre-session.js';
import { submitRuntimePrompt } from './services/runtime-pty.js';
import { appendInjectionJournalEntry } from './services/runtime-injection-journal.js';
import { createStdinGate } from './services/runtime-stdin-gate.js';
import { createRuntimeTaskQueue } from './services/runtime-task-queue.js';
import { parseRuntimeWrapperArgs } from './services/runtime-wrapper-args.js';
import {
  claudeIdleGatePolicy,
  ClaudeSteppedAsideError,
  createClaudeDelivery,
  createHumanEventAttemptGate,
  eventInboxOriginIsHuman,
  matchesEnding,
  matchesEvent,
  matchesMarker,
  resolveClaudeProjectDir,
  type ClaudeDeliveryRequest,
} from './services/runtime-claude-delivery.js';
import { createDeliveryIncident } from './services/runtime-delivery-incident.js';

process.env.AGENT_MAIL_DIR ??= '/Volumes/Repo-Drive/agents/SHARED/agent-mail';

const { agentKey, cwd, runtimeArgs: claudeArgs } = parseRuntimeWrapperArgs(process.argv.slice(2));
const contentRoot = resolveContentRoot();
ensureContentDirs(contentRoot);
ensureRuntimeStateDir(contentRoot);
const runtimeLogPath = path.join(contentRoot, 'bridge', 'runtime-state', `${agentKey}.log`);
// Node's own messages would be painted over Claude's window and stay there: Claude redraws only
// what it changed. That hid the status line and the input box the delivery below has to read.
process.stderr.write = ((chunk: string | Uint8Array): boolean => {
  const text = (typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')).trimEnd();
  if (text) appendRuntimeLogLine(runtimeLogPath, text);
  return true;
}) as typeof process.stderr.write;
const store = createAgentMailStore();
const eventInbox = createEventInboxStore(path.join(contentRoot, 'databases', 'event-inbox.db'));
const taskQueue = createRuntimeTaskQueue({
  // Longer than one delivery can take (90s for a free moment, 20s for the receipt) plus the
  // context lookup before it: a task cut off here would go on typing next to its own retry.
  defaultTimeoutMs: Number(process.env.RUNTIME_INJECTION_TASK_TIMEOUT_MS ?? '180000'),
});
const openBrainConfig = resolveOpenBrainRuntimeConfig(agentKey);
const operatorAgent = process.env.RUNTIME_OPERATOR_AGENT ?? 'isla';
const operatorBackup = process.env.RUNTIME_OPERATOR_BACKUP ?? 'marcus';
const handoffSubmitDelayMs = Number(process.env.CLAUDE_WRAPPER_HANDOFF_SUBMIT_DELAY_MS ?? '1500');
const runtimeEvents = createRuntimeEventEmitter({
  agent: agentKey,
  runtime: 'claude',
  sinks: [appendRuntimeEventToLog(runtimeLogPath), createSharedActivitySink()],
});

const preSession = await buildPreSessionPrompt({
  agentKey,
  runtime: 'claude',
  openBrainConfig,
});
if (preSession.text) {
  const file = writePreSessionPromptFile({
    agentKey,
    contentRoot,
    text: preSession.text,
    hasSoul: preSession.hasSoul,
    hasMemory: preSession.hasMemory,
    runtime: 'claude',
  });
  claudeArgs.push('--append-system-prompt-file', file);
  appendRuntimeLogLine(
    runtimeLogPath,
    `pre-session prompt assembled (soul=${preSession.hasSoul} memory=${preSession.hasMemory}) -> ${file}`,
  );
} else {
  appendRuntimeLogLine(
    runtimeLogPath,
    'pre-session prompt skipped (no SOUL.md, no OB1 config)',
  );
}

const term = pty.spawn('claude', claudeArgs, {
  name: process.env.TERM || 'xterm-256color',
  cols: process.stdout.columns || 120,
  rows: process.stdout.rows || 40,
  cwd,
  env: process.env as Record<string, string>,
});

const stdinGate = createStdinGate((data) => term.write(data));

term.onData((data) => {
  process.stdout.write(data);
});

term.onExit(async ({ exitCode, signal }) => {
  await runtimeEvents.emit('onRuntimeHealth', {
    source: 'runtime',
    metadata: {
      status: 'stopped',
      reason: signal ? `signal:${signal}` : `exit:${exitCode}`,
    },
  });
  cleanup();
  process.exit(exitCode);
});

if (process.stdin.isTTY) {
  process.stdin.setRawMode(true);
}
process.stdin.resume();
process.stdin.on('data', (data) => {
  stdinGate.passthrough(data.toString());
});

const resize = () => {
  term.resize(process.stdout.columns || 120, process.stdout.rows || 40);
};
process.stdout.on('resize', resize);

void runtimeEvents.emit('onRuntimeHealth', {
  source: 'runtime',
  metadata: { status: 'started' },
});

const tmuxPane = process.env.TMUX_PANE;
const readRenderedScreen = tmuxPane
  ? (): string | null => {
      try {
        return execFileSync('tmux', ['capture-pane', '-p', '-e', '-t', tmuxPane], {
          encoding: 'utf8',
          timeout: 2000,
          stdio: ['ignore', 'pipe', 'ignore'],
        });
      } catch {
        return null;
      }
    }
  : undefined;

function logRuntime(message: string): void {
  appendRuntimeLogLine(runtimeLogPath, message);
}

// 2026-10-04: the injector's default 512-char chunks at 10ms arrive as a paste burst, and
// Claude Code damages everything after the first chunk. Measured across nine claude agents'
// transcripts: the first tag lands at offset 514 (the 512 boundary) with ~1050-char seams
// (1024 chars of content plus the length of the inserted tag itself). Two shapes, one
// boundary -- the middle is sometimes wrapped as a paste and sometimes dropped outright.
// Codex is unaffected because it passes chunkSize 160 explicitly.
//
// Only the chunk DELAY moves here. chunkSize stays at the default so the result is
// attributable to one variable, and chunkSize 0 is deliberately not an option: a single
// large write is the maximum-overflow case on a PTY whose write() has no backpressure
// signal at all.
const claudeSubmitOptions = {
  chunkDelayMs: Number(process.env.CLAUDE_WRAPPER_PROMPT_CHUNK_DELAY_MS ?? '60'),
};
const shouldAttemptHumanEventMidTurn = createHumanEventAttemptGate();

logRuntime(
  `idle gate: ${readRenderedScreen ? 'on' : 'off, no TMUX_PANE'}; human mid-turn exemption: on, one attempt then idle-gated retry`,
);

const delivery = createClaudeDelivery({
  projectDir: resolveClaudeProjectDir(cwd),
  ...(readRenderedScreen ? { readScreen: readRenderedScreen } : {}),
  typePrompt: async (prompt) => { await submitRuntimePrompt(term, prompt, claudeSubmitOptions); },
  pressEnter: () => term.write('\r'),
  exclusive: (run) => stdinGate.run(run),
  keystrokes: stdinGate.keystrokes,
  msSinceKeystroke: stdinGate.msSinceKeystroke,
  log: logRuntime,
  idleTimeoutMs: Number(process.env.CLAUDE_WRAPPER_IDLE_TIMEOUT_MS ?? '90000'),
  receiptTimeoutMs: Number(process.env.CLAUDE_WRAPPER_RECEIPT_TIMEOUT_MS ?? '20000'),
});

const incident = createDeliveryIncident({
  alertAfterMs: Number(process.env.CLAUDE_WRAPPER_STUCK_ALERT_MS ?? '600000'),
  report: (key, reason, minutes) => {
    // The operator's own window cannot take a report about itself.
    const toAgent = agentKey === operatorAgent ? operatorBackup : operatorAgent;
    logRuntime(`${key} not delivered for ${minutes} min (${reason}); reporting to ${toAgent}`);
    try {
      store.send({
        fromAgent: agentKey,
        toAgent,
        type: 'alert',
        priority: 'high',
        subject: `${agentKey} is not getting messages`,
        bodyMd: [
          `${agentKey} has not taken in "${key}" for ${minutes} minutes: ${reason}.`,
          'It is not marked as delivered, and everything after it is waiting too.',
          '',
          `Please look at the window agents:${agentKey}. If the input box holds a message, press Enter.`,
          'If it holds something a person was typing, ask them first. You get this once; the next',
          'message that gets through ends the incident.',
          '',
          `Log: ${runtimeLogPath}`,
        ].join('\n'),
      });
    } catch (error) {
      logRuntime(`report to ${toAgent} failed: ${String(error)}`);
    }
  },
});

/** Resolves only once the turn is in Claude's session log; the callers ack after this. */
async function deliverClaudePrompt(request: ClaudeDeliveryRequest): Promise<void> {
  try {
    await delivery.deliver(request);
  } catch (error) {
    // Making room for a person is not a fault.
    if (!(error instanceof ClaudeSteppedAsideError)) incident.failed(request.key, error);
    throw error;
  }
  incident.delivered(request.key);
}

const pollers = startRuntimeInboxPollers({
  agentKey,
  contentRoot,
  events: runtimeEvents,
  openBrainConfig,
  runtimeLogPath,
  enqueue: taskQueue.enqueue,
  handoff: {
    workspace: cwd,
    submitHandoff: async (prompt) => {
      await new Promise((resolve) => setTimeout(resolve, handoffSubmitDelayMs));
      await deliverClaudePrompt({
        key: 'handoff',
        prompt,
        matches: matchesEnding(prompt),
        bypassIdleGate: claudeIdleGatePolicy({ source: 'handoff' }),
        onBeforeType: () => logRuntime(formatInjectionLog('handoff', undefined, prompt)),
      });
      appendInjectionJournalEntry(contentRoot, agentKey, {
        ts: new Date().toISOString(),
        source: 'handoff',
        promptLength: prompt.length,
      });
    },
  },
  blueBubbles: {
    submitPrompt: async (prompt, entry) => {
      await deliverClaudePrompt({
        key: `bluebubbles ${entry.id}`,
        prompt,
        matches: matchesMarker(`message_id="${entry.id}"`),
        sentAt: entry.ts,
        bypassIdleGate: claudeIdleGatePolicy({ source: 'bluebubbles' }),
        onBeforeType: () => logRuntime(formatInjectionLog('bluebubbles', entry.id, prompt)),
      });
      appendInjectionJournalEntry(contentRoot, agentKey, {
        ts: new Date().toISOString(),
        source: 'bluebubbles',
        promptLength: prompt.length,
      });
    },
  },
  discord: {
    submitPrompt: async (prompt, entry) => {
      await deliverClaudePrompt({
        key: `discord ${entry.id}`,
        prompt,
        matches: matchesMarker(`message_id="${entry.id}" user=`),
        ...(entry.replayed_from ? {} : { sentAt: entry.timestamp }),
        bypassIdleGate: claudeIdleGatePolicy({ source: 'discord' }),
        onBeforeType: async () => {
          const switchResult = detectModelSwitch(entry.content);
          if (switchResult.matched && switchResult.model) {
            logRuntime(`model switch requested via discord ${entry.id}: /model ${switchResult.model}`);
            await runtimeEvents.emit('onModelSwitch', {
              source: 'discord',
              messageId: entry.id,
              metadata: { model: switchResult.model },
            });
            await injectModelSwitch(term, switchResult.model);
          }
          logRuntime(formatInjectionLog('discord', entry.id, prompt));
        },
      });
      appendInjectionJournalEntry(contentRoot, agentKey, {
        ts: new Date().toISOString(),
        source: 'discord',
        promptLength: prompt.length,
      });
    },
  },
  agentMail: {
    mailStore: store,
    submitPrompt: async (prompt, message) => {
      await deliverClaudePrompt({
        key: `mail ${message.id}`,
        prompt,
        matches: matchesMarker(`| id=${message.id} |`),
        // Mail recovered after a restart had its turn already; it is brought back on purpose.
        ...(message.status === 'new' ? { sentAt: message.createdAt } : {}),
        bypassIdleGate: claudeIdleGatePolicy({ source: 'agent-mail' }),
        shouldStepAside: taskQueue.personWaiting,
        onBeforeType: () => logRuntime(formatInjectionLog('mail', message.id, prompt)),
      });
      appendInjectionJournalEntry(contentRoot, agentKey, {
        ts: new Date().toISOString(),
        source: 'agent-mail',
        promptLength: prompt.length,
      });
    },
  },
  eventInbox: {
    eventInbox,
    submitPrompt: async (prompt, event) => {
      const eventId = String(event.id);
      const humanOrigin = eventInboxOriginIsHuman(event);
      const bypassIdleGate = claudeIdleGatePolicy({
        source: 'event-inbox',
        eventId,
        event,
        attemptHumanEventMidTurn: shouldAttemptHumanEventMidTurn,
      });
      logRuntime(
        `event-inbox ${event.id} delivery attempt=${bypassIdleGate ? 'mid-turn' : 'idle-gated'} origin=${humanOrigin ? 'human-or-unknown' : 'fleet-agent'}`,
      );
      await deliverClaudePrompt({
        key: `event-inbox ${eventId}`,
        prompt,
        matches: matchesEvent(eventId),
        sentAt: event.receivedAt,
        bypassIdleGate,
        ...(humanOrigin ? {} : { shouldStepAside: taskQueue.personWaiting }),
        onBeforeType: () => logRuntime(formatInjectionLog('event-inbox', event.id, prompt)),
      });
      appendInjectionJournalEntry(contentRoot, agentKey, {
        ts: new Date().toISOString(),
        source: 'event-inbox',
        promptLength: prompt.length,
      });
    },
  },
});

function cleanup(): void {
  pollers.stop();
  process.stdout.off('resize', resize);
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(false);
  }
  store.close();
  eventInbox.close();
}

process.on('SIGINT', () => {
  cleanup();
  term.kill();
});

process.on('SIGTERM', () => {
  cleanup();
  term.kill();
});
