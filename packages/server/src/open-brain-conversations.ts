// The Buzz conversation job.
//   (nothing)        judges the conversations that are over; runs every hour
//   report           mails Isla the daily count; with --dry-run it only shows it
//   off | on         stops the job, or lets it go on. Messages are collected either way.
//   list [day]       everything it saved since that day (YYYY-MM-DD), next to the messages
//   remove all | ID  takes what it saved out of the agents' search. Switch it off first.
import path from 'path';
import { isOff, runConversationJob, switchJob } from './services/conversation-job.js';
import { dailyReport, listSaved, readLogs, removeSaved } from './services/conversation-report.js';
import { MAX_ANSWER_TOKENS } from './services/conversation-review.js';
import { mailGroomingAlert, openRouterKey, readOpenRouterBudget } from './services/open-brain-grooming-budget.js';
import { callOpenBrainTool, resolveOpenBrainRuntimeConfig } from './services/open-brain-runtime.js';

const LOGS = process.env.BUZZ_LOG_DIR ?? '/Volumes/Repo-Drive/agent_docs/ops/buzz-relay';
const FOLDER = process.env.BUZZ_CONVERSATION_DIR ?? path.join(LOGS, 'conversations');
const AGENT_NAMES = ['Isla', 'Marcus', 'Eli', 'Nova', 'Remy', 'Hank', 'Zara', 'Theo', 'Lena'];

async function ask(model: string, messages: { role: string; content: string }[]) {
  const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${openRouterKey()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, max_tokens: MAX_ANSWER_TOKENS, response_format: { type: 'json_object' }, messages }),
    signal: AbortSignal.timeout(180_000),
  });
  if (!response.ok) throw new Error(`OpenRouter: ${response.status}`);
  const answer = await response.json() as { usage?: { cost?: number } };
  return { response: answer, cost: answer.usage?.cost ?? null };
}

function memoryOf(owner: string) {
  const config = resolveOpenBrainRuntimeConfig(owner);
  if (!config) throw new Error(`no memory access for ${owner}`);
  return config;
}

async function save(owner: string, fact: { content: string; sourceRef: string; channel: string }): Promise<string> {
  const config = memoryOf(owner);
  const { text } = await callOpenBrainTool(config, 'capture_agent_memory', {
    agent_id: config.agentId,
    scope: 'private_agent',
    project: `agent:${owner}`,
    authority: 'context',
    confidence: 0.7,
    source_type: 'session_summary',
    source_ref: fact.sourceRef,
    source_channel_id: fact.channel,
    content: fact.content,
  });
  const id = text.match(/\| id=([0-9a-f-]{36})/)?.[1];
  if (!id) throw new Error('the memory was saved without giving back its id');
  return id;
}

async function reject(owner: string, id: string): Promise<void> {
  const config = memoryOf(owner);
  await callOpenBrainTool(config, 'update_agent_memory', {
    agent_id: config.agentId, memory_id: id, lifecycle_status: 'rejected', relation_reason: 'taken back from the Buzz conversation job',
  });
}

const [command, argument] = process.argv.slice(2);
if (command === 'off' || command === 'on') {
  switchJob(FOLDER, command === 'on');
  process.stdout.write(`The job is ${isOff(FOLDER) ? 'off' : 'on'}.\n`);
} else if (command === 'list') {
  process.stdout.write(`${listSaved(FOLDER, argument)}\n`);
} else if (command === 'remove' && argument) {
  if (argument === 'all' && !isOff(FOLDER)) throw new Error('Switch the job off first, or it goes on saving.');
  process.stdout.write(`${await removeSaved(FOLDER, argument, reject)} removed.\n`);
} else if (command === 'report') {
  const report = dailyReport(FOLDER, readLogs(LOGS), new Date());
  if (process.argv.includes('--dry-run')) {
    process.stdout.write(`${report.subject}\n\n${report.body}\n`);
  } else {
    await mailGroomingAlert(report);
    report.done();
  }
} else if (command) {
  throw new Error(`Unknown command: ${process.argv.slice(2).join(' ')}`);
} else {
  const outcome = await runConversationJob({
    folder: FOLDER,
    now: () => new Date(),
    agentNames: AGENT_NAMES,
    keyLeft: async () => (await readOpenRouterBudget()).remaining,
    ask,
    save,
  });
  process.stdout.write(`${JSON.stringify(outcome)}\n`);
  if (outcome.errors.length) process.exitCode = 1;
}
