import { afterEach, describe, expect, it, vi } from 'vitest';

const verdicts = new Map<string, Record<string, unknown>>();

// Only the model call is faked; sorting, grouping and planning are the real code.
vi.mock('./open-brain-runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./open-brain-runtime.js')>()),
  resolveOpenBrainRuntimeConfig: () => ({ agentId: 'isla' }),
  callOpenBrainTool: async (_config: unknown, _tool: string, args: { content: string }) => ({
    text: JSON.stringify(verdicts.get(args.content)),
  }),
}));

const { runScheduledGrooming } = await import('./open-brain-grooming-schedule.js');

const DROP = { action: 'auto_ignore', reason: 'Numerical telemetry with no durable value.', confidence: 0.9, topic: 'chat' };
const SAVE = { action: 'auto_promote_private', scope: 'private_agent', reason: 'family history', confidence: 0.9, topic: 'chat' };

async function groom(messages: [string, Record<string, unknown> | null][], sourceType = 'discord') {
  verdicts.clear();
  for (const [content, verdict] of messages) if (verdict) verdicts.set(content, verdict);
  const applied: Record<string, string> = {};
  const applyCluster = vi.fn(async () => 'cluster');
  const result = await runScheduledGrooming({
    actorAgent: 'eli',
    generatedAtIso: '2026-12-27T13:00:00.000Z',
    dependencies: {
      readState: () => ({}),
      // One topic up front: a sensitive message never reaches the model, so it would
      // otherwise get no topic and fall into a different group from its neighbours.
      fetchSince: async () => messages.map(([content], index) => ({
        id: `row-${index}`,
        content,
        created_at: '2026-12-27T12:00:00.000Z',
        metadata: { source_type: sourceType, source_ref: `${sourceType}:${index}`, project: 'agent-runtime', owner_agent: 'isla', confidence: 'medium', topic: 'chat' },
      })),
      fetchByIds: async () => [],
      applyItem: async (row, classification) => { applied[row.content] = classification.action; return 'item'; },
      applyCluster,
      patchMetadata: async () => undefined,
    },
  });
  return { applied, applyCluster, result };
}

describe('grooming keeps Discord messages', () => {
  const before = process.env.OPEN_BRAIN_GROOMING_CLASSIFIER_ENABLED;
  process.env.OPEN_BRAIN_GROOMING_CLASSIFIER_ENABLED = '1';
  afterEach(() => { process.env.OPEN_BRAIN_GROOMING_CLASSIFIER_ENABLED = before ?? '1'; });

  it('sends a message the model would drop to review, without asking Jeremy', async () => {
    const { applied, result } = await groom([['238.0', DROP]]);
    expect(applied).toEqual({ '238.0': 'needs_review' });
    expect(result.reviewCandidates).toEqual([]);
  });

  it('judges a group of messages one by one, so a saved one is still saved', async () => {
    const { applied, applyCluster } = await groom([['238.0', DROP], ['Turkey and noodles the day after', SAVE], ['posted', DROP]]);
    expect(applyCluster).not.toHaveBeenCalled();
    expect(applied).toEqual({
      '238.0': 'needs_review',
      'Turkey and noodles the day after': 'auto_promote_private',
      posted: 'needs_review',
    });
  });

  it('asks about only the sensitive message in a group, not the ones around it', async () => {
    const sensitive = 'Jeremy approved this shared_team rule';
    const { applied, applyCluster, result } = await groom([['238.0', DROP], [sensitive, { ...SAVE }], ['posted', DROP]]);
    expect(applyCluster).not.toHaveBeenCalled();
    expect(applied).toEqual({ '238.0': 'needs_review', [sensitive]: 'needs_review', posted: 'needs_review' });
    expect(result.reviewCandidates.map((candidate) => candidate.sourceRef)).toEqual(['discord:1']);
  });

  it('still drops the fixed list of plain replies', async () => {
    expect((await groom([['ok', null]])).applied).toEqual({ ok: 'auto_ignore' });
  });

  it('still shows other review items as decisions', async () => {
    const { result } = await groom([['Something unclear', { ...DROP, action: 'needs_review' }]]);
    expect(result.reviewCandidates).toHaveLength(1);
  });

  it('still drops groups from other sources', async () => {
    const { applyCluster } = await groom([['one', DROP], ['two', DROP], ['three', DROP]], 'claude_prompt');
    expect(applyCluster).toHaveBeenCalledTimes(1);
    expect(applyCluster).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'cluster_ignore' }), 'eli');
  });

  it('leaves other sources to the model', async () => {
    const { applied } = await groom([['238.0', DROP]], 'claude_prompt');
    expect(applied).toEqual({ '238.0': 'auto_ignore' });
  });
});
