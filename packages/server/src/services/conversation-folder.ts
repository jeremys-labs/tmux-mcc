import fs from 'fs';
import path from 'path';

export const conversationFolder = (): string =>
  process.env.BUZZ_CONVERSATION_DIR ?? path.join(process.env.BUZZ_LOG_DIR ?? '/Volumes/Repo-Drive/agent_docs/ops/buzz-relay', 'conversations');

export function write(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${file}.new`, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(`${file}.new`, file);
}
export function readAll<T>(folder: string): T[] {
  if (!fs.existsSync(folder)) return [];
  return fs.readdirSync(folder).filter((name) => name.endsWith('.json')).sort().map((name) => JSON.parse(fs.readFileSync(path.join(folder, name), 'utf8')) as T);
}

/** A Buzz message that the prompt hook saved as a memory of its own. The text is not in here. */
export interface SavedCopy { message: string; agent: string; memory: string; hidden?: boolean }

export function writeCopy(folder: string, copy: SavedCopy): void {
  write(path.join(folder, 'copies', `${copy.message}.${copy.agent}.json`), copy);
}

/** Called by the hook, so that the conversation job can hide the copy once it has read the message. */
export function noteCopy(sourceRef: string | undefined, agent: string, memory: string | undefined): void {
  const message = sourceRef?.match(/^buzz:[^:]+:([0-9a-f]{64})$/)?.[1];
  if (message && memory) writeCopy(conversationFolder(), { message, agent, memory });
}
