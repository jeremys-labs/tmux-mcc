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
};

const ROSTER_TIMEOUT_MS = 5_000;

/**
 * Refuse runtime admission unless the canonical fleet roster says this agent is active.
 *
 * roster.py is the only TEAM.md parser. This caller consumes its stable contract and fails
 * closed on an unreadable roster, malformed output, an unknown agent, or any non-active state.
 */
export function assertActiveRosterAgent(agent: string, options: AdmissionOptions = {}): void {
  const rosterScript = options.rosterScript ?? DEFAULT_ROSTER;
  const python = options.python ?? '/usr/bin/python3';
  const args = [rosterScript, '--reachable', agent, '--json'];
  const teamMd = options.teamMd;
  if (teamMd) args.push('--team-md', teamMd);

  const result = (options.run ?? spawnSync)(python, args, {
    encoding: 'utf8',
    timeout: ROSTER_TIMEOUT_MS,
  });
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
}
