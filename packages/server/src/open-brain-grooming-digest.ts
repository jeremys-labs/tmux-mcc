import { readDigestState, resolveDigestChannelId, resolveLastDecisionDigestPath, sendDiscordDigest, writeDigestState, writeLastDecisionDigest } from './services/open-brain-grooming-digest.js';
import { fillMissingVectors, mailGroomingAlert, readOpenRouterBudget, runBudgetedGrooming } from './services/open-brain-grooming-budget.js';
import { callOpenBrainTool, memoryIdOf, resolveOpenBrainRuntimeConfig } from './services/open-brain-runtime.js';
import { resendUnsaved } from './services/unsaved-memories.js';
import { appendOpenBrainMeasurements, buildOpenBrainGroomingMeasurements } from './services/open-brain-measurements.js';
import {
  buildPendingReviewDigest,
  DEFAULT_SCHEDULED_GROOMING_LIMIT,
  mergeReviewCandidates,
  pruneResolvedReviewCandidates,
  runScheduledGrooming,
  type GroomingScheduledCandidate,
} from './services/open-brain-grooming-schedule.js';

function hasFlag(name: string): boolean {
  return process.argv.includes(name);
}

function readArg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index === -1) return undefined;
  return process.argv[index + 1];
}

async function saveAgain(args: Record<string, unknown>): Promise<string | undefined> {
  const config = resolveOpenBrainRuntimeConfig(String(args.agent_id));
  if (!config) throw new Error(`no memory access for ${args.agent_id}`);
  return memoryIdOf((await callOpenBrainTool(config, 'capture_agent_memory', args, { attemptTimeoutMs: 20_000 })).text);
}

async function main(): Promise<void> {
  const now = new Date();
  const generatedAtIso = now.toISOString();
  const sinceIso = readArg('--since');
  const limit = Number(readArg('--limit') ?? String(DEFAULT_SCHEDULED_GROOMING_LIMIT));
  const maxItems = Number(readArg('--max-items') ?? '12');
  const dryRun = hasFlag('--dry-run');
  const silentWhenClean = hasFlag('--silent-when-clean');
  const suppressReviewDigest = hasFlag('--suppress-review-digest');
  const sendPendingReviewDigest = hasFlag('--send-pending-review-digest');

  if (sendPendingReviewDigest) {
    const state = readDigestState();
    const pending = (state.pendingReviewCandidates ?? []) as GroomingScheduledCandidate[];
    const activePending = await pruneResolvedReviewCandidates(pending);
    if (activePending.length === 0) {
      if (pending.length > 0) {
        writeDigestState({
          ...state,
          pendingReviewCandidates: [],
          lastDecisionDigestIso: generatedAtIso,
        });
      }
      process.stdout.write('No pending OB1 grooming decisions; skipping Discord digest.\n');
      return;
    }

    const lastDecisionDigestPath = resolveLastDecisionDigestPath();
    const digest = buildPendingReviewDigest(activePending, generatedAtIso, {
      artifactPath: lastDecisionDigestPath,
      maxItems,
    });
    if (dryRun) {
      process.stdout.write(`${digest}\n`);
      return;
    }

    const channelId = resolveDigestChannelId();
    await sendDiscordDigest(digest, channelId);
    // Persist the sent digest + a numbered candidate map BEFORE clearing pending
    // state, so a later human reply ("approve all" / "promote 3" / "ignore 7") can
    // be applied without re-supplying the digest text.
    writeLastDecisionDigest({
      generatedAtIso,
      channelId,
      count: activePending.length,
      digestText: digest,
      entries: activePending.map((candidate, index) => ({
        number: index + 1,
        sourceRef: candidate.sourceRef,
        project: candidate.project,
        kind: candidate.kind,
        recommendedAction: candidate.recommendedAction,
        text: candidate.proposedMemory || candidate.text,
      })),
    });
    writeDigestState({
      ...state,
      pendingReviewCandidates: [],
      lastDecisionDigestIso: generatedAtIso,
    });
    process.stdout.write(`Sent OB1 decision digest for ${activePending.length} pending candidates.\n`);
    return;
  }

  const groom = () => runScheduledGrooming({
    actorAgent: 'eli',
    sinceIso,
    generatedAtIso,
    limit,
    maxItems,
    dryRun,
  });

  if (dryRun) {
    process.stdout.write(`${(await groom()).digest}\n`);
    return;
  }

  try {
    process.stdout.write(`Memories saved late: ${JSON.stringify(await resendUnsaved(saveAgain, mailGroomingAlert))}\n`);
  } catch (error) {
    process.exitCode = 1;
    process.stderr.write(`Saving late failed: ${String(error)}\n`);
  }

  const outcome = await runBudgetedGrooming(readDigestState(), generatedAtIso, {
    fillVectors: fillMissingVectors,
    readBudget: readOpenRouterBudget,
    groom,
    sendAlert: mailGroomingAlert,
  });
  if (outcome.failed) process.exitCode = 1;
  process.stdout.write(`Missing search vectors: ${outcome.vectors}\n`);
  const { result } = outcome;
  if (!result) {
    writeDigestState({
      ...readDigestState(),
      classifierFailureCycles: outcome.classifierFailureCycles,
      vectorFailureCycles: outcome.vectorFailureCycles,
      alertsSent: outcome.alertsSent,
    });
    process.stdout.write(`Sorting skipped: ${outcome.skipped}. Waiting messages stay where they are.\n`);
    return;
  }

  const needsReviewCount =
    result.summary.itemNeedsReview;
  const hasAnyActivity = result.rawCaptureCount > 0;
  const state = readDigestState();
  // Never jump past a row that is still waiting: the hourly job would not look at it again.
  const lastRunIso = result.nextSinceIso ?? generatedAtIso;
  const nextState = {
    ...state,
    lastRunIso,
    classifierFailureCycles: outcome.classifierFailureCycles,
    vectorFailureCycles: outcome.vectorFailureCycles,
    alertsSent: outcome.alertsSent,
    retryQueue: result.retryQueue,
    pendingReviewCandidates: mergeReviewCandidates(
      state.pendingReviewCandidates,
      result.reviewCandidates,
    ),
  };
  const measurementPath = appendOpenBrainMeasurements(buildOpenBrainGroomingMeasurements(result, {
    generatedAtIso: result.generatedAtIso,
    sinceIso: result.sinceIso,
    ownerAgent: 'eli',
    pendingReviewCount: nextState.pendingReviewCandidates.length,
    dryRun,
  }));
  const failureSummary = result.classifierFailureCount + result.applyFailureCount > 0
    ? ` ${result.classifierFailureCount + result.applyFailureCount} failed this run; ${result.retryQueue.length} queued for retry; ${result.terminalFailureCount} reached terminal grooming_failed.`
    : '';

  if (suppressReviewDigest) {
    writeDigestState(nextState);
    process.stdout.write(
      `Groomed ${result.rawCaptureCount} raw captures silently; queued ${result.reviewCandidates.length} decision candidates for daily digest.${failureSummary} Measurements: ${measurementPath}\n`,
    );
    return;
  }

  if (silentWhenClean && needsReviewCount === 0) {
    writeDigestState(nextState);
    process.stdout.write(
      `Groomed ${result.rawCaptureCount} raw captures silently (no human review needed).${failureSummary} Measurements: ${measurementPath}\n`,
    );
    return;
  }

  if (!hasAnyActivity) {
    writeDigestState(nextState);
    process.stdout.write(`No raw captures since previous run; skipping Discord digest.${failureSummary} Measurements: ${measurementPath}\n`);
    return;
  }

  await sendDiscordDigest(result.digest, resolveDigestChannelId());
  writeDigestState({
    ...nextState,
    pendingReviewCandidates: [],
    lastDecisionDigestIso: generatedAtIso,
  });
  process.stdout.write(
    `Sent OB1 grooming digest for ${result.rawCaptureCount} raw captures since ${sinceIso ?? 'previous run'}. Measurements: ${measurementPath}\n`,
  );
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exit(1);
});
