import fs from 'fs';
import crypto from 'node:crypto';
import path from 'path';
import type { AgentMailMessage } from '@agent-comms/mailbox';
import { callAgentMemoryServiceTool, withSaveRetry } from '@agent-system/agent-memory';
import type { CodexBridgeInboxEntry } from '../types/codex-bridge.js';
import { discordAuthor, gatewayPromptOrigin } from './discord-authors.js';
import { noteCopy } from './conversation-folder.js';
import { forgetSaved, keepUntilSaved, KeptForLater } from './unsaved-memories.js';
import { memoriesFromNotice, type PromptMemory } from './machine-notices.js';
import { redactPayload } from './open-brain-hook-helpers.js';

const DEFAULT_OPEN_BRAIN_ENV_PATH = '/Volumes/Repo-Drive/src/open-brain/credentials/ob1.env';
const DEFAULT_OPEN_BRAIN_ACCESS_KEY_PATH = '/Volumes/Repo-Drive/src/open-brain/credentials/mcp-access-key.txt';
const DEFAULT_AGENTS_ROOT = '/Volumes/Repo-Drive/agents';
const DEFAULT_AGENT_MEMORY_SHADOW_TRACE_PATH = '/Volumes/Repo-Drive/agents/SHARED/agent-memory-shadow.jsonl';
const AGENT_MEMORY_SERVICE_TOOLS = new Set(['search_agent_memory', 'capture_agent_memory']);

export interface OpenBrainRuntimeConfig {
  agentId: string;
  agentKey?: string;
  endpointUrl: string;
  /** Endpoint key, sent as the x-brain-key header; never put in the URL. */
  mcpAccessKey?: string;
  agentMemoryKey: string;
  serviceUrl?: string;
  serviceToken?: string;
  serviceMode?: 'embedded' | 'shadow' | 'service';
}

interface ToolCallResult {
  text: string;
}

interface OpenBrainToolCallOptions {
  attemptTimeoutMs?: number;
  maxAttempts?: number;
  retryDelayMs?: number;
}

function parseEnvFile(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) continue;
    env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
  }
  return env;
}

function readEnvFile(filePath: string): Record<string, string> | null {
  try {
    return parseEnvFile(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function readTrimmedFile(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8').trim();
  } catch {
    return null;
  }
}

function resolveAgentMemoryEnvPath(agentKey: string): string {
  if (process.env.AGENT_MEMORY_ENV_PATH) return process.env.AGENT_MEMORY_ENV_PATH;
  const agentsRoot = process.env.AGENTS_ROOT ?? DEFAULT_AGENTS_ROOT;
  return path.join(agentsRoot, agentKey, '.open-brain', 'memory.env');
}

export function resolveOpenBrainRuntimeConfig(agentKey: string): OpenBrainRuntimeConfig | null {
  if (process.env.OPEN_BRAIN_RUNTIME_DISABLED === '1') return null;

  const serviceUrl = process.env.AGENT_MEMORY_SERVICE_URL;
  const serviceToken = process.env.AGENT_MEMORY_SERVICE_TOKEN;
  const serviceMode = serviceUrl
    ? process.env.AGENT_MEMORY_SERVICE_MODE === 'shadow' ? 'shadow' : 'service'
    : 'embedded';
  const openBrainEnvPath = process.env.OPEN_BRAIN_ENV_PATH ?? DEFAULT_OPEN_BRAIN_ENV_PATH;
  const accessKeyPath = process.env.OPEN_BRAIN_ACCESS_KEY_PATH ?? DEFAULT_OPEN_BRAIN_ACCESS_KEY_PATH;
  const openBrainEnv = readEnvFile(openBrainEnvPath);
  const agentEnv = readEnvFile(resolveAgentMemoryEnvPath(agentKey));
  if ((!openBrainEnv || !agentEnv) && serviceUrl) {
    return {
      agentId: agentKey,
      agentKey,
      endpointUrl: '',
      agentMemoryKey: '',
      serviceUrl,
      serviceToken,
      serviceMode,
    };
  }
  if (!openBrainEnv || !agentEnv) return null;

  const projectUrl = openBrainEnv.SUPABASE_PROJECT_URL;
  const mcpAccessKey = process.env.OPEN_BRAIN_MCP_ACCESS_KEY ?? readTrimmedFile(accessKeyPath);
  const agentId = agentEnv.AGENT_MEMORY_AGENT_ID ?? agentKey;
  const agentMemoryKey = agentEnv.AGENT_MEMORY_KEY;
  if (!projectUrl || !mcpAccessKey || !agentId || !agentMemoryKey) return null;

  const url = new URL('/functions/v1/open-brain-mcp', projectUrl);
  return {
    agentId,
    agentKey,
    endpointUrl: url.toString(),
    mcpAccessKey,
    agentMemoryKey,
    serviceUrl,
    serviceToken,
    serviceMode,
  };
}

export function resolveOpenBrainGroomingConfig(): OpenBrainRuntimeConfig | null {
  if (process.env.OPEN_BRAIN_RUNTIME_DISABLED === '1') return null;

  const openBrainEnvPath = process.env.OPEN_BRAIN_ENV_PATH ?? DEFAULT_OPEN_BRAIN_ENV_PATH;
  const accessKeyPath = process.env.OPEN_BRAIN_ACCESS_KEY_PATH ?? DEFAULT_OPEN_BRAIN_ACCESS_KEY_PATH;
  const openBrainEnv = readEnvFile(openBrainEnvPath);
  if (!openBrainEnv) return null;

  const projectUrl = openBrainEnv.SUPABASE_PROJECT_URL;
  const mcpAccessKey = process.env.OPEN_BRAIN_MCP_ACCESS_KEY ?? readTrimmedFile(accessKeyPath);
  const agentId = process.env.OPEN_BRAIN_GROOMING_AGENT_ID ?? 'grooming-bot';
  const agentMemoryKey = process.env.OPEN_BRAIN_GROOMING_AGENT_MEMORY_KEY
    ?? readEnvFile(resolveAgentMemoryEnvPath(agentId))?.AGENT_MEMORY_KEY;
  if (!projectUrl || !mcpAccessKey || !agentId || !agentMemoryKey) return null;

  const url = new URL('/functions/v1/open-brain-mcp', projectUrl);
  return { agentId, endpointUrl: url.toString(), mcpAccessKey, agentMemoryKey };
}

function parseMcpResponse(raw: string): ToolCallResult {
  const dataLines = raw
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice('data:'.length).trim())
    .filter(Boolean);

  const payloads = dataLines.length ? dataLines : [raw.trim()];
  for (const payload of payloads) {
    const parsed = JSON.parse(payload);
    if (parsed.error) {
      throw new Error(parsed.error.message ?? JSON.stringify(parsed.error));
    }
    if (parsed.result?.isError) {
      const errorText = Array.isArray(parsed.result.content)
        ? parsed.result.content
          .map((item: { text?: unknown }) => (typeof item?.text === 'string' ? item.text : ''))
          .filter(Boolean)
          .join('\n')
        : '';
      throw new Error(errorText || JSON.stringify(parsed.result));
    }
    const content = parsed.result?.content;
    if (Array.isArray(content)) {
      return {
        text: content
          .map((item) => (typeof item?.text === 'string' ? item.text : ''))
          .filter(Boolean)
          .join('\n'),
      };
    }
  }

  throw new Error('Open Brain MCP response missing result.content');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableOpenBrainError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === 'AbortError' || error.name === 'TimeoutError') return true;
  if (error.message === 'fetch failed') return true;
  return /Open Brain \S+ failed: (?:408|425|429|5\d\d)\b/.test(error.message);
}

export async function callOpenBrainTool(
  config: OpenBrainRuntimeConfig,
  name: string,
  args: Record<string, unknown>,
  options: OpenBrainToolCallOptions = {},
): Promise<ToolCallResult> {
  return withSaveRetry(name, () => callOnce(config, name, args, options));
}

async function callOnce(
  config: OpenBrainRuntimeConfig,
  name: string,
  args: Record<string, unknown>,
  options: OpenBrainToolCallOptions,
): Promise<ToolCallResult> {
  if (
    config.serviceUrl
    && config.serviceMode === 'service'
    && AGENT_MEMORY_SERVICE_TOOLS.has(name)
  ) {
    return callAgentMemoryServiceTool(
      { serviceUrl: config.serviceUrl, serviceToken: config.serviceToken },
      config.agentKey ?? config.agentId,
      name,
      args,
      options,
    );
  }
  if (!config.endpointUrl) {
    throw new Error(`Open Brain tool ${name} is unavailable through the agent-memory service and no direct endpoint is configured.`);
  }

  const maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? 1));
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? 250);

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetch(config.endpointUrl, {
        method: 'POST',
        headers: {
          Accept: 'application/json, text/event-stream',
          'Content-Type': 'application/json',
          ...(config.mcpAccessKey ? { 'x-brain-key': config.mcpAccessKey } : {}),
          'x-agent-memory-key': config.agentMemoryKey,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
          method: 'tools/call',
          params: {
            name,
            arguments: {
              agent_key: config.agentMemoryKey,
              ...args,
            },
          },
        }),
        signal: options.attemptTimeoutMs
          ? AbortSignal.timeout(options.attemptTimeoutMs)
          : undefined,
      });

      const body = await response.text();
      if (!response.ok) {
        throw new Error(`Open Brain ${name} failed: ${response.status} ${body}`);
      }
      const result = parseMcpResponse(body);
      if (config.serviceUrl && config.serviceMode === 'shadow' && name === 'search_agent_memory') {
        void compareShadowSearch(config, name, args, options, result.text);
      }
      return result;
    } catch (error) {
      if (attempt >= maxAttempts || !isRetryableOpenBrainError(error)) throw error;
      process.stderr.write(
        `[open-brain] ${name} transient failure; retrying attempt ${attempt + 1}/${maxAttempts}: ${String(error)}\n`,
      );
      await sleep(retryDelayMs * attempt);
    }
  }

  throw new Error(`Open Brain ${name} failed without an attempt`);
}

async function compareShadowSearch(
  config: OpenBrainRuntimeConfig,
  name: string,
  args: Record<string, unknown>,
  options: OpenBrainToolCallOptions,
  embeddedText: string,
): Promise<void> {
  const timestamp = new Date().toISOString();
  const embeddedHash = crypto.createHash('sha256').update(embeddedText).digest('hex');
  try {
    const shadow = await callAgentMemoryServiceTool(
      { serviceUrl: config.serviceUrl as string, serviceToken: config.serviceToken },
      config.agentKey ?? config.agentId,
      name,
      args,
      options,
    );
    const serviceHash = crypto.createHash('sha256').update(shadow.text).digest('hex');
    const matched = serviceHash === embeddedHash;
    appendShadowTrace({
      timestamp,
      agent: config.agentKey ?? config.agentId,
      operation: name,
      status: matched ? 'match' : 'mismatch',
      embedded_bytes: Buffer.byteLength(embeddedText),
      service_bytes: Buffer.byteLength(shadow.text),
      embedded_sha256: embeddedHash,
      service_sha256: serviceHash,
    });
    if (!matched) {
      process.stderr.write(
        `[agent-memory-shadow] retrieval mismatch agent=${config.agentId} embedded_bytes=${Buffer.byteLength(embeddedText)} service_bytes=${Buffer.byteLength(shadow.text)}\n`,
      );
    }
  } catch (error) {
    appendShadowTrace({
      timestamp,
      agent: config.agentKey ?? config.agentId,
      operation: name,
      status: 'failure',
      embedded_bytes: Buffer.byteLength(embeddedText),
      embedded_sha256: embeddedHash,
      error: String(error),
    });
    process.stderr.write(`[agent-memory-shadow] retrieval failed agent=${config.agentId}: ${String(error)}\n`);
  }
}

function appendShadowTrace(record: Record<string, unknown>): void {
  const tracePath = process.env.AGENT_MEMORY_SHADOW_TRACE_PATH ?? DEFAULT_AGENT_MEMORY_SHADOW_TRACE_PATH;
  try {
    fs.mkdirSync(path.dirname(tracePath), { recursive: true });
    fs.appendFileSync(tracePath, `${JSON.stringify(record)}\n`);
  } catch (error) {
    process.stderr.write(`[agent-memory-shadow] trace write failed: ${String(error)}\n`);
  }
}

export async function searchStartupMemory(config: OpenBrainRuntimeConfig): Promise<string> {
  const result = await callOpenBrainTool(config, 'search_agent_memory', {
    agent_id: config.agentId,
    query: [
      `${config.agentId} current agent memory`,
      `${config.agentId} CLAUDE.md BOOTSTRAP memory/agents/${config.agentId}.md`,
      'startup restart current agent context',
      'role domain responsibilities current status active projects',
      'active architecture decisions',
      'Discord routing',
      'agent memory OB1 runtime hooks',
      'current project state',
    ].join(' '),
    limit: 8,
    threshold: 0.1,
  }, {
    attemptTimeoutMs: 7000,
    maxAttempts: 2,
    retryDelayMs: 250,
  });
  return result.text;
}

export function formatStartupMemoryForCodex(agentKey: string, memoryText: string): string {
  const trimmed = memoryText.trim();
  if (!trimmed) return '';
  return [
    `[Open Brain Startup Recall] Governed memory retrieved for ${agentKey}.`,
    '',
    `<memory_context source="open-brain" agent_id="${agentKey}">`,
    trimmed,
    '</memory_context>',
    '',
    'Use this as startup context. For memory-relevant turns, search Open Brain before answering and capture durable conclusions through governed agent memory.',
  ].join('\n');
}

export function formatStartupMemoryForClaude(agentKey: string, memoryText: string): string {
  const trimmed = memoryText.trim();
  if (!trimmed) return '';
  return [
    `[Open Brain Startup Recall] Governed memory retrieved for ${agentKey}.`,
    '',
    `<memory_context source="open-brain" agent_id="${agentKey}">`,
    trimmed,
    '</memory_context>',
    '',
    'Use this as startup context. For memory-relevant turns, search Open Brain before answering and capture durable conclusions through governed agent memory.',
  ].join('\n');
}

export async function captureDiscordInboxEntry(
  config: OpenBrainRuntimeConfig,
  entry: CodexBridgeInboxEntry,
): Promise<void> {
  const content = redactPayload(entry.content).trim();
  if (!content) return;

  await captureOrKeep(config, {
    agent_id: config.agentId,
    scope: 'raw_capture',
    project: 'agent-runtime',
    audience: [config.agentId],
    authority: 'raw_capture',
    confidence: 'medium',
    source_type: 'discord',
    source_ref: `discord:${entry.id}`,
    ...discordAuthor(entry.author, entry.authorId),
    content,
  });
}

function stripChannelEnvelope(value: string): string {
  const trimmed = value.trim();
  const match = trimmed.match(/^<channel\b[^>]*>([\s\S]*?)<\/channel>$/i);
  if (!match) return trimmed;
  return match[1].trim();
}

function stripInjectedContext(text: string): string {
  let stripped = text;
  stripped = stripped.replace(/<answer_context>[\s\S]*?<\/answer_context>/gi, ' ');
  stripped = stripped.replace(/<governed_memory>[\s\S]*?<\/governed_memory>/gi, ' ');
  stripped = stripped.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ');
  stripped = stripped.replace(/\[Answer Context\][\s\S]*?(?=(?:<channel\b|<command-name>|$))/gi, ' ');
  return stripped.replace(/\s{3,}/g, '\n\n').trim();
}

function normalizeCapturedText(value: string): string {
  return stripChannelEnvelope(value);
}

function stablePromptSourceRef(sessionId: string, promptId: string, content: string): string {
  if (promptId) return `claude-prompt:${sessionId || 'unknown'}:${promptId}`;
  const digest = crypto.createHash('sha256').update(`${sessionId}\n${content}`).digest('hex').slice(0, 16);
  return `claude-prompt:${sessionId || 'unknown'}:sha256-${digest}`;
}

function resolveProjectFromCwd(payload: Record<string, unknown>): string {
  const cwd = typeof payload.cwd === 'string' ? payload.cwd : '';
  if (!cwd) return 'agent-runtime';

  const repoMatch = cwd.match(/^\/Volumes\/Repo-Drive\/src\/([^/]+)/);
  if (repoMatch) return repoMatch[1];

  const agentMatch = cwd.match(/^\/Volumes\/Repo-Drive\/agents\/([^/]+)/);
  if (agentMatch) return `agent:${agentMatch[1]}`;

  return 'agent-runtime';
}

const OWN_AGENT_CONFIDENCE = 0.7;

/** The id OB1 gives back after saving. */
export const memoryIdOf = (text: string): string | undefined => text.match(/\| id=([0-9a-f-]{36})/)?.[1];

/** An agent waits for its message until this is done. A slow save is given up here and sent again later. */
const CAPTURE_TIMEOUT_MS = 20_000;

function keep(args: Record<string, unknown>): boolean {
  try {
    keepUntilSaved(args);
    return true;
  } catch (error) {
    process.stderr.write(`[open-brain-runtime] the memory could not be kept before saving: ${String(error)}\n`);
    return false;
  }
}

/** Saves a memory. It is on disk before, so a failure or a killed process leaves it to the hourly job. */
async function captureOrKeep(config: OpenBrainRuntimeConfig, args: Record<string, unknown>): Promise<ToolCallResult> {
  const kept = keep(args);
  let result: ToolCallResult;
  try {
    result = await callOpenBrainTool(config, 'capture_agent_memory', args, { attemptTimeoutMs: CAPTURE_TIMEOUT_MS });
  } catch (error) {
    throw kept ? new KeptForLater(`${String(error)} (kept, the hourly job saves it)`) : error;
  }
  if (kept) forgetSaved(args);
  return result;
}

async function safeCapture(
  config: OpenBrainRuntimeConfig,
  args: Record<string, unknown>,
  label: string,
  onSaved?: (id: string | undefined) => void,
): Promise<'saved' | 'kept' | 'lost'> {
  // Capture failures must never block the agent turn. Log to stderr and
  // swallow — the runtime hook is fire-and-forget from Claude's perspective.
  try {
    const { text } = await captureOrKeep(config, args);
    onSaved?.(memoryIdOf(text));
    return 'saved';
  } catch (error) {
    process.stderr.write(`[open-brain-runtime] ${label} capture failed (non-blocking): ${String(error)}\n`);
    return error instanceof KeptForLater ? 'kept' : 'lost';
  }
}

export async function captureClaudeHookEvent(
  config: OpenBrainRuntimeConfig,
  eventName: string,
  payload: Record<string, unknown>,
): Promise<void> {
  const sessionId = typeof payload.session_id === 'string' ? payload.session_id : '';
  const toolInput = payload.tool_input && typeof payload.tool_input === 'object'
    ? payload.tool_input as Record<string, unknown>
    : {};
  const filePath = typeof toolInput.file_path === 'string'
    ? toolInput.file_path
    : typeof toolInput.notebook_path === 'string'
      ? toolInput.notebook_path
      : '';
  const evidence = formatClaudeHookEvidence(payload, toolInput);
  const content = [
    filePath ? `File: ${filePath}` : '',
    ...evidence,
  ].filter(Boolean).join('\n');
  if (!content.trim()) return;
  const discordReply = extractDiscordReplyCapture(payload, toolInput);

  // OB Phase 2 item 1 (Sprint 1 step 3): own-agent Discord replies are
  // private context by definition — write directly to private_agent/context
  // with numeric confidence rather than buffering in raw_capture for the
  // grooming round-trip. Other claude_hook telemetry (file edits, tool
  // metadata) keeps the legacy raw_capture path.
  if (discordReply) {
    await safeCapture(
      config,
      {
        agent_id: config.agentId,
        scope: 'private_agent',
        project: resolveProjectFromCwd(payload),
        audience: [config.agentId],
        authority: 'context',
        confidence: OWN_AGENT_CONFIDENCE,
        source_type: 'discord_reply',
        source_ref: discordReply.sourceRef,
        content,
      },
      'discord_reply',
    );
    return;
  }

  await safeCapture(
    config,
    {
      agent_id: config.agentId,
      scope: 'raw_capture',
      project: 'agent-runtime',
      audience: [config.agentId],
      authority: 'raw_capture',
      confidence: 'medium',
      source_type: 'claude_hook',
      source_ref: `claude-hook:${eventName}:${sessionId || Date.now()}`,
      content,
    },
    'claude_hook',
  );
}

export async function captureClaudePromptEvent(
  config: OpenBrainRuntimeConfig,
  promptText: string,
  payload: Record<string, unknown>,
): Promise<void> {
  // Read before any clean-up: that changes spacing, and a notice carries JSON.
  const fromNotice = memoriesFromNotice(promptText);
  if (fromNotice) {
    const saves = fromNotice
      .map((memory) => ({ ...memory, content: normalizeCapturedText(stripInjectedContext(memory.content)) }))
      .filter((memory) => memory.content)
      .map((memory) => ({ memory, args: promptMemoryArgs(config, payload, memory) }));
    // All of them first: Claude Code kills this hook after 30 seconds.
    const allKept = saves.map(({ args }) => keep(args)).every(Boolean);
    for (const { memory, args } of saves) {
      const outcome = await safeCapture(config, args, 'claude_prompt', (id) => noteCopy(memory.source_ref, config.agentId, id));
      // OB1 is in trouble. The rest is kept, and waiting for each would use up the 30 seconds.
      if (outcome === 'kept' && allKept) return;
    }
    return;
  }
  const cleaned = normalizeCapturedText(stripInjectedContext(normalizeCapturedText(promptText)));
  if (!cleaned) return;
  const args = promptMemoryArgs(config, payload, { ...gatewayPromptOrigin(stripInjectedContext(promptText)), content: cleaned });
  await safeCapture(config, args, 'claude_prompt');
}

/**
 * The database treats equal text as one memory and merges the details. Without this line every
 * "Yes" is one row, whose owner, author and time are those of whoever said it last.
 */
function withHeading(agentId: string, { author, origin, content }: PromptMemory): string {
  const agent = agentId.charAt(0).toUpperCase() + agentId.slice(1);
  const given = new Date(origin?.at ?? Date.now());
  const at = Number.isNaN(given.getTime()) ? new Date() : given;
  const time = at.toLocaleString('sv-SE', { timeZone: 'America/New_York' });
  return [
    `${author ?? 'Prompt'} to ${agent}${origin?.place ? ` in ${origin.place}` : ''}, ${time} ET${origin?.ref ? ` (${origin.ref})` : ''}`,
    ...(origin?.replyingTo ? [`Replying to: ${origin.replyingTo}`] : []),
    '',
    content,
  ].join('\n');
}

function promptMemoryArgs(
  config: OpenBrainRuntimeConfig,
  payload: Record<string, unknown>,
  memory: PromptMemory,
): Record<string, unknown> {
  const content = withHeading(config.agentId, memory);
  const sessionId = typeof payload.session_id === 'string' ? payload.session_id : '';
  const promptId = typeof payload.prompt_id === 'string'
    ? payload.prompt_id
    : typeof payload.promptId === 'string'
      ? payload.promptId
      : '';

  // OB Phase 2 item 1 (Sprint 1 step 3): user prompts to this agent ARE
  // this agent's private context. Skip the raw_capture buffer and write
  // directly to private_agent/context. source_ref is stable+idempotent
  // (sessionId + promptId) so retries don't create duplicates.
  return {
    agent_id: config.agentId,
    scope: 'private_agent',
    project: resolveProjectFromCwd(payload),
    audience: [config.agentId],
    authority: 'context',
    confidence: OWN_AGENT_CONFIDENCE,
    source_type: 'claude_prompt',
    source_ref: memory.source_ref ?? stablePromptSourceRef(sessionId, promptId, content),
    ...(memory.author ? { author: memory.author } : {}),
    ...(memory.author_id ? { author_id: memory.author_id } : {}),
    content,
  };
}

function compactExcerpt(value: unknown, maxLength = 1200): string {
  // This is the last common boundary for Claude and Codex hook evidence.
  // Redact the structured value before serialization, whitespace compaction,
  // and truncation so the cap cannot split a credential into an unrecognizable
  // (and therefore unredacted) prefix.
  const redactedValue = redactPayload(value);
  let text = '';
  if (typeof redactedValue === 'string') {
    text = normalizeCapturedText(redactedValue);
  } else if (redactedValue !== undefined && redactedValue !== null) {
    try {
      text = JSON.stringify(redactedValue);
    } catch {
      text = String(redactedValue);
    }
  }

  text = text.replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length > maxLength ? `${text.slice(0, maxLength - 3)}...` : text;
}

function formatClaudeHookEvidence(payload: Record<string, unknown>, toolInput: Record<string, unknown>): string[] {
  const lines: string[] = [];
  const invocation = payload.invocation && typeof payload.invocation === 'object'
    ? payload.invocation as Record<string, unknown>
    : {};
  const invocationArgs = invocation.arguments && typeof invocation.arguments === 'object'
    ? invocation.arguments as Record<string, unknown>
    : {};
  const candidates: Array<[string, unknown]> = [
    ['Tool name', payload.tool_name],
    ['Codex MCP server', invocation.server],
    ['Codex MCP tool', invocation.tool],
    ['Command', toolInput.command],
    ['Chat ID', toolInput.chat_id],
    ['Codex chat ID', invocationArgs.chat_id],
    ['Discord text excerpt', toolInput.text],
    ['Codex Discord text excerpt', invocationArgs.text],
    ['Message excerpt', toolInput.message],
    ['File content excerpt', toolInput.content],
    ['Old string excerpt', toolInput.old_string],
    ['New string excerpt', toolInput.new_string],
    ['Edit excerpt', toolInput.edits],
    ['Tool response excerpt', payload.tool_response],
    ['Tool output excerpt', payload.tool_output],
    ['Codex tool result excerpt', payload.result],
  ];

  for (const [label, value] of candidates) {
    const excerpt = compactExcerpt(value);
    if (excerpt) lines.push(`${label}: ${excerpt}`);
  }

  return lines;
}

function extractDiscordReplyCapture(
  payload: Record<string, unknown>,
  toolInput: Record<string, unknown>,
): { sourceRef: string } | null {
  const invocation = payload.invocation && typeof payload.invocation === 'object'
    ? payload.invocation as Record<string, unknown>
    : {};
  const toolName = typeof payload.tool_name === 'string' ? payload.tool_name : '';
  const codexServer = typeof invocation.server === 'string' ? invocation.server : '';
  const codexTool = typeof invocation.tool === 'string' ? invocation.tool : '';
  const isDiscordReply =
    toolName === 'mcp__plugin_discord_discord__reply' ||
    /^mcp__discord_.*__reply$/.test(toolName) ||
    (codexServer.startsWith('discord-') && codexTool === 'reply');
  if (!isDiscordReply) return null;

  const resultText = compactExcerpt(payload.result ?? payload.tool_response ?? payload.tool_output, 2000);
  const sentIdMatch = resultText.match(/\bsent \(id: ([0-9]+)\)/)
    ?? resultText.match(/\bids: ([0-9, ]+)/);
  const firstSentId = sentIdMatch?.[1]?.split(',')[0]?.trim();
  if (firstSentId) return { sourceRef: `discord-reply:${firstSentId}` };

  const chatId = typeof toolInput.chat_id === 'string'
    ? toolInput.chat_id
    : invocation.arguments && typeof invocation.arguments === 'object'
      ? (invocation.arguments as Record<string, unknown>).chat_id
      : '';
  return { sourceRef: `discord-reply:${typeof chatId === 'string' && chatId ? chatId : Date.now()}` };
}

export async function captureAgentMailMessage(
  config: OpenBrainRuntimeConfig,
  message: AgentMailMessage,
): Promise<void> {
  const content = redactPayload([
    message.subject.trim() ? `Subject: ${message.subject.trim()}` : '',
    message.bodyMd.trim(),
  ].filter(Boolean).join('\n\n'));
  if (!content.trim()) return;

  await captureOrKeep(config, {
    agent_id: config.agentId,
    scope: 'raw_capture',
    project: message.relatedProject ?? 'agent-mail',
    audience: [config.agentId],
    authority: 'raw_capture',
    confidence: 'medium',
    source_type: 'agent_mail',
    source_ref: `agent-mail:${message.id}`,
    content,
  });
}
