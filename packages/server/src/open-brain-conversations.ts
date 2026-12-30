// Hourly: judges the Buzz conversations that are over. With --report: mails Isla the daily count.
import path from 'path';
import { runConversationJob } from './services/conversation-job.js';
import { dailyReport, readLogs } from './services/conversation-report.js';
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

async function save(owner: string, fact: { content: string; sourceRef: string; channel: string }): Promise<void> {
  const config = resolveOpenBrainRuntimeConfig(owner);
  if (!config) throw new Error(`no memory access for ${owner}`);
  await callOpenBrainTool(config, 'capture_agent_memory', {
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
}

if (process.argv.includes('--report')) {
  const report = dailyReport(FOLDER, readLogs(LOGS), new Date());
  if (process.argv.includes('--dry-run')) {
    process.stdout.write(`${report.subject}\n\n${report.body}\n`);
  } else {
    await mailGroomingAlert(report);
    report.done();
  }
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
