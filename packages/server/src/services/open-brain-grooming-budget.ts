import fs from 'fs';
import { execFile } from 'child_process';
import { callOpenBrainTool, resolveOpenBrainGroomingConfig } from './open-brain-runtime.js';
import type { GroomingDigestState } from './open-brain-grooming-digest.js';
import type { GroomingScheduledResult } from './open-brain-grooming-schedule.js';

const DEFAULT_OPEN_BRAIN_ENV_PATH = '/Volumes/Repo-Drive/src/open-brain/credentials/ob1.env';
const AGENT_MAIL_DIR = '/Volumes/Repo-Drive/agents/SHARED/agent-mail';

/** Kept for search vectors, which use the same key. At zero, meaning-based search stops for every agent. */
export const BUDGET_FLOOR_USD = 0.05;
/** The most one run should cost, so a run that starts above the floor also ends above it. */
export const RUN_RESERVE_USD = 0.02;
const LOW_BUDGET_SHARE = 0.2;
const BAD_RUNS_BEFORE_ALERT = 3;
const VECTORS_NOT_TRIED = 'not tried, to protect the balance';

export interface KeyBudget {
  remaining: number;
  /** null when the key has no monthly limit. */
  limit: number | null;
}

export interface GroomingAlert {
  subject: string;
  body: string;
}

export interface BudgetedGroomingOutcome {
  /** null when the run was skipped. */
  result: GroomingScheduledResult | null;
  classifierFailureCycles: number;
  vectorFailureCycles: number;
  alertsSent: NonNullable<GroomingDigestState['alertsSent']>;
  skipped?: string;
  /** What the vector fill-in did, for the job's output. */
  vectors: string;
  /** True from the third bad run in a row, or when an alert could not be delivered. A skip to save money is not bad. */
  failed: boolean;
}

export interface BudgetedGroomingDependencies {
  /** Adds search vectors to rows saved while the paid service was down. */
  fillVectors: () => Promise<string>;
  readBudget: () => Promise<KeyBudget>;
  groom: () => Promise<GroomingScheduledResult>;
  sendAlert: (alert: GroomingAlert) => Promise<void>;
}

export function openRouterKey(): string {
  const env = fs.readFileSync(process.env.OPEN_BRAIN_ENV_PATH ?? DEFAULT_OPEN_BRAIN_ENV_PATH, 'utf8');
  const key = env.match(/^(?:export )?OPENROUTER_API_KEY=["']?([^"'\s]+)/m)?.[1];
  if (!key) throw new Error('OPENROUTER_API_KEY is missing from the Open Brain env file');
  return key;
}

export async function readOpenRouterBudget(): Promise<KeyBudget> {
  const response = await fetch('https://openrouter.ai/api/v1/key', {
    headers: { Authorization: `Bearer ${openRouterKey()}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`OpenRouter key check failed: ${response.status}`);
  const { data } = await response.json() as { data?: { limit?: number | null; limit_remaining?: number | null } };
  if (data?.limit === null) return { remaining: Infinity, limit: null };
  if (typeof data?.limit !== 'number' || typeof data.limit_remaining !== 'number') {
    throw new Error('OpenRouter key check returned no balance');
  }
  return { remaining: data.limit_remaining, limit: data.limit };
}

export async function fillMissingVectors(): Promise<string> {
  const config = resolveOpenBrainGroomingConfig();
  if (!config) throw new Error('Open Brain grooming-bot config is missing');
  return (await callOpenBrainTool(config, 'fill_missing_embeddings', { agent_id: config.agentId, limit: 100 })).text;
}

/**
 * Every automatic mail of the memory jobs goes out through here. agent-mail refuses text that puts work off or estimates it
 * in hours or days, and these mails repeat facts and errors that can say anything. They promise nothing.
 */
export async function mailGroomingAlert(alert: GroomingAlert): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    execFile('agent-mail', [
      'send', '--from', 'eli', '--to', 'isla', '--type', 'note', '--subject', alert.subject, '--body', alert.body,
      '--waits-on', 'nothing: automatic report, no promise in it',
    ], { env: { AGENT_MAIL_DIR, ...process.env } }, (error, _stdout, stderr) => {
      if (error) reject(new Error(stderr || error.message));
      else resolve();
    });
  });
}

/** null when the fill-in wasn't tried. */
function vectorFillFailed(vectors: string): boolean | null {
  if (vectors === VECTORS_NOT_TRIED) return null;
  try {
    return Boolean((JSON.parse(vectors) as { stopped?: string | null }).stopped);
  } catch {
    return true;
  }
}

function setAsideTotal(vectors: string): number {
  try {
    return Number((JSON.parse(vectors) as { set_aside_total?: number }).set_aside_total) || 0;
  } catch {
    return 0;
  }
}

/** Which model stopped working, when the backup had to answer because the main one is gone. */
function retiredModel(result: GroomingScheduledResult | null): string | undefined {
  for (const { classification } of result?.itemPlans ?? []) {
    const primary = classification.classifier?.primary_failure as { model?: string; error?: string } | undefined;
    if (primary?.model && /\b404\b/.test(primary.error ?? '')) return primary.model;
  }
  return undefined;
}

/** One sorting run that never spends below the floor, and tells Isla once about each problem. */
export async function runBudgetedGrooming(
  state: GroomingDigestState,
  nowIso: string,
  dependencies: BudgetedGroomingDependencies,
): Promise<BudgetedGroomingOutcome> {
  let budget: KeyBudget | null = null;
  let result: GroomingScheduledResult | null = null;
  let skipped: string | undefined;
  let cycles = state.classifierFailureCycles ?? 0;
  let badRun = false;

  try {
    budget = await dependencies.readBudget();
  } catch (error) {
    skipped = `could not read the key balance (${error instanceof Error ? error.message : String(error)})`;
    badRun = true;
  }

  // Before sorting, so finishing earlier saves comes first. Same floor: it must not use up what search needs.
  const vectors = budget && budget.remaining >= BUDGET_FLOOR_USD
    ? await dependencies.fillVectors().catch((error) => `failed (${String(error).slice(0, 200)})`)
    : VECTORS_NOT_TRIED;

  if (budget && budget.remaining < BUDGET_FLOOR_USD + RUN_RESERVE_USD) {
    skipped = `${budget.remaining.toFixed(3)} dollars left on the key; the last ${BUDGET_FLOOR_USD.toFixed(2)} is kept for saving and searching memory`;
  } else if (budget) {
    try {
      result = await dependencies.groom();
      badRun = result.classifierFailureCount > 0;
      if (!badRun) cycles = 0;
    } catch (error) {
      skipped = `sorting stopped with an error (${String(error).slice(0, 300)})`;
      badRun = true;
    }
  }
  if (badRun) cycles += 1;
  const vectorsFailed = vectorFillFailed(vectors);
  const vectorCycles = vectorsFailed === null ? state.vectorFailureCycles ?? 0 : vectorsFailed ? (state.vectorFailureCycles ?? 0) + 1 : 0;

  const alertsSent = { ...state.alertsSent };
  if (cycles === 0) delete alertsSent.failing;
  if (vectorCycles === 0) delete alertsSent.vectors;
  const sortingFailing = badRun && cycles >= BAD_RUNS_BEFORE_ALERT;
  const vectorsFailing = vectorsFailed === true && vectorCycles >= BAD_RUNS_BEFORE_ALERT;
  let failed = sortingFailing || vectorsFailing;
  const alertOnce = async (kind: keyof typeof alertsSent, value: string, alert: GroomingAlert): Promise<void> => {
    if (alertsSent[kind] === value) return;
    try {
      await dependencies.sendAlert(alert);
      alertsSent[kind] = value;
    } catch (error) {
      failed = true;
      process.stderr.write(`[open-brain-grooming] alert not delivered: ${String(error)}\n`);
    }
  };

  if (sortingFailing) {
    await alertOnce('failing', 'yes', {
      subject: 'Memory sorter: three bad runs in a row',
      body: `The hourly memory sorter has had ${cycles} bad runs in a row. Messages are still stored, but they are not being sorted.\n\nLast error: ${skipped ?? result?.retryQueue[0]?.lastError ?? 'see the job output'}`,
    });
  }
  if (vectorsFailing) {
    await alertOnce('vectors', 'yes', {
      subject: 'Memory: adding missing search vectors failed three runs in a row',
      body: `Messages saved without a search vector have not been completed for ${vectorCycles} runs. They are stored, and word search finds them.\n\nLast result: ${vectors}`,
    });
  }
  if (budget?.limit && budget.remaining < budget.limit * LOW_BUDGET_SHARE) {
    // The limit resets on the first of the month, UTC, so one alert per UTC month,
    // and another if a raised limit runs low too.
    await alertOnce('lowBudget', `${nowIso.slice(0, 7)}:${budget.limit}`, {
      subject: 'Memory key: less than 20 percent of the monthly limit is left',
      body: `${budget.remaining.toFixed(3)} of ${budget.limit} dollars is left on the OpenRouter key until the first of the month. At zero, meaning-based search stops for every agent. Messages are still saved, and word search still works.${skipped ? '\n\nSorting is already switched off to protect what is left.' : ''}`,
    });
  }
  const setAside = setAsideTotal(vectors);
  if (setAside > Number(alertsSent.setAside ?? 0)) {
    await alertOnce('setAside', String(setAside), {
      subject: 'Memory: messages set aside without a search vector',
      body: `${setAside} saved messages can't get a search vector, so meaning-based search won't find them. Word search does. They are marked embedding_refused, with the reason.`,
    });
  }
  const retired = retiredModel(result);
  if (retired) {
    await alertOnce('retiredModel', retired, {
      subject: 'Memory sorter: the main model is no longer available',
      body: `OpenRouter no longer serves ${retired}. The backup model is doing the sorting, which may cost more. The main model needs replacing.`,
    });
  }

  return { result, classifierFailureCycles: cycles, vectorFailureCycles: vectorCycles, alertsSent, skipped, vectors, failed };
}
