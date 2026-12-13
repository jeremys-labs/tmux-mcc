import { spawn } from 'child_process';
import fs from 'fs';
import { pathToFileURL } from 'url';
import { buildRuntimeLaunchPlan, parseSupportedRuntime } from './services/runtime-launch-plan.js';
import { assertActiveRosterAgent } from './services/runtime-launch-admission.js';
import { projectRuntimeMcpServers } from './services/runtime-mcp-projection.js';
import { withoutOpenAiApiKey } from './services/runtime-codex-secret.js';

type ParsedArgs = {
  agent: string;
  runtime: string;
  agentDir: string;
  model: string;
  effort: string;
  dryRun: boolean;
};

export function parseArgs(argv: string[]): ParsedArgs {
  const parsed: ParsedArgs = {
    agent: '',
    runtime: process.env.LAUNCH_RUNTIME ?? 'claude',
    agentDir: process.cwd(),
    model: '',
    effort: '',
    dryRun: false,
  };
  const args = [...argv];
  while (args.length > 0) {
    const current = args.shift()!;
    if (current === '--agent') {
      parsed.agent = args.shift() ?? '';
      continue;
    }
    if (current === '--runtime') {
      parsed.runtime = args.shift() ?? '';
      continue;
    }
    if (current.startsWith('--runtime=')) {
      parsed.runtime = current.slice('--runtime='.length);
      continue;
    }
    if (current === '--cd') {
      parsed.agentDir = args.shift() ?? parsed.agentDir;
      continue;
    }
    if (current === '--model') {
      parsed.model = args.shift() ?? '';
      continue;
    }
    if (current === '--effort') {
      const effort = args.shift();
      if (!effort) throw new Error('Missing required value for --effort');
      parsed.effort = effort;
      continue;
    }
    if (current === '--dry-run') {
      parsed.dryRun = true;
      continue;
    }
    throw new Error(`Unknown argument: ${current}`);
  }
  if (!parsed.agent) {
    throw new Error('Missing required --agent <agent>');
  }
  return parsed;
}

type RuntimeLaunchDependencies = {
  admit: typeof assertActiveRosterAgent;
  buildPlan: typeof buildRuntimeLaunchPlan;
  parseRuntime: typeof parseSupportedRuntime;
  projectMcp: typeof projectRuntimeMcpServers;
  spawnRuntime: typeof spawn;
  write: (value: string) => void;
};

const defaultDependencies: RuntimeLaunchDependencies = {
  admit: assertActiveRosterAgent,
  buildPlan: buildRuntimeLaunchPlan,
  parseRuntime: parseSupportedRuntime,
  projectMcp: projectRuntimeMcpServers,
  spawnRuntime: spawn,
  write: (value) => process.stdout.write(value),
};

export function runRuntimeLaunch(
  argv: string[],
  dependencies: RuntimeLaunchDependencies = defaultDependencies,
) {
  const parsed = parseArgs(argv);

  // Admission is before plan construction and before either runtime-specific side effect.
  // This launcher therefore reaches neither runtime for a dormant/retired/unrostered agent.
  dependencies.admit(parsed.agent);

  const runtime = dependencies.parseRuntime(parsed.runtime);
  const plan = dependencies.buildPlan({
    agent: parsed.agent,
    agentDir: parsed.agentDir,
    runtime,
    model: parsed.model || undefined,
    effort: parsed.effort || undefined,
  });

  if (parsed.dryRun) {
    dependencies.write(`${JSON.stringify(plan, null, 2)}\n`);
    return null;
  }

  if (runtime === 'claude') {
    dependencies.projectMcp({
      agent: parsed.agent,
      agentDir: parsed.agentDir,
    });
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
  runRuntimeLaunch(process.argv.slice(2));
}
