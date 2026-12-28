import {
  applyGroomingClassification,
  classifyRawCapture,
  classifyRawCaptureWithOpenBrain,
  fetchRawCapturesByIds,
  isFinalGroomingStatus,
  patchThoughtMetadata,
  reviewedMetadata,
  type GroomingClassification,
  type GroomingReviewRow,
} from './open-brain-grooming-review.js';
import {
  defaultSinceIso,
  fetchRawCapturesBySourceRefs,
  fetchAllRawCapturesSince,
  readDigestState,
  type GroomingRetryEntry,
  type GroomingDigestOptions,
  type RawCaptureRow,
} from './open-brain-grooming-digest.js';
import { filterRestrictedRows } from './open-brain-restrictions.js';

export const DEFAULT_SCHEDULED_GROOMING_LIMIT = 10;
export const MAX_GROOMING_ATTEMPTS = 3;

export interface GroomingItemPlan {
  row: GroomingReviewRow;
  classification: GroomingClassification;
}

export interface GroomingActionSummary {
  itemAutoIgnored: number;
  itemAutoPromotedPrivate: number;
  itemAutoPromotedProject: number;
  itemNeedsReview: number;
}

export interface GroomingScheduledCandidate {
  // 'cluster' is only read back: saved digest state can still hold older group candidates.
  kind: 'item' | 'cluster';
  key: string;
  sourceRef: string;
  project: string;
  text: string;
  reason: string;
  recommendedAction: string;
  proposedMemory: string;
  evidence: string[];
  // True when the candidate derives from restricted (e.g. Cellebrite) data. Such
  // candidates must never be rendered into a digest (these post to Discord) nor be
  // eligible for auto-promotion. Defense-in-depth alongside the fetch-level row
  // filter (restricted rows are excluded before they become candidates).
  restricted?: boolean;
}

export interface GroomingScheduledResult {
  digest: string;
  sinceIso: string;
  generatedAtIso: string;
  rawCaptureCount: number;
  itemPlans: GroomingItemPlan[];
  summary: GroomingActionSummary;
  reviewCandidates: GroomingScheduledCandidate[];
  classifierFailureCount: number;
  classifierFailureCycles: number;
  applyFailureCount: number;
  retryQueue: GroomingRetryEntry[];
  terminalFailureCount: number;
  /**
   * Where the next run should start looking: the oldest row this run left alone, or the newest
   * row it took when none were left. Rows are not taken in date order, so moving any further
   * would lose the ones still waiting. Undefined when nothing was waiting at all.
   */
  nextSinceIso?: string;
}

export interface GroomingScheduleOptions {
  actorAgent: string;
  sinceIso?: string;
  generatedAtIso?: string;
  limit?: number;
  maxItems?: number;
  dryRun?: boolean;
  dependencies?: Partial<GroomingScheduleDependencies>;
}

export interface GroomingScheduleDependencies {
  readState: typeof readDigestState;
  fetchWaiting: typeof fetchAllRawCapturesSince;
  fetchByIds: typeof fetchRawCapturesByIds;
  classifyWithOpenBrain: typeof classifyRawCaptureWithOpenBrain;
  applyItem: typeof applyGroomingClassification;
  patchMetadata: typeof patchThoughtMetadata;
}

const defaultDependencies: GroomingScheduleDependencies = {
  readState: readDigestState,
  fetchWaiting: fetchAllRawCapturesSince,
  fetchByIds: fetchRawCapturesByIds,
  classifyWithOpenBrain: classifyRawCaptureWithOpenBrain,
  applyItem: applyGroomingClassification,
  patchMetadata: patchThoughtMetadata,
};

function retryEntry(
  prior: GroomingRetryEntry | undefined,
  rowId: string,
  sourceRef: string,
  stage: GroomingRetryEntry['stage'],
  error: unknown,
): GroomingRetryEntry {
  return {
    rowId,
    sourceRef,
    attempts: Math.min((prior?.attempts ?? 0) + 1, MAX_GROOMING_ATTEMPTS),
    stage,
    lastError: String(error),
  };
}

function uniqueRows(rows: RawCaptureRow[]): RawCaptureRow[] {
  const byKey = new Map<string, RawCaptureRow>();
  for (const row of rows) {
    const sourceRef = typeof row.metadata?.source_ref === 'string' ? row.metadata.source_ref : '';
    byKey.set(row.id || sourceRef || `${row.created_at}:${byKey.size}`, row);
  }
  return [...byKey.values()];
}

/** Discord first, then newest first, so old mail waits when there isn't room for everything. */
function sortingOrder(a: RawCaptureRow, b: RawCaptureRow): number {
  const discord = (row: RawCaptureRow) => (row.metadata?.source_type === 'discord' ? 0 : 1);
  return discord(a) - discord(b) || b.created_at.localeCompare(a.created_at);
}

function compactText(text: string, maxLength: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLength) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

function compactContentColumn(text: string, maxLength: number): string {
  const normalized = text
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .join('\n')
    .trim();
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

function stripInjectedContext(text: string): string {
  let stripped = text;
  stripped = stripped.replace(/<answer_context>[\s\S]*?<\/answer_context>/gi, ' ');
  stripped = stripped.replace(/<governed_memory>[\s\S]*?<\/governed_memory>/gi, ' ');
  stripped = stripped.replace(/\[Answer Context\][\s\S]*?(?=(?:<channel\b|<command-name>|$))/gi, ' ');
  stripped = stripped.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ');
  return stripped.trim();
}

function summarizeForReview(text: string): string {
  const cleaned = stripInjectedContext(text);
  const lines = cleaned
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => (
      !line.startsWith('Raw capture candidate') &&
      !line.startsWith('At ') &&
      !line.startsWith('Requires response:') &&
      !line.startsWith('This is a candidate') &&
      !line.startsWith('Groomed summary for ') &&
      !line.startsWith('Sources:')
    ));

  const usefulLines = lines
    .map((line) => line.replace(/^- /, ''))
    .filter((line) => !/^[-\w]+:(?:[\w-]+:)?[\w.,:+-]+$/.test(line));

  return compactText(usefulLines.join(' '), 520);
}

function evidenceText(candidate: GroomingScheduledCandidate): string {
  return candidate.evidence
    .slice(0, 2)
    .map((entry) => entry.replace(/^[^\n]+\ncontent:\n/, ''))
    .map((entry) => summarizeForReview(entry))
    .filter(Boolean)
    .join(' ');
}

function isWeakReviewSummary(summary: string): boolean {
  return (
    !summary ||
    /^File: \S+$/i.test(summary) ||
    /^Discord outbound reply$/i.test(summary)
  );
}

function reviewSummary(candidate: GroomingScheduledCandidate): { review: string; content?: string } {
  const review = summarizeForReview(candidate.proposedMemory || candidate.text);
  const evidence = evidenceText(candidate);
  if (isWeakReviewSummary(review) && evidence) {
    return { review, content: compactText(evidence, 700) };
  }
  return { review: review || compactText(evidence, 520) || 'No reviewable content captured; use debug refs to inspect manually.' };
}

function extractRowText(row: GroomingReviewRow): string {
  const lines = row.content.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const contentLine = lines.find((line) => (
    !line.startsWith('Raw capture candidate') &&
    !line.startsWith('At ') &&
    !line.startsWith('Requires response:') &&
    !line.startsWith('This is a candidate')
  ));
  return contentLine ?? lines[0] ?? '';
}

function rowSourceRef(row: GroomingReviewRow): string {
  return typeof row.metadata.source_ref === 'string' ? row.metadata.source_ref : row.id;
}

function rowProject(row: GroomingReviewRow): string {
  return typeof row.metadata.project === 'string' ? row.metadata.project : 'unknown-project';
}

function recommendedAction(project: string, reason: string): string {
  if (reason.includes('shared/team')) {
    return project && project !== 'agent-runtime'
      ? `Promote to project memory unless this is approved team truth; do not promote shared_team from this digest alone.`
      : `Review manually before promoting shared_team; prefer private_agent unless this is approved team truth.`;
  }

  if (project && project !== 'agent-runtime') {
    return 'Promote item to project memory.';
  }

  return `Promote to private_agent only if durable; otherwise ignore.`;
}

function candidateEvidence(rows: GroomingReviewRow[]): string[] {
  const seen = new Set<string>();
  const evidence: string[] = [];

  for (const row of rows) {
    const sourceRef = rowSourceRef(row);
    const text = compactContentColumn(row.content, 900);
    if (!text) continue;

    const line = `${sourceRef}\ncontent:\n${text}`;
    if (seen.has(line)) continue;
    seen.add(line);
    evidence.push(line);
  }

  return evidence.slice(0, 6);
}

function compactSourceRefs(sourceRef: string, maxLength = 260): string {
  return compactText(sourceRef, maxLength);
}

function formatSummary(summary: GroomingActionSummary): string[] {
  return [
    `Item auto-ignored: ${summary.itemAutoIgnored}`,
    `Item auto-promoted private: ${summary.itemAutoPromotedPrivate}`,
    `Item auto-promoted project: ${summary.itemAutoPromotedProject}`,
    `Item needs review: ${summary.itemNeedsReview}`,
  ];
}

function candidateId(candidate: GroomingScheduledCandidate): string {
  return [candidate.kind, candidate.key, candidate.sourceRef].join('|');
}

export function mergeReviewCandidates(
  existing: unknown[] | undefined,
  incoming: GroomingScheduledCandidate[],
): GroomingScheduledCandidate[] {
  const merged = new Map<string, GroomingScheduledCandidate>();
  for (const candidate of existing ?? []) {
    if (!candidate || typeof candidate !== 'object') continue;
    const typed = candidate as GroomingScheduledCandidate;
    if (!typed.kind || !typed.key || !typed.sourceRef) continue;
    merged.set(candidateId(typed), typed);
  }
  for (const candidate of incoming) {
    merged.set(candidateId(candidate), candidate);
  }
  return [...merged.values()];
}

function candidateSourceRefs(candidate: GroomingScheduledCandidate): string[] {
  return candidate.sourceRef.split(',').map((ref) => ref.trim()).filter(Boolean);
}

function isPendingReviewStatus(status: unknown): boolean {
  return status === undefined || status === null || status === 'needs_review' || status === 'cluster_needs_review';
}

export async function pruneResolvedReviewCandidates(
  candidates: GroomingScheduledCandidate[],
): Promise<GroomingScheduledCandidate[]> {
  const rows = await fetchRawCapturesBySourceRefs(candidates.flatMap(candidateSourceRefs));
  const statusByRef = new Map<string, unknown[]>();
  for (const row of rows) {
    const ref = typeof row.metadata?.source_ref === 'string' ? row.metadata.source_ref : '';
    if (!ref) continue;
    const statuses = statusByRef.get(ref) ?? [];
    statuses.push(row.metadata?.grooming_status);
    statusByRef.set(ref, statuses);
  }

  return candidates.filter((candidate) => {
    const refs = candidateSourceRefs(candidate);
    if (refs.length === 0) return true;
    let foundAnyRef = false;
    for (const ref of refs) {
      const statuses = statusByRef.get(ref);
      if (!statuses) continue;
      foundAnyRef = true;
      if (statuses.some(isPendingReviewStatus)) return true;
    }
    return !foundAnyRef;
  });
}

function buildReviewCandidates(
  itemPlans: GroomingItemPlan[],
): GroomingScheduledCandidate[] {
  const candidates: GroomingScheduledCandidate[] = [];

  for (const plan of itemPlans) {
    if (plan.classification.action !== 'needs_review' || plan.classification.agentReviewOnly) continue;
    candidates.push({
      kind: 'item',
      key: rowSourceRef(plan.row),
      sourceRef: rowSourceRef(plan.row),
      project: rowProject(plan.row),
      text: compactText(extractRowText(plan.row), 170),
      reason: plan.classification.reason,
      recommendedAction: recommendedAction(rowProject(plan.row), plan.classification.reason),
      proposedMemory: compactText(plan.classification.content ?? extractRowText(plan.row), 700),
      evidence: candidateEvidence([plan.row]),
    });
  }

  return candidates;
}

function openBrainClassifierEnabled(): boolean {
  return process.env.OPEN_BRAIN_GROOMING_CLASSIFIER_ENABLED === '1';
}

function buildExecutedSummary(
  itemPlans: GroomingItemPlan[],
): GroomingActionSummary {
  const summary: GroomingActionSummary = {
    itemAutoIgnored: 0,
    itemAutoPromotedPrivate: 0,
    itemAutoPromotedProject: 0,
    itemNeedsReview: 0,
  };

  for (const plan of itemPlans) {
    if (plan.classification.action === 'auto_ignore') summary.itemAutoIgnored += 1;
    else if (plan.classification.action === 'auto_promote_private') summary.itemAutoPromotedPrivate += 1;
    else if (plan.classification.action === 'auto_promote_project') summary.itemAutoPromotedProject += 1;
    else if (plan.classification.action === 'needs_review') summary.itemNeedsReview += 1;
  }

  return summary;
}

export function buildScheduledGroomingDigest(
  rows: RawCaptureRow[],
  itemPlans: GroomingItemPlan[],
  options: GroomingDigestOptions,
  summary: GroomingActionSummary,
  reviewCandidates: GroomingScheduledCandidate[],
  classifierFailureCycles = 0,
  failureCount = 0,
  terminalFailureCount = 0,
): string {
  // Restricted data must never reach a Discord-posted digest: filter both the raw
  // rows and any restricted review candidates before rendering.
  const visibleRows = filterRestrictedRows(rows);
  const visibleCandidates = reviewCandidates.filter((candidate) => !candidate.restricted);
  const lines = [
    `OB1 memory grooming digest - ${options.generatedAtIso.slice(0, 10)}`,
    '',
    `Window: ${options.sinceIso} to ${options.generatedAtIso}`,
    `Raw captures: ${visibleRows.length}`,
    '',
    'Action summary:',
    ...formatSummary(summary).map((line) => `- ${line}`),
  ];

  if (classifierFailureCycles >= 3) {
    lines.push('');
    lines.push(`Classifier alert: OB1 classifier failed ${classifierFailureCycles} consecutive grooming cycles. Failed rows remain in the persisted retry queue.`);
  }

  if (failureCount > 0) {
    lines.push('');
    lines.push(`Grooming failures: ${failureCount}. Failed rows remain queued and retry up to ${MAX_GROOMING_ATTEMPTS} attempts.`);
  }
  if (terminalFailureCount > 0) {
    lines.push(`Terminal grooming failures: ${terminalFailureCount}. These rows reached the attempt cap and were marked grooming_failed.`);
  }

  if (visibleCandidates.length > 0) {
    lines.push('');
    lines.push('Needs your decision:');
    for (const candidate of visibleCandidates.slice(0, options.maxItems ?? 12)) {
      const summary = reviewSummary(candidate);
      lines.push(`- Review: ${summary.review}`);
      if (summary.content) lines.push(`  Content: ${summary.content}`);
      lines.push(`  Recommended: ${candidate.recommendedAction}`);
      lines.push(`  Why shown: ${candidate.reason}`);
      lines.push(`  Scope/project: ${candidate.project}`);
      lines.push(`  Debug refs: ${compactSourceRefs(candidate.sourceRef)}`);
    }
    if (visibleCandidates.length > (options.maxItems ?? 12)) {
      lines.push(`- ... ${visibleCandidates.length - (options.maxItems ?? 12)} more candidates omitted from this digest.`);
    }
    lines.push('');
    lines.push('Review commands:');
    lines.push('- promote <source_ref> private_agent|project|shared_team');
    lines.push('- deprecate <source_ref>');
    lines.push('- ignore <source_ref>');
  } else {
    lines.push('');
    lines.push('No human review candidates are waiting in this window.');
  }

  lines.push('');
  lines.push(options.dryRun ? 'Automated grooming actions would be applied before this digest is sent.' : 'Automated grooming actions were applied before this digest was sent.');
  return lines.join('\n');
}

export function buildPendingReviewDigest(
  reviewCandidates: GroomingScheduledCandidate[],
  generatedAtIso: string,
  options: {
    artifactPath?: string;
    maxItems?: number;
    inlineDetails?: boolean;
  } = {},
): string {
  // Restricted candidates must never reach the Discord-posted decision digest.
  const visibleCandidates = reviewCandidates.filter((candidate) => !candidate.restricted);
  const inlineDetails = options.inlineDetails ?? false;
  const lines = [
    `OB1 memory decision digest - ${generatedAtIso.slice(0, 10)}: ${visibleCandidates.length} pending decision${visibleCandidates.length === 1 ? '' : 's'}.`,
  ];

  if (visibleCandidates.length === 0) {
    lines.push('');
    lines.push('No human review candidates are waiting. Hourly grooming continues silently.');
    return lines.join('\n');
  }

  lines.push('Candidate details were retained locally outside Discord and are available for review.');
  lines.push('Ask Eli for the candidate list, or reply with a specific promote/ignore/deprecate instruction.');
  lines.push('Hourly grooming continues silently.');

  if (!inlineDetails) return lines.join('\n');

  const maxItems = options.maxItems ?? 12;
  lines.push('');
  lines.push('Inline detail preview:');
  for (const candidate of visibleCandidates.slice(0, maxItems)) {
    const summary = reviewSummary(candidate);
    lines.push(`- Review: ${summary.review}`);
    if (summary.content) lines.push(`  Content: ${summary.content}`);
    lines.push(`  Recommended: ${candidate.recommendedAction}`);
    lines.push(`  Why shown: ${candidate.reason}`);
    lines.push(`  Scope/project: ${candidate.project}`);
    lines.push(`  Debug refs: ${compactSourceRefs(candidate.sourceRef)}`);
  }
  if (visibleCandidates.length > maxItems) {
    lines.push(`- ... ${visibleCandidates.length - maxItems} more candidates omitted from this digest.`);
  }
  return lines.join('\n');
}

export async function runScheduledGrooming(
  options: GroomingScheduleOptions,
): Promise<GroomingScheduledResult> {
  const now = new Date(options.generatedAtIso ?? new Date().toISOString());
  const generatedAtIso = options.generatedAtIso ?? now.toISOString();
  const dependencies = { ...defaultDependencies, ...options.dependencies };
  const state = dependencies.readState();
  const sinceIso = options.sinceIso ?? defaultSinceIso(now, state);
  const previousRetryQueue = state.retryQueue ?? [];
  const queuedForRetry = new Set(previousRetryQueue.map((entry) => entry.rowId));
  const waiting = (await dependencies.fetchWaiting(sinceIso))
    .filter((row) => options.dryRun || !queuedForRetry.has(row.id ?? ''))
    .sort(sortingOrder);
  const newRawCaptureRows = waiting.slice(0, options.limit ?? 80);
  const leftWaiting = waiting.slice(newRawCaptureRows.length);
  const createdAt = (rows: RawCaptureRow[]) => rows.map((row) => row.created_at).sort();
  const nextSinceIso = createdAt(leftWaiting)[0] ?? createdAt(newRawCaptureRows).at(-1);
  const retryRows = options.dryRun || previousRetryQueue.length === 0
    ? []
    : await dependencies.fetchByIds(previousRetryQueue.map((entry) => entry.rowId));
  const rawCaptureRows = uniqueRows([...retryRows, ...newRawCaptureRows]).filter(
    (row) => !isFinalGroomingStatus(row.metadata?.grooming_status),
  );
  const rows: GroomingReviewRow[] = rawCaptureRows
    .map((row) => ({
      id: row.id ?? '',
      content: row.content,
      metadata: { ...(row.metadata ?? {}), created_at: row.created_at },
    }))
    .filter((row) => Boolean(row.id));

  const itemPlans: GroomingItemPlan[] = [];
  let classifierFailureCount = 0;
  let terminalFailureCount = 0;
  const retryByRowId = new Map(previousRetryQueue.map((entry) => [entry.rowId, entry] as const));
  const nextRetryByRowId = new Map<string, GroomingRetryEntry>();

  const recordFailure = async (
    row: GroomingReviewRow,
    stage: GroomingRetryEntry['stage'],
    error: unknown,
  ): Promise<void> => {
    const sourceRef = rowSourceRef(row);
    const entry = retryEntry(retryByRowId.get(row.id), row.id, sourceRef, stage, error);
    if (entry.attempts < MAX_GROOMING_ATTEMPTS) {
      nextRetryByRowId.set(row.id, entry);
      return;
    }
    if (options.dryRun) return;
    try {
      await dependencies.patchMetadata(row.id, reviewedMetadata(row, 'grooming_failed', options.actorAgent, {
        grooming_failure_stage: stage,
        grooming_failure_attempts: entry.attempts,
        grooming_failure_reason: entry.lastError,
      }));
      terminalFailureCount += 1;
    } catch (terminalError) {
      nextRetryByRowId.set(row.id, {
        ...entry,
        stage: 'terminal_patch',
        lastError: String(terminalError),
      });
    }
  };

  for (const row of rows) {
    let classification: GroomingClassification;
    try {
      classification = options.dryRun || !openBrainClassifierEnabled()
        ? classifyRawCapture(row)
        : await dependencies.classifyWithOpenBrain(row);
    } catch (error) {
      classifierFailureCount += 1;
      await recordFailure(row, 'classifier', error);
      process.stderr.write(`[open-brain-grooming] classifier failed for ${String(row.metadata.source_ref ?? row.id)}: ${String(error)}\n`);
      continue;
    }
    if (classification.topic) row.metadata.topic = classification.topic;
    if (classification.classifier) row.metadata.classifier = classification.classifier;
    itemPlans.push({ row, classification });
  }

  const summary = buildExecutedSummary(itemPlans);
  const reviewCandidates = buildReviewCandidates(itemPlans);
  const classifierFailureCycles = classifierFailureCount > 0
    ? (state.classifierFailureCycles ?? 0) + 1
    : 0;

  if (!options.dryRun) {
    let applyFailureCount = 0;
    for (const plan of itemPlans) {
      try {
        await dependencies.applyItem(plan.row, plan.classification, options.actorAgent);
      } catch (error) {
        // Fail-soft: one missing/poisoned raw_capture must not stall the whole batch. A
        // single throw here once left the pipeline dead for 18 days (2026-05-05 → 2026-05-23).
        applyFailureCount += 1;
        await recordFailure(plan.row, 'apply', error);
        process.stderr.write(`[open-brain-grooming] item classification failed for ${String(plan.row.metadata.source_ref ?? plan.row.id)}: ${String(error)}\n`);
      }
    }
    return buildGroomingScheduledResult({
      rawCaptureRows,
      itemPlans,
      summary,
      reviewCandidates,
      classifierFailureCount,
      classifierFailureCycles,
      applyFailureCount,
      retryQueue: [...nextRetryByRowId.values()],
      terminalFailureCount,
      sinceIso,
      generatedAtIso,
      nextSinceIso,
      maxItems: options.maxItems,
      dryRun: options.dryRun,
    });
  }

  return buildGroomingScheduledResult({
    rawCaptureRows,
    itemPlans,
    summary,
    reviewCandidates,
    classifierFailureCount,
    classifierFailureCycles,
    applyFailureCount: 0,
    retryQueue: previousRetryQueue,
    terminalFailureCount: 0,
    sinceIso,
    generatedAtIso,
    nextSinceIso,
    maxItems: options.maxItems,
    dryRun: options.dryRun,
  });
}

function buildGroomingScheduledResult(args: {
  rawCaptureRows: RawCaptureRow[];
  itemPlans: GroomingItemPlan[];
  summary: GroomingActionSummary;
  reviewCandidates: GroomingScheduledCandidate[];
  classifierFailureCount: number;
  classifierFailureCycles: number;
  applyFailureCount: number;
  retryQueue: GroomingRetryEntry[];
  terminalFailureCount: number;
  sinceIso: string;
  generatedAtIso: string;
  nextSinceIso?: string;
  maxItems?: number;
  dryRun?: boolean;
}): GroomingScheduledResult {
  const digest = buildScheduledGroomingDigest(
    args.rawCaptureRows,
    args.itemPlans,
    {
      sinceIso: args.sinceIso,
      generatedAtIso: args.generatedAtIso,
      channelId: 'unused',
      maxItems: args.maxItems,
      dryRun: args.dryRun,
    },
    args.summary,
    args.reviewCandidates,
    args.classifierFailureCycles,
    args.classifierFailureCount + args.applyFailureCount,
    args.terminalFailureCount,
  );

  return {
    digest,
    sinceIso: args.sinceIso,
    generatedAtIso: args.generatedAtIso,
    rawCaptureCount: args.rawCaptureRows.length,
    itemPlans: args.itemPlans,
    summary: args.summary,
    reviewCandidates: args.reviewCandidates,
    classifierFailureCount: args.classifierFailureCount,
    classifierFailureCycles: args.classifierFailureCycles,
    applyFailureCount: args.applyFailureCount,
    retryQueue: args.retryQueue,
    terminalFailureCount: args.terminalFailureCount,
    ...(args.nextSinceIso !== undefined ? { nextSinceIso: args.nextSinceIso } : {}),
  };
}
