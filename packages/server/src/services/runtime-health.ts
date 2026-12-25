import fs from 'fs';
import path from 'path';
import { cronMatches, lastOccurrenceBefore, parseCron } from './cron-occurrence.js';
import { execFileSync } from 'child_process';
import Database from 'better-sqlite3';
import { resolveOpenBrainRuntimeConfig } from './open-brain-runtime.js';
import { buildSkillSnapshot } from './skill-snapshot.js';
import { readPendingInboxEntries } from './codex-inbox.js';
import { readPreSessionContextRecord } from './runtime-pre-session.js';

const DEFAULT_AGENTS_ROOT = '/Volumes/Repo-Drive/agents';
const DEFAULT_SCHEDULER_ROOT = '/Users/jeremylahners/.claude/scheduler';
const DEFAULT_AGENT_MAIL_DB = '/Volumes/Repo-Drive/agents/SHARED/agent-mail/agent_mail.db';
const DEFAULT_SCHEDULED_OUTBOX = '/Volumes/Repo-Drive/agents/SHARED/scheduled-discord-outbox.jsonl';
const DEFAULT_OPEN_BRAIN_ENV_PATH = '/Volumes/Repo-Drive/src/open-brain/credentials/ob1.env';
const DEFAULT_CODEX_CONFIG_PATH = '/Users/jeremylahners/.codex/config.toml';
const DEFAULT_CONTENT_ROOT = '/Users/jeremylahners/.tmux-mcc';
const DEFAULT_OPEN_PR_DIGEST_STATUS_PATH = '/Users/jeremylahners/.tmux-mcc/bridge/pr-digest/open-pr-digest-status.json';
const DEFAULT_DISK_CHECK_PATH = '/';
const DISK_WARN_FREE_BYTES = 10 * 1024 * 1024 * 1024;
const DISK_ERROR_FREE_BYTES = 2 * 1024 * 1024 * 1024;
const DISK_WARN_FREE_PERCENT = 5;
const DISK_ERROR_FREE_PERCENT = 1;
// Notification failures are archival files, so an all-time scan would keep scheduler
// health permanently red after one old incident. Thirty-six hours covers a missed daily
// run plus the next morning's operator pass while still allowing a recovered transport to
// become healthy again. File mtime is the failure moment; the payload timestamp is the
// scheduled fire time and can precede the failed delivery attempt by minutes.
const NOTIFICATION_FAILURE_LOOKBACK_MS = 36 * 60 * 60 * 1000;

export type HealthStatus = 'ok' | 'warn' | 'error' | 'unknown';

export interface HealthCheck {
  status: HealthStatus;
  detail: string;
}

export interface AgentRuntimeHealth {
  agent: string;
  runtimeLaunchConfig: HealthCheck;
  runtimeType: HealthCheck;
  discordBridgeConfig: HealthCheck;
  codexInboundBridge: HealthCheck;
  discordInboxDelivery: HealthCheck;
  codexOutboundDiscordMcp: HealthCheck;
  discordOutboundMcp: HealthCheck;
  openBrainMemoryKey: HealthCheck;
  lastOpenBrainCapture: HealthCheck;
  lastOpenBrainSearch: HealthCheck;
  groomingQueueDepth: HealthCheck;
  agentMail: HealthCheck;
  skillSnapshot: HealthCheck;
  preSessionContext: HealthCheck;
  migrationReadiness: HealthCheck;
}

export interface SchedulerHealth {
  jobsFile: string;
  validJobTypes: string[];
  jobCount: number;
  invalidTypeJobs: Array<{ id: string; label: string; type: string }>;
  staleOneShotJobs: Array<{
    id: string; label: string; fireAt: string; staleMinutes: number;
    /** See classifyOneShot. `unknown` is the checker's limit, never a verdict. */
    classification: 'never_fired' | 'fired_no_result' | 'fired_run_in_progress'
      | 'fired_not_removed' | 'unknown';
    firedAt?: string;
    lastCompletionAt?: string;
  }>;
  staleRecurringJobs: Array<{ id: string; label: string; agent?: string; cron: string; lastLogAt?: string; staleHours?: number; reason: string }>;
  unevaluableScheduleJobs: Array<{ id: string; label: string; agent?: string; cron: string; reason: string }>;
  notificationDeliveryFailures: Array<{
    id: string;
    jobId: string;
    agent?: string;
    reason: string;
    failedAt: string;
  }>;
  checks: {
    jobTypes: HealthCheck;
    staleOneShots: HealthCheck;
    staleRecurring: HealthCheck;
    scheduleEvaluable: HealthCheck;
    notificationDelivery: HealthCheck;
    schedulerHeartbeat: HealthCheck;
    schedulerTickPhase: HealthCheck;
    openPrDigest: HealthCheck;
  };
}

function recentNotificationDeliveryFailures(logsDir: string, now: Date): {
  failures: SchedulerHealth['notificationDeliveryFailures'];
  scanError?: string;
} {
  let names: string[];
  try {
    names = fs.readdirSync(logsDir).filter((name) => name.endsWith('.notification-failure.json'));
  } catch (error) {
    return { failures: [], scanError: `notification log directory unreadable: ${String(error)}` };
  }

  const failures = names.flatMap((name) => {
    const filePath = path.join(logsDir, name);
    let mtime: Date;
    try {
      mtime = fs.statSync(filePath).mtime;
    } catch {
      return [];
    }
    const ageMs = now.getTime() - mtime.getTime();
    if (ageMs < 0 || ageMs > NOTIFICATION_FAILURE_LOOKBACK_MS) return [];
    const payload = readJsonFile<{ jobId?: string; agent?: string | null; reason?: string }>(filePath);
    return [{
      id: name,
      jobId: payload?.jobId ?? name.replace(/-\d{4}-\d{2}-\d{2}T.*\.notification-failure\.json$/, ''),
      ...(payload?.agent ? { agent: payload.agent } : {}),
      reason: payload?.reason ?? 'notification failure artifact is unreadable',
      failedAt: mtime.toISOString(),
    }];
  }).sort((a, b) => a.failedAt.localeCompare(b.failedAt));
  return { failures };
}

export interface AgentMailHealth {
  dbPath: string;
  agents: Record<string, {
    inboxDepth: number;
    oldestUnackedAt?: string;
    oldestUnackedAgeMinutes?: number;
  }>;
  outbox: HealthCheck;
}

export interface SystemHealth {
  diskRoot: HealthCheck;
}

export interface RuntimeHealthReport {
  generatedAtIso: string;
  durationMs: number;
  agents: AgentRuntimeHealth[];
  system: SystemHealth;
  scheduler: SchedulerHealth;
  agentMail: AgentMailHealth;
  summary: HealthCheck;
}

export interface RuntimeHealthOptions {
  agents?: string[];
  agentsRoot?: string;
  schedulerRoot?: string;
  agentMailDbPath?: string;
  scheduledOutboxPath?: string;
  now?: Date;
  openBrainSearchTimeoutMs?: number;
  includeOpenBrainSearch?: boolean;
  includeOpenBrainMetadata?: boolean;
  codexConfigPath?: string;
  contentRoot?: string;
  openPrDigestStatusPath?: string;
  diskCheckPath?: string;
  // Injected disk result. The live `df` is the only input to the summary a fixture cannot
  // control, so a test that asserts `summary.status` without pinning it is asserting the
  // free space of whatever machine runs it.
  diskCheck?: HealthCheck;
}

interface SchedulerJob {
  id?: string;
  label?: string;
  agent?: string;
  type?: string;
  cron?: string;
  fireAt?: string;
  /** Per-job watchdog. Live records carry it (e.g. 2700); default is 300 at
   *  scheduler-firing.ts:250 and it is applied at :1164. */
  timeoutSeconds?: number;
  created?: string;
  enabled?: boolean;
  command?: string;
  prompt?: string;
}

interface OpenPrDigestRunStatus {
  runAtIso?: string;
  status?: string;
  reason?: string;
  sweepExitCode?: number;
  deliveryOk?: boolean;
  digestChars?: number;
  deliveryMessageId?: string;
}

interface ThoughtMetadata {
  owner_agent?: string;
  agent_id?: string;
  scope?: string;
  grooming_status?: string;
}

interface ThoughtRow {
  created_at: string;
  metadata?: ThoughtMetadata;
}

function readJsonFile<T>(filePath: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

function readTrimmed(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8').trim();
  } catch {
    return null;
  }
}

function fileExists(filePath: string): boolean {
  try {
    return fs.existsSync(filePath);
  } catch {
    return false;
  }
}

function readOptional(filePath: string): string {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

function fileMtimeIso(filePath: string): string | undefined {
  try {
    return fs.statSync(filePath).mtime.toISOString();
  } catch {
    return undefined;
  }
}

function minutesBetween(now: Date, iso: string): number {
  const ts = new Date(iso).getTime();
  if (!Number.isFinite(ts)) return Number.POSITIVE_INFINITY;
  return Math.max(0, Math.round((now.getTime() - ts) / 60_000));
}

function check(status: HealthStatus, detail: string): HealthCheck {
  return { status, detail };
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes)) return 'unknown';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes;
  let unit = units[0];
  for (let i = 1; i < units.length && Math.abs(value) >= 1024; i += 1) {
    value /= 1024;
    unit = units[i];
  }
  return `${value >= 10 || unit === 'B' ? Math.round(value) : Math.round(value * 10) / 10}${unit}`;
}

export function diskSpaceHealthFromKilobytes(pathLabel: string, totalKb: number, availableKb: number): HealthCheck {
  const totalBytes = totalKb * 1024;
  const availableBytes = availableKb * 1024;
  if (!Number.isFinite(totalBytes) || totalBytes <= 0 || !Number.isFinite(availableBytes) || availableBytes < 0) {
    return check('warn', `disk ${pathLabel} has invalid df values totalKb=${totalKb} availableKb=${availableKb}`);
  }

  const freePercent = (availableBytes / totalBytes) * 100;
  const detail = `disk ${pathLabel} free ${formatBytes(availableBytes)} of ${formatBytes(totalBytes)} (${freePercent.toFixed(1)}%)`;
  if (availableBytes < DISK_ERROR_FREE_BYTES || freePercent < DISK_ERROR_FREE_PERCENT) {
    return check('error', `${detail} - critically low; temp-file and cron work may fail`);
  }
  if (availableBytes < DISK_WARN_FREE_BYTES || freePercent < DISK_WARN_FREE_PERCENT) {
    return check('warn', `${detail} - low free space`);
  }
  return check('ok', detail);
}

function diskSpaceCheck(pathLabel: string): HealthCheck {
  try {
    const output = execFileSync('df', ['-Pk', pathLabel], { encoding: 'utf8' });
    const line = output.trim().split(/\r?\n/)[1];
    const parts = line?.trim().split(/\s+/);
    if (!parts || parts.length < 6) return check('warn', `disk ${pathLabel} df output could not be parsed`);
    return diskSpaceHealthFromKilobytes(pathLabel, Number(parts[1]), Number(parts[3]));
  } catch (error) {
    return check('warn', `disk ${pathLabel} df check failed: ${(error as Error).message}`);
  }
}

function hasDiscordChannels(accessPath: string): boolean {
  const access = readJsonFile<{ groups?: Record<string, unknown> }>(accessPath);
  return Object.keys(access?.groups ?? {}).length > 0;
}

function runtimeLaunchConfigCheck(agent: string, agentsRoot: string): HealthCheck {
  const launchPath = path.join(agentsRoot, agent, 'launch.sh');
  const launch = readOptional(launchPath);
  if (!launch) return check('error', `missing launcher at ${launchPath}`);
  const required = [
    'npm run runtime-launch',
    `--agent ${agent}`,
    '--runtime "$LAUNCH_RUNTIME"',
  ];
  const missing = required.filter((needle) => !launch.includes(needle));
  return missing.length === 0
    ? check('ok', 'launcher delegates to runtime-launch')
    : check('error', `launcher is not Pi/runtime-launch ready; missing ${missing.join(', ')}`);
}

function codexDiscordMcpCheck(agent: string, agentsRoot: string, codexConfigPath: string): HealthCheck {
  const config = readOptional(codexConfigPath);
  if (!config) return check('warn', `Codex config missing at ${codexConfigPath}`);

  const serverHeader = `[mcp_servers.discord-${agent}]`;
  if (!config.includes(serverHeader)) {
    return check('warn', `missing ${serverHeader} in Codex config`);
  }

  const wrapperPath = path.join(agentsRoot, agent, 'bin', 'discord-mcp-wrapper');
  if (!fileExists(wrapperPath)) {
    return check('warn', `missing outbound Discord MCP wrapper at ${wrapperPath}`);
  }

  return check('ok', `discord-${agent} MCP configured`);
}

function sharedDiscordBridgeOutboundCheck(agent: string, contentRoot: string): HealthCheck {
  const socketPath = process.env.DISCORD_BRIDGE_SOCKET_PATH ?? '/tmp/agent-discord-bridge.sock';
  if (fileExists(socketPath)) return check('ok', `shared Discord bridge socket exists at ${socketPath}`);

  const defaultConfigPath = path.join(contentRoot, 'bridge', 'discord.json');
  if (bridgeConfigContainsAgent(defaultConfigPath, agent)) {
    return check('warn', `shared bridge config includes ${agent}, but socket missing at ${socketPath}`);
  }

  return check('warn', `shared Discord bridge socket missing at ${socketPath}`);
}

function discordOutboundMcpCheck(agent: string, runtime: string | null, agentsRoot: string, codexConfigPath: string, contentRoot: string, hasDiscordConfig: boolean): HealthCheck {
  if (!hasDiscordConfig) return check('ok', 'no Discord channels configured');
  if (runtime === 'codex') {
    const directMcp = codexDiscordMcpCheck(agent, agentsRoot, codexConfigPath);
    if (directMcp.status === 'ok') return directMcp;

    // Codex can send through the shared bridge CLI even when no per-agent MCP
    // tool is projected. Treat that supported path as healthy rather than
    // reporting the agent unreachable solely because the optional direct MCP is absent.
    const sharedBridge = sharedDiscordBridgeOutboundCheck(agent, contentRoot);
    return sharedBridge.status === 'ok'
      ? check('ok', `shared bridge outbound available (${directMcp.detail})`)
      : directMcp;
  }
  if (runtime === 'claude') return sharedDiscordBridgeOutboundCheck(agent, contentRoot);
  return check('error', `unsupported runtime for outbound Discord MCP: ${runtime ?? 'unknown'}`);
}

function skillSnapshotCheck(agent: string, agentsRoot: string): HealthCheck {
  const snapshot = buildSkillSnapshot({ agentKey: agent, agentsRoot });
  const names = snapshot.skills.map((skill) => skill.name);
  if (snapshot.skills.length === 0) return check('error', 'no central or agent skills projected');
  if (!names.includes('runtime-canary')) return check('error', `runtime-canary skill missing from snapshot ${snapshot.version}`);
  return check('ok', `${snapshot.skills.length} skill(s), version=${snapshot.version}`);
}

function preSessionContextCheck(agent: string, contentRoot: string): HealthCheck {
  const ctx = readPreSessionContextRecord(contentRoot, agent);
  if (!ctx) return check('warn', 'no startup context record — agent may have started cold (no SOUL.md and no OB1 memory at last launch)');
  const { hasSoul, hasMemory, runtime, generatedAt } = ctx;
  if (hasSoul && hasMemory) return check('ok', `soul=true memory=true runtime=${runtime} at ${generatedAt}`);
  if (!hasSoul && !hasMemory) return check('warn', `cold start: soul=false memory=false runtime=${runtime} at ${generatedAt}`);
  if (!hasSoul) return check('warn', `no SOUL.md at last start: soul=false memory=true runtime=${runtime} at ${generatedAt}`);
  return check('warn', `no OB1 memory at last start: soul=true memory=false runtime=${runtime} at ${generatedAt}`);
}

function tmuxSessionExists(session: string): boolean {
  try {
    execFileSync('tmux', ['has-session', '-t', session], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function bridgeConfigContainsAgent(configPath: string, agent: string): boolean {
  const config = readJsonFile<{ bindings?: Array<{ name?: string; subscriptions?: Array<{ agentKey?: string }> }>; subscriptions?: Array<{ agentKey?: string }> }>(configPath);
  if (!config) return false;
  if (config.bindings?.some((binding) => binding.name === agent || binding.subscriptions?.some((sub) => sub.agentKey === agent))) {
    return true;
  }
  return config.subscriptions?.some((sub) => sub.agentKey === agent) ?? false;
}

function codexInboundBridgeCheck(agent: string, contentRoot: string): HealthCheck {
  const defaultConfigPath = path.join(contentRoot, 'bridge', 'discord.json');
  if (bridgeConfigContainsAgent(defaultConfigPath, agent)) {
    return check('ok', `shared bridge config includes ${agent}`);
  }
  const inboxPath = path.join(contentRoot, 'bridge', 'inbox', `${agent}.jsonl`);
  if (fileExists(inboxPath)) {
    return check('ok', `runtime inbox exists at ${inboxPath}`);
  }
  if (tmuxSessionExists(`${agent}-discord-bridge`)) {
    return check('ok', `tmux bridge session ${agent}-discord-bridge is running`);
  }
  return check('warn', `no shared bridge binding, runtime inbox, or ${agent}-discord-bridge tmux session found`);
}

function discordInboxDeliveryCheck(agent: string, contentRoot: string, now: Date, hasDiscordConfig: boolean): HealthCheck {
  if (!hasDiscordConfig) return check('ok', 'no Discord channels configured');
  const pending = readPendingInboxEntries(contentRoot, agent);
  if (pending.length === 0) return check('ok', '0 pending Discord inbox entries');

  const oldest = pending
    .map((entry) => entry.timestamp)
    .filter((timestamp): timestamp is string => typeof timestamp === 'string' && timestamp.length > 0)
    .sort()[0];
  const age = oldest ? minutesBetween(now, oldest) : undefined;
  const ageDetail = oldest && age !== undefined ? `; oldest ${oldest} (${age}m)` : '';
  const status = age !== undefined && age >= 5 ? 'error' : 'warn';
  return check(status, `${pending.length} pending Discord inbox entries after cursor${ageDetail}`);
}

function worstStatus(checks: HealthCheck[]): HealthStatus {
  if (checks.some((item) => item.status === 'error')) return 'error';
  if (checks.some((item) => item.status === 'warn')) return 'warn';
  if (checks.some((item) => item.status === 'unknown')) return 'unknown';
  return 'ok';
}

function evaluateMigrationReadiness(agent: AgentRuntimeHealth): HealthCheck {
  const blockers: string[] = [];
  const requiredChecks: Array<[string, HealthCheck]> = [
    ['launcher', agent.runtimeLaunchConfig],
    ['runtime', agent.runtimeType],
    ['discord', agent.discordBridgeConfig],
    ['codex-in', agent.codexInboundBridge],
    ['delivery', agent.discordInboxDelivery],
    ['discord-out', agent.discordOutboundMcp],
    ['ob1-key', agent.openBrainMemoryKey],
    ['capture', agent.lastOpenBrainCapture],
    ['search', agent.lastOpenBrainSearch],
    ['mail', agent.agentMail],
    ['skills', agent.skillSnapshot],
  ];

  for (const [name, health] of requiredChecks) {
    if (health.status !== 'ok') {
      blockers.push(`${name}=${health.status}`);
    }
  }

  return blockers.length === 0
    ? check('ok', 'all migration gates green')
    : check('error', `migration blockers: ${blockers.join(', ')}`);
}

function resolveAgents(options: RuntimeHealthOptions): string[] {
  if (options.agents?.length) return options.agents;
  const agentsRoot = options.agentsRoot ?? DEFAULT_AGENTS_ROOT;
  try {
    return fs.readdirSync(agentsRoot)
      .filter((name) => fileExists(path.join(agentsRoot, name, 'launch.sh')))
      .sort();
  } catch {
    return [];
  }
}

export function loadSchedulerValidJobTypes(schedulerRoot = DEFAULT_SCHEDULER_ROOT): string[] {
  const parsed = readJsonFile<{ validTypes?: unknown[] }>(path.join(schedulerRoot, 'job-types.json'));
  return parsed?.validTypes?.filter((item): item is string => typeof item === 'string') ?? [];
}

function loadSchedulerJobs(schedulerRoot: string): SchedulerJob[] {
  const parsed = readJsonFile<{ jobs?: SchedulerJob[] }>(path.join(schedulerRoot, 'jobs.json'));
  return parsed?.jobs ?? [];
}

// dc-20261207-001. When a job's cron is edited, `lastOccurrenceBefore` evaluates the NEW
// cron and can return an occurrence from before the edit existed, which the job could never
// have run: hank re-anchored fd77a3c1 from `10 9 12 9 *` to `10 9 6 12 *` at 19:36Z on
// 2026-12-07 and the next pass flagged the 12-06 occurrence, and would have for a year.
//
// The question is "which cron was IN FORCE at the occurrence, and did it require it?". The
// scheduler record carries no history, so it comes from the CAS writer's before-images: each
// is jobs.json as it stood just before a write. The OLDEST image stamped after the occurrence
// shows the state just before the first write after it -- the state in force at it. No such
// image means no write since, so the live cron was in force and required it.
//
// Asking about the occurrence's own time, not the latest edit, is what closes both Codex
// findings on PR #57: an edit that KEEPS the occurrence (an equivalent rewrite, daily ->
// weekdays on a weekday, an annual job re-timed but not re-dated), and a cron changed and
// then REVERTED after a miss. Either one, judged by the latest edit alone, would hide a real
// miss -- for an annual job until the following year.
//
// Every failure (no dir, pruned images, the deciding image unreadable or without the job, an
// edit that bypassed the CAS writer, an unparseable cron) returns "required", which leaves
// today's warning in place: lookup failures fail toward noise, never toward silence.
// ONE CASE DOES FAIL TOWARD SILENCE (isla, PR #57 review): a real miss under the old cron at
// a time the new cron does not share. Daily 09:00 missed, moved to 09:05 at noon: today's
// 09:05 was not required by the 09:00 cron in force at it, so it is excused, and the 09:00
// miss is never asked about. It costs one cycle -- the next occurrence is checked normally.
// TWO MORE CASES FAIL TOWARD SILENCE, both outside the CAS writer's view (isla, PR #57):
// (1) a raw, non-CAS cron edit made after the occurrence but before the next CAS write is
//     captured by that write's image as if it had been in force at the occurrence; if the
//     raw-edited cron does not match it, a real miss is excused. (A raw edit with NO later
//     CAS write leaves the live cron in force, which required the occurrence: that one flags.)
// (2) before-image retention is unknown. If images are pruned, the oldest SURVIVING image
//     after the occurrence may postdate an edit that can no longer be seen, with the same
//     effect as (1).
const CAS_BEFORE_IMAGE = /^jobs\.json\.(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z\.[0-9a-f]+\.before$/;
// Before-images are write-once, so a parse is cached by path for the process lifetime.
const beforeImageCrons = new Map<string, Map<string, string> | null>();

function beforeImageCronsFor(file: string): Map<string, string> | null {
  if (beforeImageCrons.has(file)) return beforeImageCrons.get(file)!;
  let crons: Map<string, string> | null = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { jobs?: Array<{ id?: unknown; cron?: unknown }> };
    if (Array.isArray(parsed.jobs)) {
      crons = new Map();
      for (const j of parsed.jobs) {
        if (typeof j?.id === 'string' && typeof j.cron === 'string') crons.set(j.id, j.cron);
      }
    }
  } catch {
    crons = null;
  }
  beforeImageCrons.set(file, crons);
  return crons;
}

/**
 * The cron in force for `jobId` at `at`, per the before-images; `liveCron` when no write
 * has happened since; null when the deciding image cannot answer (treat as required).
 */
export function cronInForceAt(schedulerRoot: string, jobId: string, liveCron: string, at: Date): string | null {
  let names: string[];
  try {
    names = fs.readdirSync(path.join(schedulerRoot, 'cas-before-images'));
  } catch {
    return null;
  }
  let oldest: string | undefined;
  for (const name of names) {
    const m = CAS_BEFORE_IMAGE.exec(name);
    if (!m) continue;
    const ms = Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`);
    if (!Number.isFinite(ms) || ms <= at.getTime()) continue;
    if (oldest === undefined || name < oldest) oldest = name;
  }
  if (oldest === undefined) return liveCron;
  const crons = beforeImageCronsFor(path.join(schedulerRoot, 'cas-before-images', oldest));
  return crons?.get(jobId) ?? null;
}

// Was `due` required by the cron in force at it? Unknown or unparseable counts as required.
function occurrenceWasRequired(schedulerRoot: string, jobId: string, liveCron: string, due: Date): boolean {
  const cron = cronInForceAt(schedulerRoot, jobId, liveCron, due);
  if (cron === null) return true;
  try {
    return cronMatches(parseCron(cron), due);
  } catch {
    return true;
  }
}

/**
 * Newest COMPLETION evidence for a job, or undefined.
 *
 * dc-20260923-004. This read `.log` only. The scheduler stopped writing per-job `.log`
 * around the June/July 2026 artifact cutover -- newest per-job `.log` on disk is
 * 2026-06-07, while `.run-result.json` runs to today -- so for three and a half months the
 * check could not see a fresh artifact for ANY job. All 63 enabled recurring jobs were
 * flagged, every day, which is zero true negatives: a job that genuinely stopped was
 * formally indistinguishable from the 62 that hadn't.
 *
 * `.prompt.txt` and `.system.txt` are EXCLUDED deliberately. Both are written BEFORE spawn,
 * so counting them would report a job healthy because it was ATTEMPTED -- a check passing
 * because its input arrived, which is the exact defect class this row exists for. Only
 * `persistRunResult` (scheduler-firing.ts) writes `.run-result.json`, and it writes on
 * child close for success, failure and timeout. (Eli's correction; I had listed all three
 * extensions together in my own report.)
 *
 * Legacy `.log` stays readable through the migration but cannot outrank current evidence:
 * newest accepted artifact wins, whichever format it is.
 */
function latestCompletionMtimeForJob(logsDir: string, jobId: string): string | undefined {
  try {
    const prefix = `${jobId}-`;
    const files = fs.readdirSync(logsDir).filter((name) => name.startsWith(prefix)
      && (name.endsWith('.run-result.json') || name.endsWith('.log')));
    let latest: string | undefined;
    for (const file of files) {
      const mtime = fileMtimeIso(path.join(logsDir, file));
      if (mtime && (!latest || mtime > latest)) latest = mtime;
    }
    return latest;
  } catch {
    return undefined;
  }
}

/**
 * Job ids that have EVER fired, from the scheduler's own `.fired-keys` ledger, or `null`
 * when it cannot be read.
 *
 * `null` is not an empty set. An unreadable ledger means every one-shot would classify as
 * "never fired" -- the most severe state -- so the distinction has to survive to the caller.
 */
/**
 * The firing ledger, parsed ONCE. Both readers below take it.
 *
 * They used to read the file independently -- firedJobIds once per pass and firedAtForJob
 * once per stale job -- which is 6.3MB and 35,001 entries re-parsed per job, and worse, two
 * independent reads of a file that is APPENDED ON EVERY FIRE. That window is what made
 * "in the fired set but carrying no firedAt" reachable at all, which is the state isla's
 * follow-up nit is about. One parse removes the window rather than handling it.
 */
function readFiredLedger(schedulerRoot: string): Array<{ key?: unknown; firedAt?: unknown }> | null {
  const parsed = readJsonFile<Array<{ key?: unknown; firedAt?: unknown }>>(
    path.join(schedulerRoot, '.fired-keys'));
  return Array.isArray(parsed) ? parsed : null;
}

function firedJobIds(parsed: Array<{ key?: unknown }> | null): Set<string> | null {
  if (parsed === null) return null;
  const ids = new Set<string>();
  for (const entry of parsed) {
    const key = typeof entry?.key === 'string' ? entry.key : '';
    // Keys are `<jobId>:<schedule>`; the schedule half is not an id and must not be matched.
    const id = key.includes(':') ? key.slice(0, key.indexOf(':')) : key;
    if (id) ids.add(id);
  }
  return ids;
}

function firedAtForJob(
  parsed: Array<{ key?: unknown; firedAt?: unknown }> | null,
  jobId: string,
): string | undefined {
  if (parsed === null) return undefined;
  let latest: string | undefined;
  for (const entry of parsed) {
    const key = typeof entry?.key === 'string' ? entry.key : '';
    const id = key.includes(':') ? key.slice(0, key.indexOf(':')) : key;
    if (id !== jobId) continue;
    const firedAt = typeof entry?.firedAt === 'string' ? entry.firedAt : undefined;
    if (firedAt && (!latest || firedAt > latest)) latest = firedAt;
  }
  return latest;
}

/**
 * FIVE STATES, because a one-shot still sitting in jobs.json past its fireAt means five
 * different things and the original check reported them identically as
 * `error: N one-shot job(s) are past fireAt by >5min` -- which reads as IT DID NOT RUN.
 *
 *   never_fired            the job did NOT run. ERROR -- run or re-date it.
 *   fired_no_result        it fired and NO completion record exists past its own watchdog
 *                          window. ERROR. The run DIED -- daemon crash, restart, SIGKILL --
 *                          none of which reach persistRunResult. The work may not have
 *                          happened, so the action is "check whether it did, then run or
 *                          re-date", NOT "remove the record".
 *   fired_run_in_progress  fired, no result yet, and STILL INSIDE its watchdog window.
 *                          Not a finding; nothing is wrong and nothing is owed.
 *   fired_not_removed      it ran to completion and the record was not removed. WARN --
 *                          remove the record, do NOT re-run it.
 *   unknown                the firing ledger could not be read. The checker's own limit,
 *                          reported as itself; it must NEVER fold into ok.
 *
 * WHY fired_no_result IS A SEPARATE STATE AND NOT A LONG in_progress (isla, reviewing #37):
 * my first version returned in_progress whenever a firedAt had no result, FOR ANY AMOUNT OF
 * TIME, and the caller filtered in_progress out entirely. So a run that died without writing
 * `.run-result.json` reported as in progress FOREVER, which means SILENT. That is a true
 * positive -- it fired, never finished, the record is still there -- suppressed into `ok`:
 * the c7a7e039 shape one step earlier in the run, reintroduced by the fix for c7a7e039. And
 * my own fixture asserted it: `still-running` had fired 72h earlier against a 300s watchdog
 * and the test expected `ok`. A fixture that pins the hole as correct behaviour is worse
 * than no fixture.
 *
 * AND IT MUST NOT FALL INTO fired_not_removed, whose message is "the job ran; do not re-run
 * it". For a run that died that instruction is actively wrong -- the work may not have
 * happened at all.
 *
 * THE BOUND IS THE JOB'S OWN WATCHDOG, not a number I picked: timeoutSeconds, defaulting to
 * the scheduler's own DEFAULT_TIMEOUT_SECONDS = 300 (scheduler-firing.ts:250, applied :1164),
 * plus a grace for the SIGKILL and the result write. Past that, a run cannot legitimately
 * still be going.
 *
 * WHY `.fired-keys` IS A RECLASSIFIER AND NOT A GATE: suppressing a finding because the job
 * appears in `.fired-keys` would have hidden c7a7e039, which fired, TIMED OUT (exit 143), had
 * its failure notification fail, and left its record behind. Firing is not success; it only
 * tells you which of the findings this is.
 *
 * MEASURED on the live scheduler 2026-10-24: of 14 enabled once-jobs exactly ONE was stale --
 * `eli-dc-20261018-001-restart`, fired 5.6 days earlier WITH a completion artifact, i.e.
 * fired_not_removed -- and the binary check called it "past fireAt by >5min", which reads as
 * IT DID NOT RUN. Precisely backwards: it sends someone to re-run a job that already ran.
 *
 * NOTE never_fired and fired_no_result both have ZERO live instances, so the fixtures are the
 * only instrument that can exercise the severe arms. A check validated against only the
 * current environment is a constant.
 */
/** Grace past the watchdog for the SIGKILL and the result write. Generous on purpose: the
 *  distinction this draws is minutes vs days, and erring long only delays a finding. */
const ONE_SHOT_RESULT_GRACE_MS = 5 * 60_000;
const DEFAULT_ONE_SHOT_TIMEOUT_SECONDS = 300;   // scheduler-firing.ts:250

function classifyOneShot(input: {
  jobId: string;
  fired: Set<string> | null;
  firedAt?: string;
  lastRunResultAt?: string;
  timeoutSeconds?: number;
  now: Date;
}): 'never_fired' | 'fired_no_result' | 'fired_run_in_progress' | 'fired_not_removed' | 'unknown' {
  if (input.fired === null) return 'unknown';
  if (!input.fired.has(input.jobId)) return 'never_fired';
  if (input.lastRunResultAt && input.firedAt && input.lastRunResultAt >= input.firedAt) {
    return 'fired_not_removed';
  }
  // ISLA'S FOLLOW-UP NIT ON PR #37. This returned `fired_not_removed`, whose instruction is
  // "the job ran; do not re-run it" -- asserted with NO EVIDENCE THE RUN FINISHED. Being in
  // the fired set says it STARTED; without a firedAt there is nothing to bound against and
  // no result to confirm completion, so the honest answer is `unknown`.
  //
  // THIRD INSTANCE OF ONE SHAPE IN THIS FUNCTION: the died-run case and this one both fell
  // into the "don't re-run" arm on absent evidence. `fired_not_removed` is the only state
  // here that tells a human to STOP, so every fallthrough into it is a claim, and absence
  // must never be the thing that makes it.
  //
  // Unreachable against today's ledger -- 35,001 entries, zero missing firedAt, verified --
  // and reachable the moment a firedAt arrives as a number, a null, or after a rotation.
  if (!input.firedAt) return 'unknown';
  const firedMs = Date.parse(input.firedAt);
  if (Number.isNaN(firedMs)) return 'unknown';      // unparseable: say so, never guess
  const bound = firedMs
    + (input.timeoutSeconds ?? DEFAULT_ONE_SHOT_TIMEOUT_SECONDS) * 1000
    + ONE_SHOT_RESULT_GRACE_MS;
  return input.now.getTime() < bound ? 'fired_run_in_progress' : 'fired_no_result';
}

/**
 * Completion evidence for a ONE-SHOT: `.run-result.json` only.
 *
 * Deliberately NOT latestCompletionMtimeForJob, which also accepts `<id>-*.log`. A `.log` is
 * written DURING a run, so it is not completion evidence -- treating it as such would mark a
 * job complete while it is still going (isla, reviewing PR #37). That helper is shared with
 * staleRecurring, where legacy `.log` files are deliberately still read, so narrowing it
 * there would change a different check's behaviour. Narrow read here instead.
 */
function latestRunResultMtimeForJob(logsDir: string, jobId: string): string | undefined {
  try {
    const prefix = `${jobId}-`;
    const files = fs.readdirSync(logsDir)
      .filter((name) => name.startsWith(prefix) && name.endsWith('.run-result.json'));
    let latest: string | undefined;
    for (const file of files) {
      const mtime = fileMtimeIso(path.join(logsDir, file));
      if (mtime && (!latest || mtime > latest)) latest = mtime;
    }
    return latest;
  } catch {
    return undefined;
  }
}

function oneShotDetail(
  entries: Array<{ id: string; label: string; fireAt: string; staleMinutes: number; firedAt?: string }>,
): string {
  return entries
    .map((j) => `${j.id} (${j.label}, fireAt ${j.fireAt}, ${Math.round(j.staleMinutes / 1440)}d late`
      + `${j.firedAt ? `, fired ${j.firedAt}` : ''})`)
    .join('; ');
}

function isOpenPrDigestJob(job: SchedulerJob): boolean {
  const haystack = `${job.id ?? ''} ${job.label ?? ''} ${job.command ?? ''} ${job.prompt ?? ''}`.toLowerCase();
  return haystack.includes('open-pr-digest');
}

function openPrDigestStatusCheck(jobs: SchedulerJob[], statusPath: string, now: Date): HealthCheck {
  if (!jobs.some(isOpenPrDigestJob)) return check('ok', 'open-PR digest job not configured');

  const status = readJsonFile<OpenPrDigestRunStatus>(statusPath);
  if (!status) return check('warn', `open-PR digest status missing at ${statusPath}`);
  if (!status.runAtIso) return check('warn', `open-PR digest status missing runAtIso at ${statusPath}`);

  const ageMinutes = minutesBetween(now, status.runAtIso);
  if (ageMinutes > 30 * 60) {
    return check('warn', `open-PR digest last ran ${status.runAtIso} (${ageMinutes}m ago)`);
  }

  if (status.status === 'ok' && status.deliveryOk === true) {
    return check('ok', `open-PR digest ok at ${status.runAtIso}; ${status.digestChars ?? 0} chars; message ${status.deliveryMessageId ?? 'unknown'}`);
  }

  const reason = status.reason ?? 'unknown';
  const detail = `open-PR digest ${status.status ?? 'unknown'} at ${status.runAtIso}; reason=${reason}; sweepExit=${status.sweepExitCode ?? 'unknown'}; deliveryOk=${status.deliveryOk}`;
  return check(reason === 'delivery_failed' ? 'error' : 'warn', detail);
}

// Aligned ticks (agent-supervisor #25) land a fixed ~1s past each minute boundary, so phase
// is now a CONSTANT, not a number that grows with uptime. A phase far from the offset means an
// event-loop stall or a clock jump -- rarer and more serious than the weekly drift it replaced.
// The supervisor writes it into the heartbeat every tick; this is the reader (dc-20260914-001).
const TICK_PHASE_WARN_MS = 5_000;
const TICK_PHASE_ERROR_MS = 15_000;

function schedulerTickPhaseCheck(schedulerRoot: string, now: Date): HealthCheck {
  const heartbeat = readJsonFile<{ lastTickAt?: string; phaseMs?: number; tickMs?: number }>(
    path.join(schedulerRoot, '.scheduler-heartbeat'),
  );
  if (!heartbeat) return check('unknown', 'scheduler tick phase unknown - no heartbeat file to read');
  if (typeof heartbeat.phaseMs !== 'number' || !Number.isFinite(heartbeat.phaseMs)) {
    // An older supervisor writes a heartbeat without a phase. Unknown, never ok: "no phase
    // reported" and "phase is fine" must not look the same.
    return check('unknown', `scheduler heartbeat has no usable phaseMs (got ${JSON.stringify(heartbeat.phaseMs)})`);
  }
  const phaseMs = heartbeat.phaseMs;
  const lastTickMs = heartbeat.lastTickAt ? new Date(heartbeat.lastTickAt).getTime() : Number.NaN;
  // A phase read from a heartbeat nobody has updated describes the past, not now. The
  // staleness itself is schedulerHeartbeatCheck's finding; here it only disqualifies the value.
  //
  // Scaled to the tick, not a bare constant: at a 60s tick the floor is 5 ticks of margin, but
  // a fixed 5 minutes against a tick raised past 5 minutes would make this check PERMANENTLY
  // unknown with nothing saying why -- a config-coupled dead check, the same family as the
  // heartbeat nobody wrote. (Isla, review of #29.)
  const tickMs = typeof heartbeat.tickMs === 'number' && Number.isFinite(heartbeat.tickMs) ? heartbeat.tickMs : 0;
  const staleAfterMs = Math.max(5 * 60_000, 5 * tickMs);
  if (Number.isFinite(lastTickMs) && now.getTime() - lastTickMs > staleAfterMs) {
    return check('unknown', `scheduler tick phase ${phaseMs}ms is from a stale heartbeat (${Math.round((now.getTime() - lastTickMs) / 1000)}s old) - not current`);
  }
  const detail = `scheduler tick phase ${phaseMs}ms of a ${heartbeat.tickMs ?? '?'}ms tick`;
  if (phaseMs > TICK_PHASE_ERROR_MS) {
    return check('error', `${detail} - ticks are landing far from the boundary; event-loop stall or clock jump, NOT a restart-timing problem`);
  }
  if (phaseMs > TICK_PHASE_WARN_MS) {
    return check('warn', `${detail} - above the ${TICK_PHASE_WARN_MS}ms alignment threshold; expected ~1s`);
  }
  return check('ok', detail);
}

function schedulerHeartbeatCheck(schedulerRoot: string, now: Date): HealthCheck {
  const heartbeatPath = path.join(schedulerRoot, '.scheduler-heartbeat');
  const heartbeat = readJsonFile<{ lastTickAt?: string; tickCount?: number }>(heartbeatPath);
  if (!heartbeat?.lastTickAt) {
    return check('warn', 'scheduler heartbeat missing - daemon may not have ticked yet or file is unreadable');
  }

  const lastTickMs = new Date(heartbeat.lastTickAt).getTime();
  if (!Number.isFinite(lastTickMs)) {
    return check('warn', `scheduler heartbeat invalid lastTickAt=${heartbeat.lastTickAt}`);
  }

  const staleMs = now.getTime() - lastTickMs;
  const staleSec = Math.round(staleMs / 1000);
  if (staleMs > 5 * 60_000) {
    return check('error', `scheduler heartbeat stale ${staleSec}s - tick() appears to have stopped (tick #${heartbeat.tickCount ?? '?'})`);
  }
  if (staleMs > 2 * 60_000) {
    return check('warn', `scheduler heartbeat stale ${staleSec}s - tick() may be delayed`);
  }
  return check('ok', `scheduler heartbeat fresh (${staleSec}s ago, tick #${heartbeat.tickCount ?? '?'})`);
}

function buildSchedulerHealth(schedulerRoot: string, now: Date, openPrDigestStatusPath: string): SchedulerHealth {
  const jobsFile = path.join(schedulerRoot, 'jobs.json');
  const logsDir = path.join(schedulerRoot, 'logs');
  const notificationDeliveryScan = recentNotificationDeliveryFailures(logsDir, now);
  const notificationDeliveryFailures = notificationDeliveryScan.failures;
  const jobs = loadSchedulerJobs(schedulerRoot).filter((job) => job.enabled !== false);
  const validJobTypes = loadSchedulerValidJobTypes(schedulerRoot);
  const validTypes = new Set(validJobTypes);
  const invalidTypeJobs = jobs
    .filter((job) => !validTypes.has(job.type ?? ''))
    .map((job) => ({
      id: job.id ?? 'unknown',
      label: job.label ?? 'unlabeled',
      type: job.type ?? 'missing',
    }));

  // Read ONCE for the whole pass, not per job: firedAtForJob re-reads the ledger and
  // `.fired-keys` is 33k entries on the live scheduler.
  const firedLedger = readFiredLedger(schedulerRoot);
  const firedIds = firedJobIds(firedLedger);
  const staleOneShotJobs = jobs
    .filter((job) => job.type === 'once' && job.fireAt)
    .map((job) => ({ job, staleMinutes: minutesBetween(now, job.fireAt ?? '') }))
    .filter(({ staleMinutes }) => staleMinutes > 5)
    .map(({ job, staleMinutes }) => {
      const id = job.id ?? 'unknown';
      // `.run-result.json` ONLY -- a `.log` is written during a run, not at its end.
      const lastRunResultAt = latestRunResultMtimeForJob(logsDir, id);
      const firedAt = firedIds?.has(id) ? firedAtForJob(firedLedger, id) : undefined;
      return {
        id,
        label: job.label ?? 'unlabeled',
        fireAt: job.fireAt ?? '',
        staleMinutes,
        classification: classifyOneShot({
          jobId: id, fired: firedIds, firedAt, lastRunResultAt,
          timeoutSeconds: job.timeoutSeconds, now,
        }),
        firedAt,
        lastCompletionAt: lastRunResultAt,
      };
    })
    // A job whose run is still going is NOT a finding -- nothing is wrong and nothing is
    // owed. Filtered here rather than given a severity, because any severity at all puts a
    // correctly-running job in an alert.
    .filter((entry) => entry.classification !== 'fired_run_in_progress');
  const neverFired = staleOneShotJobs.filter((j) => j.classification === 'never_fired');
  const firedNoResult = staleOneShotJobs.filter((j) => j.classification === 'fired_no_result');
  const firedNotRemoved = staleOneShotJobs.filter((j) => j.classification === 'fired_not_removed');
  const unclassifiedOneShots = staleOneShotJobs.filter((j) => j.classification === 'unknown');

  // DUE-NESS, not an estimated period. A recurring job is stale when a SCHEDULED
  // OCCURRENCE has passed beyond the grace with no completion after it.
  //
  // The old rule asked whether the newest artifact was older than 2x an approximated
  // period, which is not a question about the schedule at all. A job that runs 07:00 on
  // 4 June has no "period" to be twice of, and `cronPeriodMs` returned null for it and
  // filed that null AS A FAULT IN THE JOB -- reporting the anniversary of the day Jeremy
  // met Alison as a dead job. 14 of 73 recurring jobs were unevaluable that way, 13 of
  // them Hank's seasonal month-lists, all of whose crons are correct.
  //
  // Un-evaluable is now its own state and NEVER stale. A checker that cannot read an
  // expression is reporting its own limitation; attributing that to the job is the
  // wrong-subject defect, and folding it into `ok` would be the false-clean instead.
  const SCHEDULE_GRACE_MS = 60 * 60_000;
  const unevaluableScheduleJobs: Array<{ id: string; label: string; agent?: string; cron: string; reason: string }> = [];
  const staleRecurringJobs = jobs
    .filter((job) => job.type === 'recurring' && job.cron)
    .flatMap((job) => {
      const base = {
        id: job.id ?? 'unknown',
        label: job.label ?? 'unlabeled',
        agent: job.agent,
        cron: job.cron ?? '',
      };
      let due: Date | null;
      try {
        due = lastOccurrenceBefore(job.cron ?? '', now);
      } catch (error) {
        unevaluableScheduleJobs.push({ ...base, reason: `schedule could not be evaluated: ${(error as Error).message}` });
        return [];
      }
      // No occurrence inside the lookback: nothing was due, so nothing was missed.
      if (!due) return [];
      const dueWithGrace = due.getTime() + SCHEDULE_GRACE_MS;
      if (now.getTime() < dueWithGrace) return [];
      const lastCompletionAt = latestCompletionMtimeForJob(logsDir, job.id ?? '');
      if (lastCompletionAt && new Date(lastCompletionAt).getTime() >= due.getTime()) return [];
      // A job cannot have missed an occurrence that predates its own existence. Confirmed
      // 2026-09-27 across three agents: nova's a3f1c7e2 (created 09-17, cron `17 10 2 * *`,
      // flagged for 09-02), hank's f4ec9b7b and 6e818c2a (created 07-05, cron months 4 and 5).
      // Screen of live jobs: 9 of 14 month-restricted recurring jobs are candidates.
      //
      // ORDER IS LOAD-BEARING. This sits AFTER the grace and completion checks, so the
      // cannot-determine branch is only reached for a job we were otherwise about to flag.
      // A job whose period is shorter than SCHEDULE_GRACE_MS can never be flagged at all,
      // so hoisting this above them would park such jobs in `unknown` for no benefit.
      if (job.created !== undefined) {
        const createdMs = Date.parse(job.created);
        if (!Number.isFinite(createdMs)) {
          unevaluableScheduleJobs.push({
            ...base,
            reason: `would be flagged stale for the ${due.toISOString()} occurrence, but \`created\` is unparseable (${job.created})`,
          });
          return [];
        }
        // Not stale: the occurrence happened before the job existed.
        if (due.getTime() < createdMs) return [];
      } else if (!lastCompletionAt) {
        // No `created` AND no completion artifact ever: nothing available establishes that
        // the job existed at the occurrence, so staleness is genuinely undecidable.
        unevaluableScheduleJobs.push({
          ...base,
          reason: `would be flagged stale for the ${due.toISOString()} occurrence, but the record has no \`created\` timestamp and no completion artifact, so whether the job existed then cannot be determined`,
        });
        return [];
      }
      // Not stale: the cron in force at the occurrence did not require it -- it was edited in
      // afterwards (dc-20261207-001). Looked up only here, on the about-to-flag path, so a
      // normal pass reads no images.
      if (!occurrenceWasRequired(schedulerRoot, job.id ?? '', job.cron ?? '', due)) return [];
      // `created` absent but a completion artifact exists: the artifact PROVES the job
      // existed when it ran, so a phantom pre-creation occurrence is ruled out by evidence
      // rather than by a field. This is why absent-`created` is not blanket-`unknown`:
      // 5 of the 6 live jobs missing the field are long-period and genuinely flaggable,
      // including the newsletter assembly catch-up and the dated-commitment overdue check.
      // Blanket-`unknown` would have traded a false positive for a blind spot on those.
      const staleMs = now.getTime() - due.getTime();
      return [{
        ...base,
        lastLogAt: lastCompletionAt,
        staleHours: Math.round(staleMs / 36_000) / 100,
        reason: lastCompletionAt
          ? `no completion since the ${due.toISOString()} occurrence`
          : `no completion evidence, and the ${due.toISOString()} occurrence has passed`,
      }];
    });

  return {
    jobsFile,
    validJobTypes,
    jobCount: jobs.length,
    invalidTypeJobs,
    staleOneShotJobs,
    staleRecurringJobs,
    unevaluableScheduleJobs,
    notificationDeliveryFailures,
    checks: {
      jobTypes: validJobTypes.length === 0
        ? check('error', 'scheduler job-types contract is missing or empty')
        : invalidTypeJobs.length === 0
        ? check('ok', `all ${jobs.length} enabled jobs use valid types`)
        : check('error', `${invalidTypeJobs.length} job(s) use invalid type`),
      // Itemized because the bare count was unactionable AND misleading: it read
      // "3 one-shot job(s)" for weeks, so nobody could clear them, and when isla
      // enumerated independently she got 4 (she had not filtered `enabled`, picking up a
      // deliberately-disabled verifier) and reasonably concluded the count was broken.
      // An opaque correct answer invites someone to prove it wrong.
      //
      // TRI-STATE (dc-20261009-004). The severities are ordered by WHAT A HUMAN MUST DO:
      // never_fired means work did not happen (error); fired_not_removed means it happened
      // and a record is stale (warn -- real, but nothing is owed); unknown means the ledger
      // was unreadable and is reported as itself. Reporting the most severe state present,
      // never an aggregate, so one missed one-shot cannot be averaged away by nine stale
      // records.
      staleOneShots: staleOneShotJobs.length === 0
        ? check('ok', 'no stale one-shot jobs')
        : renderStaleOneShots({
            all: staleOneShotJobs, neverFired, firedNoResult, firedNotRemoved,
            unclassified: unclassifiedOneShots,
          }),
      scheduleEvaluable: unevaluableScheduleJobs.length === 0
        ? check('ok', `all ${jobs.filter((j) => j.type === 'recurring' && j.cron).length} recurring schedules evaluable`)
        // `unknown`, never `warn`: this is the checker's limit, not a fault in the jobs.
        : check('unknown', `${unevaluableScheduleJobs.length} recurring schedule(s) could not be evaluated`),
      notificationDelivery: notificationDeliveryScan.scanError
        ? check('unknown', notificationDeliveryScan.scanError)
        : notificationDeliveryFailures.length === 0
        ? check('ok', 'no notification-delivery failure artifact in the last 36h')
        : check('error', `${notificationDeliveryFailures.length} notification-delivery failure(s) in the last 36h; newest ${notificationDeliveryFailures.at(-1)?.jobId}: ${notificationDeliveryFailures.at(-1)?.reason}`),
      staleRecurring: staleRecurringJobs.length === 0
        ? check('ok', 'no recurring job has missed a scheduled occurrence')
        : check('warn', `${staleRecurringJobs.length} recurring job(s) have missed a scheduled occurrence`),
      schedulerHeartbeat: schedulerHeartbeatCheck(schedulerRoot, now),
      schedulerTickPhase: schedulerTickPhaseCheck(schedulerRoot, now),
      openPrDigest: openPrDigestStatusCheck(jobs, openPrDigestStatusPath, now),
    },
  };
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

async function fetchOpenBrainRows(): Promise<ThoughtRow[]> {
  const envPath = process.env.OPEN_BRAIN_ENV_PATH ?? DEFAULT_OPEN_BRAIN_ENV_PATH;
  const env = parseEnvFile(fs.readFileSync(envPath, 'utf8'));
  const projectUrl = env.SUPABASE_PROJECT_URL;
  const secretKey = env.SUPABASE_SECRET_KEY;
  if (!projectUrl || !secretKey) throw new Error(`Missing SUPABASE_PROJECT_URL or SUPABASE_SECRET_KEY in ${envPath}`);

  const url = new URL('/rest/v1/thoughts', projectUrl);
  url.searchParams.set('select', 'created_at,metadata');
  url.searchParams.set('order', 'created_at.desc');
  url.searchParams.set('limit', '2000');
  const response = await fetch(url, {
    headers: {
      apikey: secretKey,
      Authorization: `Bearer ${secretKey}`,
    },
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`Open Brain health query failed: ${response.status} ${body}`);
  return JSON.parse(body) as ThoughtRow[];
}

function agentForRow(row: ThoughtRow): string {
  return row.metadata?.owner_agent ?? row.metadata?.agent_id ?? 'unknown';
}

function unresolvedRawCapture(row: ThoughtRow): boolean {
  return row.metadata?.scope === 'raw_capture' && !row.metadata.grooming_status;
}

export async function probeOpenBrainSearch(agent: string, timeoutMs: number): Promise<HealthCheck> {
  const config = resolveOpenBrainRuntimeConfig(agent);
  if (!config) return check('unknown', 'OB1 runtime config missing; search not attempted');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(config.endpointUrl, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        ...(config.mcpAccessKey ? { 'x-brain-key': config.mcpAccessKey } : {}),
        'x-agent-memory-key': config.agentMemoryKey,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: `runtime-health-${agent}-${Date.now()}`,
        method: 'tools/call',
        params: {
          name: 'search_agent_memory',
          arguments: {
            agent_key: config.agentMemoryKey,
            agent_id: config.agentId,
            query: `${agent} runtime health probe`,
            limit: 1,
            threshold: 0.1,
          },
        },
      }),
    });
    if (!response.ok) {
      const body = await response.text();
      return check('error', `search probe failed: ${response.status} ${body}`);
    }
    const body = await response.text();
    if (body.includes('"isError":true')) {
      return check('error', `search probe returned MCP error: ${body.slice(0, 500)}`);
    }
    return check('ok', `search probe succeeded at ${new Date().toISOString()}`);
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      return check('unknown', `search probe timed out after ${timeoutMs}ms`);
    }
    return check('error', `search probe failed: ${String(error)}`);
  } finally {
    clearTimeout(timeout);
  }
}

function buildAgentMailHealth(agentMailDbPath: string, outboxPath: string, agents: string[], now: Date): AgentMailHealth {
  const agentStats: AgentMailHealth['agents'] = {};
  for (const agent of agents) {
    agentStats[agent] = { inboxDepth: 0 };
  }

  try {
    const db = new Database(agentMailDbPath, { readonly: true, fileMustExist: true });
    try {
      const rows = db.prepare(`
        select to_agent as agent, count(*) as inboxDepth, min(created_at) as oldestUnackedAt
        from messages
        where status != 'closed' and acked_at is null
        group by to_agent
      `).all() as Array<{ agent: string; inboxDepth: number; oldestUnackedAt?: string }>;
      for (const row of rows) {
        if (!agentStats[row.agent]) agentStats[row.agent] = { inboxDepth: 0 };
        agentStats[row.agent] = {
          inboxDepth: Number(row.inboxDepth),
          oldestUnackedAt: row.oldestUnackedAt,
          oldestUnackedAgeMinutes: row.oldestUnackedAt ? minutesBetween(now, row.oldestUnackedAt) : undefined,
        };
      }
    } finally {
      db.close();
    }
  } catch {
    for (const agent of agents) {
      agentStats[agent] = { inboxDepth: 0 };
    }
  }

  const outboxMtime = fileMtimeIso(outboxPath);
  return {
    dbPath: agentMailDbPath,
    agents: agentStats,
    outbox: outboxMtime
      ? check('ok', `scheduled Discord outbox last updated ${outboxMtime}`)
      : check('unknown', `scheduled Discord outbox not found at ${outboxPath}`),
  };
}

function buildAgentHealth(
  agent: string,
  agentsRoot: string,
  rows: ThoughtRow[] | null,
  searchCheck: HealthCheck,
  mailStats: AgentMailHealth['agents'][string] | undefined,
  codexConfigPath: string,
  contentRoot: string,
  now: Date,
): AgentRuntimeHealth {
  const agentRoot = path.join(agentsRoot, agent);
  const runtime = readTrimmed(path.join(agentRoot, '.runtime'));
  const discordAccess = path.join(agentRoot, '.claude', 'discord', 'access.json');
  const discordEnv = path.join(agentRoot, '.claude', 'discord', '.env');
  const ob1Env = path.join(agentRoot, '.open-brain', 'memory.env');
  const hasDiscordConfig = fileExists(discordAccess) && fileExists(discordEnv) && hasDiscordChannels(discordAccess);
  const isCodex = runtime === 'codex';
  const agentRows = rows?.filter((row) => agentForRow(row) === agent) ?? [];
  const lastCapture = agentRows[0]?.created_at;
  const queueDepth = agentRows.filter(unresolvedRawCapture).length;
  const oldestUnacked = mailStats?.oldestUnackedAt
    ? `; oldest unacked ${mailStats.oldestUnackedAt} (${mailStats.oldestUnackedAgeMinutes}m)`
    : '';

  return {
    agent,
    runtimeLaunchConfig: runtimeLaunchConfigCheck(agent, agentsRoot),
    runtimeType: runtime
      ? check(runtime === 'claude' || runtime === 'codex' ? 'ok' : 'warn', runtime)
      : check('unknown', '.runtime file missing'),
    discordBridgeConfig: fileExists(discordAccess) && fileExists(discordEnv)
      ? hasDiscordChannels(discordAccess)
        ? check('ok', 'Discord access.json and .env present with allowed channel(s)')
        : check('warn', 'Discord access.json has no allowed channel groups')
      : check('warn', `missing ${fileExists(discordAccess) ? '' : 'access.json '}${fileExists(discordEnv) ? '' : '.env'}`.trim()),
    codexInboundBridge: hasDiscordConfig
      ? codexInboundBridgeCheck(agent, contentRoot)
      : check('ok', 'no Discord channels configured'),
    discordInboxDelivery: discordInboxDeliveryCheck(agent, contentRoot, now, hasDiscordConfig),
    codexOutboundDiscordMcp: isCodex && hasDiscordConfig
      ? discordOutboundMcpCheck(agent, runtime, agentsRoot, codexConfigPath, contentRoot, hasDiscordConfig)
      : check('ok', isCodex ? 'no Discord channels configured' : 'not a Codex runtime'),
    discordOutboundMcp: discordOutboundMcpCheck(agent, runtime, agentsRoot, codexConfigPath, contentRoot, hasDiscordConfig),
    openBrainMemoryKey: fileExists(ob1Env)
      ? check('ok', '.open-brain/memory.env present')
      : check('warn', '.open-brain/memory.env missing'),
    lastOpenBrainCapture: rows === null
      ? check('unknown', 'OB1 capture metadata unavailable')
      : lastCapture
        ? check('ok', lastCapture)
        : check('unknown', 'no capture found in recent OB1 rows'),
    lastOpenBrainSearch: searchCheck,
    groomingQueueDepth: rows === null
      ? check('unknown', 'OB1 grooming queue unavailable')
      : queueDepth === 0
        ? check('ok', '0 unresolved raw_capture rows in recent window')
        : check('warn', `${queueDepth} unresolved raw_capture row(s) in recent window`),
    agentMail: check((mailStats?.inboxDepth ?? 0) > 0 ? 'warn' : 'ok', `${mailStats?.inboxDepth ?? 0} unacked inbox item(s)${oldestUnacked}`),
    skillSnapshot: skillSnapshotCheck(agent, agentsRoot),
    preSessionContext: preSessionContextCheck(agent, contentRoot),
    migrationReadiness: check('unknown', 'pending'),
  };
}

/** Derived, not redeclared: a new classification is added to SchedulerHealth and flows here. */
type StaleOneShotJob = SchedulerHealth['staleOneShotJobs'][number];

// EXHAUSTIVENESS OVER THE CLASSIFICATION UNION. This replaced a ternary chain whose LAST arm
// was a CATCH-ALL `check('warn', ...)`. The filter feeding the partition is a DENYLIST
// (`!== 'fired_run_in_progress'`), so a classification nobody partitioned on passed straight
// through, matched none of the four buckets, and fell to that arm -- rendering
// "0 one-shot job(s) FIRED but the record was not removed ... : " with an EMPTY detail list:
// a zero count, no job named, and the instruction "remove the record, not re-run it" about a
// job that may never have run at all.
//
// Three dated instances of ONE shape in three days, all mine, all a state reaching an arm that
// makes a claim on ABSENT evidence: PR #36 (the withheld path still said "self-healed"), PR #37
// (a died run read as fired_not_removed, i.e. "don't re-run"), PR #38 (absent firedAt, same).
// Each was caught by a reviewer; none by the code. So this is mechanical, not a rule: adding a
// member to the union is a COMPILE ERROR at the `never` assignment below, and if one arrives at
// runtime anyway the answer is `unknown` WITH THE JOBS NAMED -- never fired_not_removed's
// wording, because guarding the type while the runtime path can still say "don't re-run" fixes
// half the bug.
export function renderStaleOneShots(p: {
  all: StaleOneShotJob[];
  neverFired: StaleOneShotJob[];
  firedNoResult: StaleOneShotJob[];
  firedNotRemoved: StaleOneShotJob[];
  unclassified: StaleOneShotJob[];
}): HealthCheck {
  // Severity order preserved exactly as before: the two ERROR states stay named separately
  // because the human action differs, then unknown, then warn.
  if (p.neverFired.length > 0 || p.firedNoResult.length > 0) {
    return check('error',
      [p.neverFired.length > 0
        ? `${p.neverFired.length} one-shot job(s) NEVER FIRED and are past fireAt: ${oneShotDetail(p.neverFired)}`
        : '',
       p.firedNoResult.length > 0
        ? `${p.firedNoResult.length} one-shot job(s) FIRED but have NO completion record past their `
          + `watchdog window -- the run died (crash, restart, or SIGKILL never reaches the result `
          + `write); check whether the work happened, then run or re-date: ${oneShotDetail(p.firedNoResult)}`
        : ''].filter(Boolean).join('; ')
      + (p.firedNotRemoved.length > 0 ? `; plus ${p.firedNotRemoved.length} fired-but-not-removed` : '')
      + (p.unclassified.length > 0 ? `; plus ${p.unclassified.length} unclassifiable` : ''));
  }
  if (p.unclassified.length > 0) {
    return check('unknown', `${p.unclassified.length} one-shot job(s) past fireAt could not be classified `
      + `(firing ledger unreadable or incomplete): ${oneShotDetail(p.unclassified)}`);
  }
  // EXPLICIT ARM, no longer the fallthrough: it fires only when this bucket is non-empty.
  if (p.firedNotRemoved.length > 0) {
    return check('warn', `${p.firedNotRemoved.length} one-shot job(s) FIRED but the record was not removed `
      + `(the job ran; the action is to remove the record, not to re-run it): ${oneShotDetail(p.firedNotRemoved)}`);
  }

  // Non-empty `all` with every arm above declining: the remaining jobs carry a classification
  // no arm handles.
  const unhandled = p.all.filter((j) => {
    const c = j.classification;
    switch (c) {
      case 'never_fired':
      case 'fired_no_result':
      case 'fired_not_removed':
      case 'unknown':
        return false;                 // handled by an arm above
      case 'fired_run_in_progress':
        return false;                 // deliberately silent: nothing is wrong, nothing is owed
      default: {
        const _exhaustive: never = c; // add a union member and tsc fails HERE, naming it
        void _exhaustive;
        return true;
      }
    }
  });
  const reported = unhandled.length ? unhandled : p.all;
  return check('unknown',
    `${reported.length} one-shot job(s) past fireAt carry a classification this check does not `
    + `handle -- report this, do not act on it: ${oneShotDetail(reported)}`);
}

export async function buildRuntimeHealthReport(options: RuntimeHealthOptions = {}): Promise<RuntimeHealthReport> {
  const startedAt = Date.now();
  const now = options.now ?? new Date();
  const agentsRoot = options.agentsRoot ?? DEFAULT_AGENTS_ROOT;
  const schedulerRoot = options.schedulerRoot ?? DEFAULT_SCHEDULER_ROOT;
  const agents = resolveAgents({ ...options, agentsRoot });
  const scheduler = buildSchedulerHealth(
    schedulerRoot,
    now,
    options.openPrDigestStatusPath ?? DEFAULT_OPEN_PR_DIGEST_STATUS_PATH,
  );
  const system: SystemHealth = {
    diskRoot: options.diskCheck ?? diskSpaceCheck(options.diskCheckPath ?? DEFAULT_DISK_CHECK_PATH),
  };
  const agentMail = buildAgentMailHealth(
    options.agentMailDbPath ?? DEFAULT_AGENT_MAIL_DB,
    options.scheduledOutboxPath ?? DEFAULT_SCHEDULED_OUTBOX,
    agents,
    now,
  );

  let rows: ThoughtRow[] | null = null;
  if (options.includeOpenBrainMetadata !== false) {
    try {
      rows = await fetchOpenBrainRows();
    } catch {
      rows = null;
    }
  }

  const includeSearch = options.includeOpenBrainSearch !== false;
  const searchChecks = new Map<string, HealthCheck>();
  await Promise.all(agents.map(async (agent) => {
    searchChecks.set(agent, includeSearch
      ? await probeOpenBrainSearch(agent, options.openBrainSearchTimeoutMs ?? 1000)
      : check('unknown', 'search probe skipped'));
  }));

  const agentHealth = agents.map((agent) => buildAgentHealth(
    agent,
    agentsRoot,
    rows,
    searchChecks.get(agent) ?? check('unknown', 'search probe missing'),
    agentMail.agents[agent],
    options.codexConfigPath ?? DEFAULT_CODEX_CONFIG_PATH,
    options.contentRoot ?? DEFAULT_CONTENT_ROOT,
    now,
  ));
  for (const agent of agentHealth) {
    agent.migrationReadiness = evaluateMigrationReadiness(agent);
  }

  const allChecks = [
    system.diskRoot,
    scheduler.checks.jobTypes,
    scheduler.checks.staleOneShots,
    scheduler.checks.staleRecurring,
    scheduler.checks.schedulerHeartbeat,
    scheduler.checks.schedulerTickPhase,
    scheduler.checks.openPrDigest,
    agentMail.outbox,
    ...agentHealth.flatMap((agent) => [
      agent.runtimeLaunchConfig,
      agent.runtimeType,
      agent.discordBridgeConfig,
      agent.codexInboundBridge,
      agent.discordInboxDelivery,
      agent.codexOutboundDiscordMcp,
      agent.discordOutboundMcp,
      agent.openBrainMemoryKey,
      agent.lastOpenBrainCapture,
      agent.lastOpenBrainSearch,
      agent.groomingQueueDepth,
      agent.agentMail,
      agent.skillSnapshot,
      agent.preSessionContext,
    ]),
  ];
  const status = worstStatus(allChecks);

  return {
    generatedAtIso: now.toISOString(),
    durationMs: Date.now() - startedAt,
    agents: agentHealth,
    system,
    scheduler,
    agentMail,
    summary: check(status, `${allChecks.filter((item) => item.status !== 'ok').length} non-ok check(s)`),
  };
}

export function formatRuntimeHealthSummary(report: RuntimeHealthReport): string {
  const lines = [
    `OB1/runtime health - ${report.generatedAtIso}`,
    `Status: ${report.summary.status.toUpperCase()} (${report.summary.detail})`,
    `Duration: ${report.durationMs}ms`,
    '',
    'Agents:',
  ];

  for (const agent of report.agents) {
    const checks = [
      `launcher=${agent.runtimeLaunchConfig.status}:${agent.runtimeLaunchConfig.detail}`,
      `runtime=${agent.runtimeType.status}:${agent.runtimeType.detail}`,
      `discord=${agent.discordBridgeConfig.status}`,
      `codex-in=${agent.codexInboundBridge.status}:${agent.codexInboundBridge.detail}`,
      `delivery=${agent.discordInboxDelivery.status}:${agent.discordInboxDelivery.detail}`,
      `discord-out=${agent.discordOutboundMcp.status}:${agent.discordOutboundMcp.detail}`,
      `ob1-key=${agent.openBrainMemoryKey.status}`,
      `capture=${agent.lastOpenBrainCapture.status}:${agent.lastOpenBrainCapture.detail}`,
      `search=${agent.lastOpenBrainSearch.status}:${agent.lastOpenBrainSearch.detail}`,
      `grooming=${agent.groomingQueueDepth.status}:${agent.groomingQueueDepth.detail}`,
      `mail=${agent.agentMail.status}:${agent.agentMail.detail}`,
      `skills=${agent.skillSnapshot.status}:${agent.skillSnapshot.detail}`,
      `pre-session=${agent.preSessionContext.status}:${agent.preSessionContext.detail}`,
      `migration=${agent.migrationReadiness.status}:${agent.migrationReadiness.detail}`,
    ];
    lines.push(`- ${agent.agent}: ${checks.join('; ')}`);
  }

  lines.push('');
  lines.push('System:');
  lines.push(`- disk root: ${report.system.diskRoot.status} - ${report.system.diskRoot.detail}`);

  lines.push('');
  lines.push('Scheduler:');
  lines.push(`- jobs: ${report.scheduler.jobCount}`);
  lines.push(`- valid types: ${report.scheduler.validJobTypes.join(', ')}`);
  lines.push(`- type check: ${report.scheduler.checks.jobTypes.status} - ${report.scheduler.checks.jobTypes.detail}`);
  lines.push(`- stale one-shots: ${report.scheduler.checks.staleOneShots.status} - ${report.scheduler.checks.staleOneShots.detail}`);
  lines.push(`- notification delivery: ${report.scheduler.checks.notificationDelivery.status} - ${report.scheduler.checks.notificationDelivery.detail}`);
  lines.push(`- recurring logs: ${report.scheduler.checks.staleRecurring.status} - ${report.scheduler.checks.staleRecurring.detail}`);
  lines.push(`- heartbeat: ${report.scheduler.checks.schedulerHeartbeat.status} - ${report.scheduler.checks.schedulerHeartbeat.detail}`);
  lines.push(`- tick phase: ${report.scheduler.checks.schedulerTickPhase.status} - ${report.scheduler.checks.schedulerTickPhase.detail}`);
  lines.push(`- open-PR digest: ${report.scheduler.checks.openPrDigest.status} - ${report.scheduler.checks.openPrDigest.detail}`);
  for (const job of report.scheduler.invalidTypeJobs.slice(0, 8)) {
    lines.push(`  invalid type: ${job.id} (${job.label}) type=${job.type}`);
  }
  for (const job of report.scheduler.staleOneShotJobs.slice(0, 8)) {
    lines.push(`  stale once: ${job.id} (${job.label}) fireAt=${job.fireAt} stale=${job.staleMinutes}m`);
  }

  lines.push('');
  lines.push(`Agent-mail outbox: ${report.agentMail.outbox.status} - ${report.agentMail.outbox.detail}`);
  return lines.join('\n');
}
