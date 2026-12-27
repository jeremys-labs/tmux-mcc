import { callOpenBrainTool, resolveOpenBrainGroomingConfig } from './services/open-brain-runtime.js';
import { parseEvictionArgs, runRawCaptureEviction } from './services/raw-capture-eviction.js';

async function main(): Promise<void> {
  const config = resolveOpenBrainGroomingConfig();
  if (!config) {
    throw new Error('Missing Open Brain grooming-bot config. Set OPEN_BRAIN_GROOMING_AGENT_MEMORY_KEY.');
  }

  const text = await runRawCaptureEviction(parseEvictionArgs(process.argv), (args) =>
    callOpenBrainTool(config, 'evict_agent_raw_captures', { agent_id: config.agentId, ...args }));
  process.stdout.write(`${text}\n`);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exit(1);
});
