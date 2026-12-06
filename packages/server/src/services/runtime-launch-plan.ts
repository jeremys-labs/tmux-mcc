import os from 'os';
import path from 'path';

export const SUPPORTED_RUNTIMES = ['claude', 'codex'] as const;
export type SupportedRuntime = (typeof SUPPORTED_RUNTIMES)[number];
export const SUPPORTED_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type SupportedEffort = (typeof SUPPORTED_EFFORTS)[number];

export type RuntimeLaunchPlanInput = {
  agent: string;
  agentDir: string;
  runtime: SupportedRuntime;
  mccRoot?: string;
  homeDir?: string;
  model?: string;
  effort?: string;
  env?: NodeJS.ProcessEnv;
};

export type RuntimeLaunchPlan = {
  agent: string;
  runtime: SupportedRuntime;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
};

const DEFAULT_AGENT_MEMORY_SERVICE_URL = 'http://127.0.0.1:4317';
const DEFAULT_AGENT_MEMORY_SERVICE_MODE = 'service';

// Resolves the agent-memory service env injected into each launched runtime.
// Defaults to the live service in authoritative `service` mode, but lets the
// harness environment override the URL/mode so a cutover can be staged safely
// (e.g. AGENT_MEMORY_SERVICE_MODE=shadow to validate retrieval parity against
// the embedded path before flipping the service authoritative).
function resolveServiceMemoryEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const serviceEnv: Record<string, string> = {
    AGENT_MEMORY_SERVICE_URL: env.AGENT_MEMORY_SERVICE_URL ?? DEFAULT_AGENT_MEMORY_SERVICE_URL,
    AGENT_MEMORY_SERVICE_MODE: env.AGENT_MEMORY_SERVICE_MODE ?? DEFAULT_AGENT_MEMORY_SERVICE_MODE,
  };
  if (env.AGENT_MEMORY_SERVICE_TOKEN) {
    serviceEnv.AGENT_MEMORY_SERVICE_TOKEN = env.AGENT_MEMORY_SERVICE_TOKEN;
  }
  return serviceEnv;
}

export function parseSupportedRuntime(value: string): SupportedRuntime {
  if (value === 'claude' || value === 'codex') return value;
  throw new Error(`Unsupported runtime: ${value}`);
}

export function parseSupportedEffort(value: string): SupportedEffort {
  if (SUPPORTED_EFFORTS.includes(value as SupportedEffort)) return value as SupportedEffort;
  throw new Error(`Unsupported effort: ${value}`);
}

export function buildRuntimeLaunchPlan(input: RuntimeLaunchPlanInput): RuntimeLaunchPlan {
  const mccRoot = input.mccRoot ?? path.resolve(import.meta.dirname, '../../../..');
  const homeDir = input.homeDir ?? os.homedir();
  const serviceMemoryEnv = resolveServiceMemoryEnv(input.env ?? process.env);
  const effort = input.effort ? parseSupportedEffort(input.effort) : undefined;
  const baseArgs = [
    'run',
    input.runtime === 'claude' ? 'run:claude-wrapper' : 'run:codex-wrapper',
    '--workspace=@mcc-tmux/server',
    '--prefix',
    mccRoot,
    '--',
    '--agent',
    input.agent,
    '--cd',
    input.agentDir,
  ];

  if (input.runtime === 'claude') {
    const claudeArgs = ['--dangerously-skip-permissions'];
    if (input.model) claudeArgs.push('--model', input.model);
    if (effort) claudeArgs.push('--effort', effort);
    return {
      agent: input.agent,
      runtime: input.runtime,
      command: 'npm',
      args: [...baseArgs, ...claudeArgs],
      cwd: input.agentDir,
      env: {
        CONTENT_ROOT: path.join(homeDir, '.tmux-mcc'),
        ...serviceMemoryEnv,
      },
    };
  }

  // Codex accepts `-m, --model <MODEL>` (verified from `codex --help`), so a model
  // specified for a Codex agent is forwarded rather than dropped. It used to be handled
  // only inside the Claude branch above, which meant `--model` in ANY Codex launcher was
  // silently inert: accepted by the launcher, parsed, threaded in here, and discarded.
  // Every layer reported success and nothing said the model had been ignored. Eli carried
  // `--model gpt-5.6-sol` for weeks and it was never once applied (2026-08-23).
  // Codex loads MCP servers from the shared user config, so without an explicit
  // per-launch override every agent inherits whichever agent wrapper that file
  // happens to name. Bind OpenBrain to the declared agent directory instead.
  const openBrainWrapper = path.join(input.agentDir, 'bin/open-brain-mcp-wrapper');
  const codexArgs = [
    '--dangerously-bypass-approvals-and-sandbox',
    '-c',
    `mcp_servers.open-brain.command=${JSON.stringify(openBrainWrapper)}`,
  ];
  if (input.model) codexArgs.push('--model', input.model);
  if (effort) codexArgs.push('-c', `model_reasoning_effort=${JSON.stringify(effort)}`);
  return {
    agent: input.agent,
    runtime: input.runtime,
    command: 'npm',
    args: [
      ...baseArgs,
      '--',
      ...codexArgs,
    ],
    cwd: input.agentDir,
    env: {
      CONTENT_ROOT: path.join(homeDir, '.tmux-mcc'),
      ...serviceMemoryEnv,
    },
  };
}
