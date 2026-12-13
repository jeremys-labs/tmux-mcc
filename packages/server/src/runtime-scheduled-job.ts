import fs from 'fs';
import { spawn } from 'child_process';
import { withoutOpenAiApiKey } from './services/runtime-codex-secret.js';
import { pathToFileURL } from 'url';
import {
  buildScheduledRuntimeJobPlan,
  runtimeFromExecutor,
} from './services/scheduled-runtime-job.js';
import { parseSupportedRuntime } from './services/runtime-launch-plan.js';
import { assertActiveRosterAgent } from './services/runtime-launch-admission.js';

type ParsedArgs = {
  agent: string;
  agentDir: string;
  executor?: string;
  runtime?: string;
  model?: string;
  effort?: string;
  promptFile: string;
  appendSystemPromptFile?: string;
  discordStateDir?: string;
  scheduledJobId?: string;
  scheduledJobLabel?: string;
  awaitingReply: boolean;
  bypassSandbox: boolean;
  ignoreUserConfig: boolean;
  dryRun: boolean;
};

export function parseArgs(argv: string[]): ParsedArgs {
  const parsed: ParsedArgs = {
    agent: '',
    agentDir: process.cwd(),
    promptFile: '',
    awaitingReply: process.env.SCHEDULED_AWAITING_REPLY === '1',
    bypassSandbox: false,
    ignoreUserConfig: false,
    dryRun: false,
  };
  const args = [...argv];
  while (args.length > 0) {
    const current = args.shift()!;
    if (current === '--agent') parsed.agent = args.shift() ?? '';
    else if (current === '--cd') parsed.agentDir = args.shift() ?? parsed.agentDir;
    else if (current === '--executor') parsed.executor = args.shift() ?? '';
    else if (current === '--runtime') parsed.runtime = args.shift() ?? '';
    else if (current === '--model') parsed.model = args.shift() ?? '';
    else if (current === '--effort') {
      const effort = args.shift();
      if (!effort) throw new Error('Missing required value for --effort');
      parsed.effort = effort;
    }
    else if (current === '--prompt-file') parsed.promptFile = args.shift() ?? '';
    else if (current === '--append-system-prompt-file') parsed.appendSystemPromptFile = args.shift() ?? '';
    else if (current === '--discord-state-dir') parsed.discordStateDir = args.shift() ?? '';
    else if (current === '--scheduled-job-id') parsed.scheduledJobId = args.shift() ?? '';
    else if (current === '--scheduled-job-label') parsed.scheduledJobLabel = args.shift() ?? '';
    else if (current === '--awaiting-reply') parsed.awaitingReply = true;
    else if (current === '--bypass-sandbox') parsed.bypassSandbox = true;
    else if (current === '--ignore-user-config') parsed.ignoreUserConfig = true;
    else if (current === '--dry-run') parsed.dryRun = true;
    else throw new Error(`Unknown argument: ${current}`);
  }
  if (!parsed.agent) throw new Error('Missing required --agent <agent>');
  if (!parsed.promptFile) throw new Error('Missing required --prompt-file <path>');
  return parsed;
}

type ScheduledLaunchDependencies = {
  admit: typeof assertActiveRosterAgent;
  buildPlan: typeof buildScheduledRuntimeJobPlan;
  parseRuntime: typeof parseSupportedRuntime;
  runtimeFromExecutor: typeof runtimeFromExecutor;
  readFile: typeof fs.readFileSync;
  spawnRuntime: typeof spawn;
  write: (value: string) => void;
};

const defaultDependencies: ScheduledLaunchDependencies = {
  admit: assertActiveRosterAgent,
  buildPlan: buildScheduledRuntimeJobPlan,
  parseRuntime: parseSupportedRuntime,
  runtimeFromExecutor,
  readFile: fs.readFileSync,
  spawnRuntime: spawn,
  write: (value) => process.stdout.write(value),
};

export function runScheduledRuntimeJob(
  argv: string[],
  dependencies: ScheduledLaunchDependencies = defaultDependencies,
) {
  const parsed = parseArgs(argv);

  // The scheduler is an independent exec path, so it must enforce the same canonical
  // roster admission before reading prompts, building a plan, or spawning either runtime.
  dependencies.admit(parsed.agent);

  const runtime = parsed.runtime
    ? dependencies.parseRuntime(parsed.runtime)
    : dependencies.runtimeFromExecutor(parsed.executor, parsed.agentDir);
  const prompt = dependencies.readFile(parsed.promptFile, 'utf8') as string;
  const appendSystemPrompt = parsed.appendSystemPromptFile
    ? dependencies.readFile(parsed.appendSystemPromptFile, 'utf8') as string
    : undefined;

  const plan = dependencies.buildPlan({
    agent: parsed.agent,
    agentDir: parsed.agentDir,
    runtime,
    prompt,
    model: parsed.model,
    effort: parsed.effort,
    appendSystemPrompt,
    discordStateDir: parsed.discordStateDir,
    scheduledJobId: parsed.scheduledJobId ?? process.env.SCHEDULED_JOB_ID,
    scheduledJobLabel: parsed.scheduledJobLabel ?? process.env.SCHEDULED_JOB_LABEL,
    awaitingReply: parsed.awaitingReply,
    bypassSandbox: parsed.bypassSandbox,
    ignoreUserConfig: parsed.ignoreUserConfig,
  });

  if (parsed.dryRun) {
    dependencies.write(`${JSON.stringify(plan, null, 2)}\n`);
    return null;
  }

  const inheritedEnv = runtime === 'codex' ? withoutOpenAiApiKey(process.env) : process.env;
  const child = dependencies.spawnRuntime(plan.command, plan.args, {
    cwd: plan.cwd,
    env: {
      ...inheritedEnv,
      ...plan.env,
    },
    stdio: 'inherit',
  });

  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 1);
  });
  return child;
}

if (process.argv[1]
    && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  runScheduledRuntimeJob(process.argv.slice(2));
}
