import { spawnSync } from 'child_process';

const DEFAULT_ROSTER = '/Volumes/Repo-Drive/agents/SHARED/scripts/roster.py';

type RosterReachability = {
  contract?: number;
  ok?: boolean;
  error?: string | null;
  recipients?: Record<string, { status?: string; reachable?: boolean }>;
};

type AdmissionOptions = {
  rosterScript?: string;
  python?: string;
  teamMd?: string;
  run?: typeof spawnSync;
  sleep?: (ms: number) => void;
  deadlineMs?: number;
  now?: () => number;
};

const ROSTER_TIMEOUT_MS = 5_000;
// A TIMEOUT IS NOT A ROSTER "NO". Earned 2026-12-05: after an 11:46 reboot, the roster check
// timed out under boot load for both eli and marcus, admission failed closed with no retry,
// and both panes sat at a shell for 1h35m while the fleet watchdog posted "fleet healthy".
// Jeremy found it himself, from an agent going quiet mid-thread.
//
// Retry rather than simply a longer single timeout: a longer timeout still fails closed on a
// slow-enough boot, and it pays its whole cost on every genuine failure. Repeated short probes
// instead sample a load spike that is actively subsiding.
// A DEADLINE, NOT AN ATTEMPT COUNT. isla's must-change on PR #55: a 3x5s budget is ~16.5s,
// but today's transient outlasted that -- eli's check timed out at ~11:46:59 and the watchdog
// did not relaunch dana/simone successfully until ~11:48. A budget shorter than the outage it
// exists for would have reproduced today exactly.
const ROSTER_DEADLINE_MS = 120_000;
// Computed, not a lookup table: an array of fixed length would hand sleep() an undefined past
// its end once the retry count stopped being a constant. Doubling also makes "each wait is at
// least as long as the last" true by construction rather than by my keeping a list in order.
// CAPPED so a long deadline cannot spend most of its budget asleep in one wait.
const ROSTER_BACKOFF_BASE_MS = 500;
const ROSTER_BACKOFF_CAP_MS = 10_000;
const backoffFor = (attempt: number): number =>
  Math.min(ROSTER_BACKOFF_CAP_MS, ROSTER_BACKOFF_BASE_MS * 2 ** (attempt - 1));

/** Block the calling thread. assertActiveRosterAgent is sync and is called on the launch path. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isTransientTimeout(error: Error | undefined): boolean {
  // Keyed on the error CODE, never on message text: spawnSync sets ETIMEDOUT when it kills a
  // child that outran `timeout`. Matching the message would make this depend on the wording
  // node happens to use, and would also match a roster script that merely printed "ETIMEDOUT".
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
}

/**
 * Refuse runtime admission unless the canonical fleet roster says this agent is active.
 *
 * roster.py is the only TEAM.md parser. This caller consumes its stable contract and fails
 * closed on an unreadable roster, malformed output, an unknown agent, or any non-active state.
 *
 * Only a spawn TIMEOUT is retried. Every other outcome -- a refusal, a missing interpreter,
 * malformed output -- is answered on the first attempt, because retrying a correct refusal
 * would turn a working gate into three identical log lines that read as flakiness.
 */
export function assertActiveRosterAgent(agent: string, options: AdmissionOptions = {}): void {
  const rosterScript = options.rosterScript ?? DEFAULT_ROSTER;
  const python = options.python ?? '/usr/bin/python3';
  const args = [rosterScript, '--reachable', agent, '--json'];
  const teamMd = options.teamMd;
  if (teamMd) args.push('--team-md', teamMd);
  const sleep = options.sleep ?? sleepSync;
  const now = options.now ?? Date.now;
  const deadlineMs = options.deadlineMs ?? ROSTER_DEADLINE_MS;
  const startedAt = now();
  let attempt = 0;

  while (now() - startedAt < deadlineMs) {
    attempt += 1;
    const result = (options.run ?? spawnSync)(python, args, {
      encoding: 'utf8',
      timeout: ROSTER_TIMEOUT_MS,
    });

    if (result.error && isTransientTimeout(result.error)) {
      const wait = backoffFor(attempt);
      // Only retry if the NEXT attempt can actually finish inside the deadline: wait + a full
      // per-attempt timeout. Otherwise sleep and probe anyway, overrun the budget, and report
      // a failure later than promised. No trailing sleep on the final attempt either -- it
      // delays the refusal and buys nothing.
      if (now() - startedAt + wait + ROSTER_TIMEOUT_MS <= deadlineMs) {
        sleep(wait);
        continue;
      }
      throw new Error(
        `Runtime launch refused for ${agent}: roster check timed out after ${attempt} `
        + `attempts within ${deadlineMs}ms: ${result.error.message}`);
    }
    if (result.error) {
      throw new Error(`Runtime launch refused for ${agent}: roster check failed: ${result.error.message}`);
    }

    let payload: RosterReachability;
    try {
      payload = JSON.parse(String(result.stdout || '')) as RosterReachability;
    } catch {
      throw new Error(`Runtime launch refused for ${agent}: roster check returned unreadable JSON`);
    }

    const record = payload.recipients?.[agent.toLowerCase()];
    if (result.status !== 0 || payload.contract !== 1 || payload.ok !== true
        || record?.reachable !== true || record.status !== 'active') {
      const detail = payload.error || record?.status || `exit ${String(result.status)}`;
      throw new Error(`Runtime launch refused for ${agent}: roster status is ${detail}`);
    }
    return;
  }

  // Reached when the deadline was already spent before the first attempt. Kept as a throw, and
  // kept REACHABLE through the injectable clock and deadline, so it is a tested mechanism rather
  // than a comment: any future edit that lets control escape the loop fails CLOSED, with a
  // control that says so. It survived the first battery precisely because it was unreachable.
  throw new Error(`Runtime launch refused for ${agent}: roster check exhausted without a verdict`);
}
