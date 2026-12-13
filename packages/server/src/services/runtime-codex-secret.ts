export const OP_AGENTS = '/Volumes/Repo-Drive/agents/SHARED/skills/1password/scripts/op-agents';
export const OPENAI_API_KEY_REF = 'op://Agents/OpenAI - Clawdbot/credential';

export function withoutOpenAiApiKey(source: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined || key === 'OPENAI_API_KEY') continue;
    env[key] = value;
  }
  return env;
}

export function codexSecretSpawn(codexArgs: string[]): { command: string; args: string[] } {
  return {
    command: OP_AGENTS,
    args: [
      'run',
      `OPENAI_API_KEY=${OPENAI_API_KEY_REF}`,
      '--',
      'codex',
      ...codexArgs,
    ],
  };
}
