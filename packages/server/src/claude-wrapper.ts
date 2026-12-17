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
  claudeScreenIsIdle,
  claudeIdleGatePolicy,
  createHumanEventAttemptGate,
  deliverClaudeEventWithReceipt,
  eventInboxOriginIsHuman,
  resolveClaudeProjectDir,
  snapshotClaudeTranscripts,
  type ClaudeTranscriptCursor,
  waitForClaudeIdle,
} from './services/runtime-claude-delivery.js';

process.env.AGENT_MAIL_DIR ??= '/Volumes/Repo-Drive/agents/SHARED/agent-mail';

const { agentKey, cwd, runtimeArgs: claudeArgs } = parseRuntimeWrapperArgs(process.argv.slice(2));
const contentRoot = resolveContentRoot();
ensureContentDirs(contentRoot);
ensureRuntimeStateDir(contentRoot);
const runtimeLogPath = path.join(contentRoot, 'bridge', 'runtime-state', `${agentKey}.log`);
const store = createAgentMailStore();
const eventInbox = createEventInboxStore(path.join(contentRoot, 'databases', 'event-inbox.db'));
const taskQueue = createRuntimeTaskQueue({
  defaultTimeoutMs: Number(process.env.RUNTIME_INJECTION_TASK_TIMEOUT_MS ?? '120000'),
});
const openBrainConfig = resolveOpenBrainRuntimeConfig(agentKey);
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
        return execFileSync('tmux', ['capture-pane', '-p', '-t', tmuxPane], {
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
const claudeProjectDir = resolveClaudeProjectDir(cwd);
const claudeIdleTimeoutMs = Number(process.env.CLAUDE_WRAPPER_IDLE_TIMEOUT_MS ?? '90000');
const claudeReceiptTimeoutMs = Number(process.env.CLAUDE_WRAPPER_RECEIPT_TIMEOUT_MS ?? '20000');
const shouldAttemptHumanEventMidTurn = createHumanEventAttemptGate();
const humanEventReceiptCursors = new Map<string, ClaudeTranscriptCursor>();

logRuntime(
  `idle gate: ${readRenderedScreen ? 'on' : 'off, no TMUX_PANE'}; human mid-turn exemption: on, one attempt then idle-gated retry`,
);

async function waitForIdlePrompt(): Promise<void> {
  if (!readRenderedScreen) return;
  await waitForClaudeIdle({ readScreen: readRenderedScreen, timeoutMs: claudeIdleTimeoutMs });
}

function assertStillIdle(): void {
  if (readRenderedScreen && !claudeScreenIsIdle(readRenderedScreen())) {
    throw new Error('Claude left the idle prompt before injection');
  }
}

async function submitClaudePromptAtIdle(prompt: string): Promise<void> {
  await submitRuntimePrompt(term, prompt, {
    ...claudeSubmitOptions,
  });
}

async function deliverClaudePrompt(
  prompt: string,
  onBeforeSubmit: () => void | Promise<void>,
  options: { bypassIdleGate?: boolean } = {},
): Promise<void> {
  if (!options.bypassIdleGate) await waitForIdlePrompt();
  await stdinGate.run(async () => {
    if (!options.bypassIdleGate) assertStillIdle();
    await onBeforeSubmit();
    await submitClaudePromptAtIdle(prompt);
  });
}

async function submitClaudeEventPrompt(
  prompt: string,
  eventId: string,
  onBeforeSubmit: () => void,
  bypassIdleGate = false,
  receiptCursor?: ClaudeTranscriptCursor,
): Promise<void> {
  await deliverClaudeEventWithReceipt({
    ...(readRenderedScreen ? { readScreen: readRenderedScreen } : {}),
    projectDir: claudeProjectDir,
    eventId,
    idleTimeoutMs: claudeIdleTimeoutMs,
    receiptTimeoutMs: claudeReceiptTimeoutMs,
    bypassIdleGate,
    ...(receiptCursor ? { receiptCursor } : {}),
    submit: () => stdinGate.run(async () => {
      if (!bypassIdleGate) assertStillIdle();
      onBeforeSubmit();
      await submitClaudePromptAtIdle(prompt);
    }),
  });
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
      await deliverClaudePrompt(
        prompt,
        () => logRuntime(formatInjectionLog('handoff', undefined, prompt)),
        { bypassIdleGate: claudeIdleGatePolicy({ source: 'handoff' }) },
      );
      appendInjectionJournalEntry(contentRoot, agentKey, {
        ts: new Date().toISOString(),
        source: 'handoff',
        promptLength: prompt.length,
      });
    },
  },
  blueBubbles: {
    submitPrompt: async (prompt, entry) => {
      await deliverClaudePrompt(
        prompt,
        () => logRuntime(formatInjectionLog('bluebubbles', entry.id, prompt)),
        { bypassIdleGate: claudeIdleGatePolicy({ source: 'bluebubbles' }) },
      );
      appendInjectionJournalEntry(contentRoot, agentKey, {
        ts: new Date().toISOString(),
        source: 'bluebubbles',
        promptLength: prompt.length,
      });
    },
  },
  discord: {
    submitPrompt: async (prompt, entry) => {
      await deliverClaudePrompt(prompt, async () => {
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
        appendInjectionJournalEntry(contentRoot, agentKey, {
          ts: new Date().toISOString(),
          source: 'discord',
          promptLength: prompt.length,
        });
      }, { bypassIdleGate: claudeIdleGatePolicy({ source: 'discord' }) });
    },
  },
  agentMail: {
    mailStore: store,
    submitPrompt: async (prompt, message) => {
      await deliverClaudePrompt(
        prompt,
        () => logRuntime(formatInjectionLog('mail', message.id, prompt)),
        { bypassIdleGate: claudeIdleGatePolicy({ source: 'agent-mail' }) },
      );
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
      const receiptCursor = humanOrigin
        ? humanEventReceiptCursors.get(eventId) ?? snapshotClaudeTranscripts(claudeProjectDir)
        : undefined;
      if (receiptCursor) humanEventReceiptCursors.set(eventId, receiptCursor);
      logRuntime(
        `event-inbox ${event.id} delivery attempt=${bypassIdleGate ? 'mid-turn' : 'idle-gated'} origin=${humanOrigin ? 'human-or-unknown' : 'fleet-agent'}`,
      );
      await submitClaudeEventPrompt(
        prompt,
        eventId,
        () => logRuntime(formatInjectionLog('event-inbox', event.id, prompt)),
        bypassIdleGate,
        receiptCursor,
      );
      humanEventReceiptCursors.delete(eventId);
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
