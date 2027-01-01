// The Buzz conversation job.
//   (nothing)        judges the conversations that are over; runs every hour
//   report           mails Isla the daily count; with --dry-run it only shows it
//   off | on         stops the job, or lets it go on. Messages are collected either way.
//   list [day]       everything it saved since that day (YYYY-MM-DD), next to the messages
//   keep ID ["better words"]
//                    saves a fact that waits for a decision; the daily mail and list show its ID
//   remove all | ID  takes what it saved out of the agents' search, and brings the messages
//                    themselves back. Switch the job off before removing everything.
import { conversationFolder } from './services/conversation-folder.js';
import { alone, isOff, runConversationJob, switchJob } from './services/conversation-job.js';
import { askModel } from './services/conversation-model.js';
import { dailyReport, keepFact, listSaved, readLogs, removeSaved } from './services/conversation-report.js';
import { mailGroomingAlert, openRouterKey, readOpenRouterBudget } from './services/open-brain-grooming-budget.js';
import { callOpenBrainTool, memoryIdOf, resolveOpenBrainRuntimeConfig } from './services/open-brain-runtime.js';

const LOGS = process.env.BUZZ_LOG_DIR ?? '/Volumes/Repo-Drive/agent_docs/ops/buzz-relay';
const FOLDER = conversationFolder();
const AGENT_NAMES = ['Isla', 'Marcus', 'Eli', 'Nova', 'Remy', 'Hank', 'Zara', 'Theo', 'Lena'];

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
  const id = memoryIdOf(text);
  if (!id) throw new Error('the memory was saved without giving back its id');
  return id;
}

async function setStatus(owner: string, id: string, status: 'active' | 'superseded' | 'rejected', reason: string): Promise<void> {
  const config = memoryOf(owner);
  await callOpenBrainTool(config, 'update_agent_memory', {
    agent_id: config.agentId, memory_id: id, lifecycle_status: status, relation_reason: reason,
  });
}

const reject = (owner: string, id: string) => setStatus(owner, id, 'rejected', 'taken back from the Buzz conversation job');
const setCopy = (agent: string, id: string, hidden: boolean) => hidden
  ? setStatus(agent, id, 'superseded', 'the Buzz conversation job has read this message')
  : setStatus(agent, id, 'active', 'the Buzz conversation job no longer stands for this message');

const [command, argument, words] = process.argv.slice(2);
if (command === 'off' || command === 'on') {
  switchJob(FOLDER, command === 'on');
  process.stdout.write(`The job is ${isOff(FOLDER) ? 'off' : 'on'}.\n`);
} else if (command === 'list') {
  process.stdout.write(`${listSaved(FOLDER, argument)}\n`);
} else if (command === 'keep' && argument) {
  if (process.argv.length > 5) throw new Error('Put the better words in quotes, as one argument.');
  const kept = await alone(FOLDER, () => keepFact(FOLDER, argument, words, save));
  if (kept === null) throw new Error('A run is still going. Try again in a few minutes.');
  process.stdout.write(`Saved for ${kept.owner} as ${kept.id}: ${kept.text}\n`);
} else if (command === 'remove' && argument) {
  if (argument === 'all' && !isOff(FOLDER)) throw new Error('Switch the job off first, or it goes on saving.');
  const outcome = await alone(FOLDER, () => removeSaved(FOLDER, argument, reject, setCopy));
  if (outcome === null) throw new Error('A run is still going. Try again in a few minutes.');
  process.stdout.write(`${outcome.removed} removed, ${outcome.broughtBack} messages brought back.\n`);
  if (outcome.errors.length) {
    process.stderr.write(`${outcome.errors.length} failed; run it again:\n${outcome.errors.join('\n')}\n`);
    process.exitCode = 1;
  }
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
    ask: (model, messages) => askModel(openRouterKey(), model, messages),
    save,
    setCopy,
  });
  process.stdout.write(`${JSON.stringify(outcome)}\n`);
  if (outcome.errors.length) process.exitCode = 1;
}
