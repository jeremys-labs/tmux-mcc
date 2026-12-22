import { execFileSync } from 'node:child_process';
import process from 'process';
import fs from 'fs';
import { appendRuntimeLogLine, formatInjectionLog } from './services/runtime-log.js';
import path from 'path';
import * as pty from 'node-pty';
import { createAgentMailStore } from '@agent-comms/mailbox';
import { createEventInboxStore } from '@agent-comms/event-inbox';
import { resolveContentRoot } from './config.js';
import { ensureContentDirs } from './content.js';
import {
  ensureRuntimeStateDir,
} from './services/codex-inbox.js';
import { resolveOpenBrainRuntimeConfig } from './services/open-brain-runtime.js';
import { writePreSessionContextSidecar } from './services/runtime-pre-session.js';
import { createRuntimeEventEmitter } from './services/runtime-events.js';
import { startRuntimeInboxPollers } from './services/runtime-inbox-pollers.js';
import { createCodexReadinessGate } from './services/runtime-codex-readiness.js';
import { createCodexInjectionGate, CodexInjectionDeferredError, CodexUsageLimitedError } from './services/runtime-codex-injection.js';
import { createStdinGate } from './services/runtime-stdin-gate.js';
import { submitRuntimePrompt, type SubmitOutcome } from './services/runtime-pty.js';
import { codexPromptLeftComposer, codexSubmissionState } from './services/codex-composer.js';
import { createCodexRolloutLocator, inspectRolloutSubmission, rolloutSize, watchRolloutSubmission } from './services/codex-rollout.js';
import { createCodexUsageLimitHold } from './services/codex-usage-limit.js';
import { createCodexDeliveryAudit } from './services/codex-delivery-audit.js';
import { createCodexRedelivery, refusedHandBack } from './services/codex-redelivery.js';
import { createCodexMaintenance } from './services/codex-maintenance.js';
import { createRuntimeTaskQueue } from './services/runtime-task-queue.js';
import { parseRuntimeWrapperArgs } from './services/runtime-wrapper-args.js';
import { appendInjectionJournalEntry, type InjectionSource } from './services/runtime-injection-journal.js';
import { ensureCodexUpdateGuard } from './services/codex-update-guard.js';
import { codexSecretSpawn, withoutOpenAiApiKey } from './services/runtime-codex-secret.js';

process.env.AGENT_MAIL_DIR ??= '/Volumes/Repo-Drive/agents/SHARED/agent-mail';

const { agentKey, cwd, runtimeArgs: codexArgs } = parseRuntimeWrapperArgs(process.argv.slice(2), {
  forwardAfterDoubleDash: true,
});
const contentRoot = resolveContentRoot();
ensureContentDirs(contentRoot);
ensureRuntimeStateDir(contentRoot);
const runtimeLogPath = path.join(contentRoot, 'bridge', 'runtime-state', `${agentKey}.log`);
const taskQueue = createRuntimeTaskQueue({
  defaultTimeoutMs: Number(process.env.RUNTIME_INJECTION_TASK_TIMEOUT_MS ?? '120000'),
});
const mailStore = createAgentMailStore();
const eventInbox = createEventInboxStore(path.join(contentRoot, 'databases', 'event-inbox.db'));
const openBrainConfig = resolveOpenBrainRuntimeConfig(agentKey);
const runtimeEvents = createRuntimeEventEmitter({
  agent: agentKey,
  runtime: 'codex',
  logPath: runtimeLogPath,
});
const operatorAgent = process.env.RUNTIME_OPERATOR_AGENT ?? 'isla';

/**
 * tmux has already parsed codex's cursor positioning into a screen. Reading that is strictly
 * better than re-deriving it from the byte stream, and it needs no new dependency —
 * `runtime-terminal-screen.ts` would, and `@xterm/headless` is not installed.
 *
 * Absent TMUX_PANE this is undefined and the gate keeps its stream-only behaviour.
 */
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

const readiness = createCodexReadinessGate({
  onTransition: (state, marker) => appendRuntimeLog(`codex readiness gate -> ${state} (${marker})`),
  // Previously unwired, so `oversized-fragment-dropped` had no consumer either.
  onNotice: (message) => appendRuntimeLog(`codex readiness notice: ${message}`),
  readScreen: readRenderedScreen,
});
if (!tmuxPane) {
  appendRuntimeLog('codex readiness WARNING: TMUX_PANE unset — screen fallback unavailable, stream-only readiness');
}
const codexSubmitOptions = {
  chunkSize: Number(process.env.CODEX_WRAPPER_PROMPT_CHUNK_SIZE ?? '160'),
  chunkDelayMs: Number(process.env.CODEX_WRAPPER_PROMPT_CHUNK_DELAY_MS ?? '8'),
  // No hardcoded value here: an explicit 120 overrode runtime-pty's length-scaled delay
  // (the 2026-09-13 truncation fix), so codex was the one runtime that never got it.
  submitDelayMs: process.env.CODEX_WRAPPER_PROMPT_SUBMIT_DELAY_MS
    ? Number(process.env.CODEX_WRAPPER_PROMPT_SUBMIT_DELAY_MS)
    : undefined,
  submitConfirmAttempts: Number(process.env.CODEX_WRAPPER_SUBMIT_CONFIRM_ATTEMPTS ?? '3'),
  submitConfirmDelayMs: Number(process.env.CODEX_WRAPPER_SUBMIT_CONFIRM_DELAY_MS ?? '1500'),
  onSubmitRetry: (attempt: number) => appendRuntimeLog(`codex submit not confirmed; re-sending Enter (retry ${attempt})`),
};

interface CodexSubmission {
  outcome: SubmitOutcome;
  sinceMs: number;
  /** The interactive session's rollout, located before the submit; null = screen-only. */
  rollout: string | null;
  /** Its size before the submit: reads start here instead of re-reading the tail. */
  offset: number | undefined;
}

function locateRollout(): string | null {
  try {
    return rolloutLocator.locate();
  } catch (error) {
    appendRuntimeLog(`codex rollout locate failed: ${String(error)}`);
    return null;
  }
}

function rolloutRecorded(rollout: string | null, prompt: string, sinceMs: number, offset?: number): boolean | null {
  if (!rollout) return null;
  try {
    return inspectRolloutSubmission(rollout, prompt, sinceMs, offset).recorded;
  } catch (error) {
    appendRuntimeLog(`codex rollout read failed: ${String(error)}`);
    return null;
  }
}

async function submitCodexPrompt(prompt: string): Promise<CodexSubmission> {
  const sinceMs = Date.now();
  const rollout = locateRollout();
  let offset: number | undefined;
  try {
    offset = rollout ? rolloutSize(rollout) : undefined;
  } catch {
    offset = undefined;
  }
  const outcome = await submitRuntimePrompt(term, prompt, {
    ...codexSubmitOptions,
    confirmSubmitted: readRenderedScreen
      ? () => codexSubmissionState(readRenderedScreen(), prompt, rolloutRecorded(rollout, prompt, sinceMs, offset))
      : undefined,
  });
  return { outcome, sinceMs, rollout, offset };
}

const usageWatchMs = Number(process.env.CODEX_WRAPPER_USAGE_LIMIT_WATCH_MS ?? '6000');

/**
 * After a submit: did codex receive it, and did it refuse the turn on the usage limit?
 * Returns codex's usage-limit text, or null. A prompt not yet in the transcript goes to the
 * delivery audit instead of being taken on the screen's word.
 */
async function followCodexSubmission(prompt: string, sub: CodexSubmission, label: string, id: string): Promise<{ usageLimitMessage: string; startedWork: boolean } | null> {
  if (!sub.rollout) return null;
  const deadline = Date.now() + usageWatchMs;
  // One incremental watch from the pre-submit offset, handed on to the audit with what it has
  // seen, so a later flood of transcript cannot erase this submission's receipt or refusal.
  const watch = watchRolloutSubmission(locateRollout, prompt, sub.sinceMs, { file: sub.rollout, offset: sub.offset });
  let relocated = false;
  for (;;) {
    let state;
    try {
      state = watch.poll();
    } catch (error) {
      appendRuntimeLog(`codex rollout read failed: ${String(error)}`);
      return null;
    }
    if (!state) return null;
    if (state.usageLimitMessage) return { usageLimitMessage: state.usageLimitMessage, startedWork: state.startedWork };
    if (state.recorded && state.settled) return null;
    // Working, or outcome unknown at the deadline: the audit follows it to the turn's end
    // (a refusal can still come partway through), without holding the delivery queue.
    if (state.recorded && state.startedWork) {
      deliveryAudit.track(prompt, sub.sinceMs, label, id, watch);
      return null;
    }
    if (Date.now() >= deadline) {
      if (!state.recorded && !relocated) {
        relocated = true;
        watch.relocate(); // the session may have moved to a rollout created at this submit
        continue;
      }
      deliveryAudit.track(prompt, sub.sinceMs, label, id, watch);
      return null;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

function logSubmitOutcome(outcome: SubmitOutcome, label: string): void {
  appendRuntimeLog(`codex submit outcome for ${label}: ${outcome}`);
  if (outcome !== 'unconfirmed' || operatorAgent === agentKey) return;
  try {
    const sent = mailStore.send({
      fromAgent: agentKey,
      toAgent: operatorAgent,
      type: 'alert',
      priority: 'high',
      subject: `Codex prompt stuck unsubmitted: ${agentKey}`,
      bodyMd: [
        `A ${label} prompt was written to ${agentKey}'s composer and Enter did not submit it,`,
        'even after retries. It is still sitting in the composer: press Enter in the pane.',
        'Do NOT replay-inbound; that would paste it a second time.',
        '',
        `Runtime log: ${runtimeLogPath}`,
      ].join('\n'),
      requiresResponse: true,
    });
    appendRuntimeLog(`codex submit UNCONFIRMED routed to ${operatorAgent} as ${sent.id}`);
  } catch (error) {
    appendRuntimeLog(`codex submit UNCONFIRMED route FAILED to ${operatorAgent}: ${String(error)}`);
  }
}
const readinessWaitTimeoutMs = Number(process.env.CODEX_WRAPPER_READINESS_WAIT_TIMEOUT_MS ?? '5000');
const unackedRetryBudget = Number(process.env.CODEX_WRAPPER_UNACKED_RETRY_BUDGET ?? '3');

function appendRuntimeLog(line: string): void {
  appendRuntimeLogLine(runtimeLogPath, line);
}

function createCodexEnv(source: NodeJS.ProcessEnv): Record<string, string> {
  const env = withoutOpenAiApiKey(source);
  for (const key of Object.keys(env)) {
    if (key.startsWith('npm_')) delete env[key];
  }
  return env;
}

async function waitForCodexInjectionWindow(): Promise<'idle' | 'timeout'> {
  let timeout: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      readiness.waitForIdle().then(() => 'idle' as const),
      new Promise<'timeout'>((resolve) => {
        timeout = setTimeout(() => resolve('timeout'), readinessWaitTimeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

// Boot hardening: a headless codex boot wedges on the interactive update
// dialog unless check_for_update_on_startup=false is set at config root.
const codexHome = process.env.CODEX_HOME ?? path.join(process.env.HOME ?? '', '.codex');
const updateGuard = ensureCodexUpdateGuard(codexHome);
const rolloutLocator = createCodexRolloutLocator(path.join(codexHome, 'sessions'), cwd);
appendRuntimeLog(`codex update guard: ${updateGuard.status}${updateGuard.patched ? ' -> injected check_for_update_on_startup=false' : ''} (${codexHome})`);
if (updateGuard.status === 'explicitly-enabled' || updateGuard.status === 'no-config') {
  appendRuntimeLog('codex update guard WARNING: startup update check not disabled — headless boot may wedge on the update dialog');
}

// Keep OPENAI_API_KEY out of the long-lived launcher/npm/wrapper environment. The
// allowlisted 1Password helper resolves it only in the final exec that becomes Codex.
const codexSpawn = codexSecretSpawn(codexArgs);
const term = pty.spawn(codexSpawn.command, codexSpawn.args, {
  name: process.env.TERM || 'xterm-256color',
  cols: process.stdout.columns || 120,
  rows: process.stdout.rows || 40,
  cwd,
  env: createCodexEnv(process.env),
});

const stdinGate = createStdinGate((data) => term.write(data));

function mailOperator(subject: string, bodyMd: string, priority: 'high' | 'normal', requiresResponse: boolean): void {
  if (operatorAgent === agentKey) return;
  try {
    const sent = mailStore.send({ fromAgent: agentKey, toAgent: operatorAgent, type: 'alert', priority, subject, bodyMd, requiresResponse });
    appendRuntimeLog(`codex alert "${subject}" routed to ${operatorAgent} as ${sent.id}`);
  } catch (error) {
    appendRuntimeLog(`codex alert "${subject}" route FAILED to ${operatorAgent}: ${String(error)}`);
  }
}

const usageHold = createCodexUsageLimitHold({
  log: appendRuntimeLog,
  onHoldStart: (untilMs, message, parsed) => mailOperator(
    `Codex usage limit: ${agentKey} paused until ${new Date(untilMs).toLocaleString()}`,
    [
      `Codex refused a turn for ${agentKey} on its usage limit. Inbound delivery is paused, and nothing is lost:`,
      'the refused message was not acked, so it redelivers with everything queued behind it once the reset passes.',
      parsed
        ? `Resumes automatically after ${new Date(untilMs).toLocaleString()}.`
        : 'Codex gave no reset time this wrapper can read, so it re-tries every 15 minutes.',
      '',
      `Codex said: ${message}`,
      `Runtime log: ${runtimeLogPath}`,
    ].join('\n'),
    'normal',
    false,
  ),
});

const deliveryAudit = createCodexDeliveryAudit({
  log: appendRuntimeLog,
  inspect: (_submission, watch) => {
    if (!watch) return null;
    try {
      return watch.poll();
    } catch (error) {
      appendRuntimeLog(`codex rollout read failed: ${String(error)}`);
      return null;
    }
  },
  onRefused: (submission, message, startedWork) => {
    usageHold.hold(message);
    redelivery.add(refusedHandBack(submission, startedWork));
  },
  composerHolds: (prompt) => (readRenderedScreen ? codexPromptLeftComposer(readRenderedScreen(), prompt) === false : false),
  isIdle: async () => {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        readiness.waitForIdle().then(() => true),
        new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), 100); }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  },
  pressEnter: () => stdinGate.run(async () => { term.write('\r'); }),
  onStranded: (label, id, ageMs) => mailOperator(
    `Codex prompt never received: ${agentKey}`,
    [
      `A ${label} prompt (${id}) was typed into ${agentKey}'s composer ${Math.round(ageMs / 60_000)} min ago and codex's own`,
      'transcript has still not recorded it. If the composer showed it, one Enter was already tried.',
      'Look at the pane: if the prompt is sitting there, press Enter. Do NOT replay-inbound; that would paste it a second time.',
      '',
      `Runtime log: ${runtimeLogPath}`,
    ].join('\n'),
    'high',
    true,
  ),
});
const redelivery = createCodexRedelivery({
  isHeld: () => usageHold.isHeld(),
  deliver: (submission) => injectionGate.deliver(submission.prompt, submission.id, submission.label, { windowRequired: true }),
  isDeferral: (error) => error instanceof CodexInjectionDeferredError && !(error instanceof CodexUsageLimitedError),
  log: appendRuntimeLog,
  onGiveUp: (submission, attempts, error) => mailOperator(
    `Codex redelivery failed: ${agentKey}`,
    [
      `A ${submission.label} prompt (${submission.id}) was acked, then refused by codex on its usage limit.`,
      `Redelivering it did not succeed (${attempts} failed attempts; last: ${String(error)}). It is not queued anywhere else:`,
      'its source inbox already counts it as delivered. Re-send it by hand if it still matters.',
      '',
      `Runtime log: ${runtimeLogPath}`,
    ].join('\n'),
    'high',
    true,
  ),
});
const maintenance = createCodexMaintenance({
  enqueue: (task, onTimeout) => taskQueue.enqueue(task, { onTimeout }),
  audit: deliveryAudit,
  redelivery,
  isHeld: () => usageHold.isHeld(),
  log: appendRuntimeLog,
});
const auditTimer = setInterval(() => maintenance.tick(), Number(process.env.CODEX_WRAPPER_DELIVERY_AUDIT_INTERVAL_MS ?? '60000'));

const injectionGate = createCodexInjectionGate({
  waitForWindow: waitForCodexInjectionWindow,
  isHeld: () => usageHold.isHeld(),
  submit: async (prompt, id, label) => {
    const sub = await stdinGate.run(() => submitCodexPrompt(prompt));
    logSubmitOutcome(sub.outcome, 'inbound');
    const refused = await followCodexSubmission(prompt, sub, label, id);
    if (refused) {
      usageHold.hold(refused.usageLimitMessage);
      if (refused.startedWork) {
        // The turn acted before the refusal: ack, and send one resume line after the hold.
        redelivery.add(refusedHandBack({ prompt, sinceMs: sub.sinceMs, label, id }, true));
        return;
      }
      throw new CodexUsageLimitedError(label, id);
    }
  },
  retryBudget: unackedRetryBudget,
  canInjectWithoutConfirmation: () => readiness.hasReachedPrompt(),
  log: appendRuntimeLog,
  onFault: (message) => {
    // Mail SENDING is unaffected by this fault; only injection INTO this runtime is broken.
    if (operatorAgent === agentKey) return;
    try {
      const sent = mailStore.send({
        fromAgent: agentKey,
        toAgent: operatorAgent,
        type: 'alert',
        priority: 'high',
        subject: `Codex runtime undeliverable: ${agentKey}`,
        bodyMd: [
          message,
          '',
          `Agent: ${agentKey}`,
          'Runtime: codex',
          `Runtime log: ${runtimeLogPath}`,
          '',
          'Inbound mail is queued and unacked, so nothing is lost; it delivers once this',
          'runtime reaches a prompt again. This alert is sent once per stuck episode.',
        ].join('\n'),
        requiresResponse: true,
      });
      appendRuntimeLog(`codex FAULT routed to ${operatorAgent} as ${sent.id}`);
    } catch (error) {
      appendRuntimeLog(`codex FAULT route FAILED to ${operatorAgent}: ${String(error)}`);
    }
  },
});

const deliverJournaled = async (prompt: string, id: string, label: string, source: InjectionSource): Promise<void> => {
  await injectionGate.deliver(prompt, id, label);
  appendInjectionJournalEntry(contentRoot, agentKey, {
    ts: new Date().toISOString(),
    source,
    promptLength: prompt.length,
  });
};

term.onData((data) => {
  readiness.onData(data);
  process.stdout.write(data);
});

term.onExit(({ exitCode }) => {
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

const DEFAULT_AGENTS_ROOT = process.env.AGENTS_ROOT ?? '/Volumes/Repo-Drive/agents';
const hasSoul = fs.existsSync(path.join(DEFAULT_AGENTS_ROOT, agentKey, 'SOUL.md'));
writePreSessionContextSidecar({
  agentKey,
  contentRoot,
  hasSoul,
  hasMemory: openBrainConfig !== null,
  runtime: 'codex',
});

if (openBrainConfig) {
  appendRuntimeLog(`open-brain startup recall delegated to Codex SessionStart hook for ${agentKey} (soul=${hasSoul} memory=true)`);
} else {
  appendRuntimeLog(`open-brain runtime disabled or unconfigured for ${agentKey} (soul=${hasSoul} memory=false)`);
}

void runtimeEvents.emit('onRuntimeHealth', {
  source: 'runtime',
  metadata: { status: 'started' },
});

const pollers = startRuntimeInboxPollers({
  agentKey,
  contentRoot,
  events: runtimeEvents,
  openBrainConfig,
  runtimeLogPath,
  enqueue: taskQueue.enqueue,
  isPaused: () => usageHold.isHeld(),
  handoff: {
    workspace: cwd,
    // Route the handoff through the same readiness gate the inbox paths use. If the
    // window never opens the handoff is reported undelivered and left on disk for retry.
    submitHandoff: async (prompt) => {
      if (usageHold.isHeld()) return false;
      const readinessResult = await waitForCodexInjectionWindow();
      if (readinessResult === 'timeout') {
        appendRuntimeLog('codex readiness wait timed out for handoff; leaving handoff pending for retry');
        return false;
      }
      appendRuntimeLog(formatInjectionLog('handoff', undefined, prompt));
      const sub = await stdinGate.run(() => submitCodexPrompt(prompt));
      logSubmitOutcome(sub.outcome, 'handoff');
      const refused = await followCodexSubmission(prompt, sub, 'handoff', 'handoff');
      if (refused) {
        usageHold.hold(refused.usageLimitMessage);
        if (!refused.startedWork) return false;
        // The turn acted: resending the handoff would repeat it. One resume line instead.
        redelivery.add(refusedHandBack({ prompt, sinceMs: sub.sinceMs, label: 'handoff', id: 'handoff' }, true));
      }
      appendInjectionJournalEntry(contentRoot, agentKey, {
        ts: new Date().toISOString(),
        source: 'handoff',
        promptLength: prompt.length,
      });
      return true;
    },
  },
  blueBubbles: {
    submitPrompt: (prompt, entry) => deliverJournaled(prompt, entry.id, 'bluebubbles', 'bluebubbles'),
  },
  discord: {
    submitPrompt: (prompt, entry) => deliverJournaled(prompt, entry.id, 'discord', 'discord'),
  },
  agentMail: {
    mailStore,
    submitPrompt: (prompt, message) => deliverJournaled(prompt, message.id, 'mail', 'agent-mail'),
  },
  eventInbox: {
    eventInbox,
    submitPrompt: (prompt, event) => deliverJournaled(prompt, String(event.id), 'event-inbox', 'event-inbox'),
  },
});

function cleanup(): void {
  pollers.stop();
  clearInterval(auditTimer);
  process.stdout.off('resize', resize);
  mailStore.close();
  eventInbox.close();
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(false);
  }
}

process.on('SIGINT', () => {
  cleanup();
  term.kill();
});

process.on('SIGTERM', () => {
  cleanup();
  term.kill();
});
