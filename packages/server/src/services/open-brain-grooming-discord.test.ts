import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

type Verdict = Record<string, unknown>;
interface Row { id: string; content: string; created_at: string; metadata: Record<string, unknown> }

let rows: Row[] = [];
let memories: { source_ref: string; content: string; author?: string; author_id?: string }[] = [];
const verdicts = new Map<string, Verdict>();

// Only the Open Brain server is faked: sorting, planning and saving are the real code, so
// these tests check what each message ends up as, not which function was called.
vi.mock('./open-brain-runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./open-brain-runtime.js')>()),
  resolveOpenBrainRuntimeConfig: () => ({ agentId: 'isla' }),
  resolveOpenBrainGroomingConfig: () => ({ agentId: 'grooming-bot' }),
  callOpenBrainTool: async (_config: unknown, tool: string, args: Record<string, any>) => {
    const row = rows.find((candidate) => candidate.metadata.source_ref === args.source_ref);
    if (tool === 'classify_agent_raw_capture') return { text: JSON.stringify(verdicts.get(args.content)) };
    if (tool === 'get_agent_raw_capture') return { text: JSON.stringify(row ?? null) };
    if (tool === 'patch_agent_raw_capture_metadata') { row!.metadata = { ...args.metadata_patch }; return { text: 'ok' }; }
    if (tool === 'capture_agent_memory') { memories.push({ source_ref: args.source_ref, content: args.content, ...(args.author ? { author: args.author, author_id: args.author_id } : {}) }); return { text: 'ok' }; }
    throw new Error(`unexpected tool ${tool}`);
  },
}));

const { runScheduledGrooming } = await import('./open-brain-grooming-schedule.js');

const DROP = { action: 'auto_ignore', reason: 'Numerical telemetry with no durable value.', confidence: 0.9, topic: 'chat' };
const SAVE = { action: 'auto_promote_private', scope: 'private_agent', reason: 'family history', confidence: 0.9, topic: 'chat' };
const REVIEW = { action: 'needs_review', reason: 'unclear', confidence: 0.9, topic: 'chat' };

async function groom(messages: [string, Verdict | null][], sourceType = 'discord', project = 'agent-runtime', extra: Record<string, unknown> = {}) {
  verdicts.clear();
  memories = [];
  for (const [content, verdict] of messages) if (verdict) verdicts.set(content, verdict);
  // One topic up front, so the messages count as related even when one never reaches the model.
  rows = messages.map(([content], index) => ({
    id: `row-${index}`,
    content,
    created_at: '2026-12-27T12:00:00.000Z',
    metadata: { source_type: sourceType, source_ref: `${sourceType}:${index}`, project, owner_agent: 'isla', confidence: 'medium', topic: 'chat', ...extra },
  }));
  const result = await runScheduledGrooming({
    actorAgent: 'eli',
    generatedAtIso: '2026-12-27T13:00:00.000Z',
    dependencies: { readState: () => ({}), fetchWaiting: async () => structuredClone(rows), fetchByIds: async () => [] },
  });
  return {
    status: Object.fromEntries(rows.map((row) => [row.content, row.metadata.grooming_status])),
    asked: result.reviewCandidates.map((candidate) => candidate.sourceRef),
    failures: result.applyFailureCount,
  };
}

describe('grooming judges each message on its own', () => {
  beforeAll(() => {
    vi.stubEnv('OPEN_BRAIN_GROOMING_CLASSIFIER_ENABLED', '1');
    vi.stubEnv('OPEN_BRAIN_ENV_PATH', '/nonexistent/ob1.env'); // never reach the live database
  });
  afterAll(() => { vi.unstubAllEnvs(); });

  it('Discord: three related messages keep their own verdicts', async () => {
    const { status, failures } = await groom([['238.0', DROP], ['Turkey and noodles the day after', SAVE], ['Something unclear', REVIEW]]);
    expect(status).toEqual({ '238.0': 'needs_review', 'Turkey and noodles the day after': 'promoted', 'Something unclear': 'needs_review' });
    expect(memories.map((memory) => memory.source_ref)).toEqual(['grooming-promotion:discord:1']);
    expect(failures).toBe(0);
  });

  it('a saved memory keeps the name of the person who wrote it', async () => {
    await groom([['No soup for him', SAVE]], 'discord', 'agent-runtime', { author: 'Alison', author_id: '42' });
    expect(memories).toEqual([{ source_ref: 'grooming-promotion:discord:0', content: 'No soup for him', author: 'Alison', author_id: '42' }]);
  });

  it('agent mail: three related messages keep their own verdicts', async () => {
    const { status, failures } = await groom([['heartbeat', DROP], ['PR 12 shipped', SAVE], ['Something unclear', REVIEW]], 'agent_mail', 'agent-mail');
    expect(status).toEqual({ heartbeat: 'auto_ignored', 'PR 12 shipped': 'promoted', 'Something unclear': 'needs_review' });
    expect(memories).toEqual([{ source_ref: 'grooming-promotion:agent_mail:1', content: 'PR 12 shipped' }]);
    expect(failures).toBe(0);
  });

  it('other sources: a message the model saves is not dropped with its neighbours', async () => {
    const { status } = await groom([['one', DROP], ['keep me', SAVE], ['three', DROP]], 'claude_prompt');
    expect(status).toEqual({ one: 'auto_ignored', 'keep me': 'promoted', three: 'auto_ignored' });
  });

  it('asks about only the sensitive message, not the ones around it', async () => {
    const sensitive = 'Jeremy approved this shared_team rule';
    for (const source of ['discord', 'agent_mail']) {
      const { asked } = await groom([['238.0', DROP], [sensitive, SAVE], ['posted', DROP]], source, 'agent-mail');
      expect(asked).toEqual([`${source}:1`]);
    }
  });

  it('sends a Discord message the model would drop to review, without asking Jeremy', async () => {
    const { status, asked } = await groom([['238.0', DROP]]);
    expect(status).toEqual({ '238.0': 'needs_review' });
    expect(asked).toEqual([]);
  });

  it('still drops the fixed list of plain replies', async () => {
    expect((await groom([['ok', null]])).status).toEqual({ ok: 'auto_ignored' });
  });

  it('still shows other review items as decisions', async () => {
    expect((await groom([['Something unclear', REVIEW]])).asked).toHaveLength(1);
  });
});
