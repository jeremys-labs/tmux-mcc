import { describe, expect, it, vi } from 'vitest';
import classifierEval from './fixtures/open-brain-classifier-eval.json' with { type: 'json' };
import {
  buildPromotedContent,
  classifyRawCapture,
  fetchRawCapturesByIds,
  isFinalGroomingStatus,
  parseClassifierJson,
  patchRawCaptureMetadataById,
  reviewedMetadata,
  type GroomingReviewRow,
} from './open-brain-grooming-review.js';

describe('open brain grooming review', () => {
  const row: GroomingReviewRow = {
    id: 'thought-1',
    content: [
      'Raw capture candidate for eli from Discord.',
      'At 2026-04-28T00:00:00Z, Jeremy wrote:',
      'Durable decision text.',
      'This is a candidate runtime capture for later grooming, not source-of-truth memory.',
    ].join('\n'),
    metadata: {
      scope: 'raw_capture',
      source_ref: 'discord:1',
      project: 'ob1-memory',
    },
  };

  it('builds promoted content from the useful body of a raw capture', () => {
    expect(buildPromotedContent(row)).toBe('At 2026-04-28T00:00:00Z, Jeremy wrote:\nDurable decision text.');
  });

  it('parses classifier JSON wrapped in a markdown fence', () => {
    expect(parseClassifierJson('```json\n{"action":"auto_ignore","reason":"transient"}\n```')).toEqual({
      action: 'auto_ignore',
      reason: 'transient',
    });
  });

  it('patches the exact raw-capture id when source refs are duplicated', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedInit = init;
      return new Response(null, { status: 204 });
    }) as typeof fetch;

    await patchRawCaptureMetadataById(
      'row-exact',
      { source_ref: 'duplicate-ref', grooming_status: 'auto_ignored' },
      { projectUrl: 'https://example.supabase.co', serviceKey: 'test-key' },
      fetchFn,
    );

    expect(fetchFn).toHaveBeenCalledOnce();
    expect(capturedUrl).toContain('/rest/v1/thoughts?id=eq.row-exact');
    expect(capturedInit).toMatchObject({ method: 'PATCH' });
    expect(capturedInit?.body).toBe(JSON.stringify({
      metadata: { source_ref: 'duplicate-ref', grooming_status: 'auto_ignored' },
    }));
  });

  it('fetches queued retries by exact row ids', async () => {
    let capturedUrl = '';
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      capturedUrl = String(input);
      return new Response(JSON.stringify([{ id: 'row-a' }, { id: 'row-b' }]), { status: 200 });
    }) as typeof fetch;

    const rows = await fetchRawCapturesByIds(
      ['row-a', 'row-b'],
      { projectUrl: 'https://example.supabase.co', serviceKey: 'test-key' },
      fetchFn,
    );

    expect(rows.map((item) => item.id)).toEqual(['row-a', 'row-b']);
    expect(capturedUrl).toContain('id=in.%28row-a%2Crow-b%29');
  });

  it('uses explicit content override when provided', () => {
    expect(buildPromotedContent(row, 'Reviewed memory.')).toBe('Reviewed memory.');
  });

  it('marks raw capture metadata as reviewed without dropping provenance', () => {
    const metadata = reviewedMetadata(row, 'promoted', 'eli', { grooming_promoted_scope: 'project' });

    expect(metadata.source_ref).toBe('discord:1');
    expect(metadata.scope).toBe('raw_capture');
    expect(metadata.grooming_status).toBe('promoted');
    expect(metadata.grooming_reviewed_by).toBe('eli');
    expect(metadata.grooming_promoted_scope).toBe('project');
    expect(typeof metadata.grooming_reviewed_at).toBe('string');
  });

  it('allows manual decisions to resolve needs-review statuses', () => {
    expect(isFinalGroomingStatus(undefined)).toBe(false);
    expect(isFinalGroomingStatus('needs_review')).toBe(false);
    expect(isFinalGroomingStatus('cluster_needs_review')).toBe(false);
    expect(isFinalGroomingStatus('promoted')).toBe(true);
    expect(isFinalGroomingStatus('ignored')).toBe(true);
  });

  it('auto-ignores routine acknowledgements', () => {
    const classification = classifyRawCapture({
      ...row,
      content: 'Okay',
      metadata: { ...row.metadata, source_type: 'discord', confidence: 'medium' },
    });

    expect(classification.action).toBe('auto_ignore');
  });

  it.each([
    'sounds good',
    'lgtm',
    'ship it',
    'go ahead',
    'go with that',
    'confirmed',
    'will do',
    'on it',
    'A please',
    'a please',
    'b works',
    'C.',
    'a. please',
  ])('auto-ignores extended ack/choice-reply pattern: %s', (content) => {
    const classification = classifyRawCapture({
      ...row,
      content,
      metadata: { ...row.metadata, source_type: 'discord', confidence: 'medium' },
    });

    expect(classification.action).toBe('auto_ignore');
  });

  it('does not auto-ignore a choice reply with substantive follow-on content', () => {
    const classification = classifyRawCapture({
      ...row,
      content: 'A please. We have a target architecture — let\'s do it.',
      metadata: { ...row.metadata, source_type: 'discord', confidence: 'medium' },
    });

    expect(classification.action).not.toBe('auto_ignore');
  });

  it('routes shared-team or source-of-truth content to review', () => {
    const classification = classifyRawCapture({
      ...row,
      content: 'Jeremy approved this as shared_team source_of_truth memory.',
      metadata: { ...row.metadata, source_type: 'discord', confidence: 'medium' },
    });

    expect(classification.action).toBe('needs_review');
  });

  it('auto-ignores operator grooming decision replies instead of storing them as memory candidates', () => {
    const classification = classifyRawCapture({
      ...row,
      content: [
        'Grooming decisions:',
        'discord:1512076060643168437 - Ignore',
        'agent-mail:msg_1b12zcem - agent-only memory',
        'agent-mail:msg_7x47tbbn - Promote to shared-team',
        'agent-mail:msg_yk3c6hf3 - project memory',
      ].join('\n'),
      metadata: { ...row.metadata, project: 'agent-runtime', source_type: 'discord', confidence: 'medium' },
    });

    expect(classification.action).toBe('auto_ignore');
    expect(classification.reason).toContain('operator grooming-decision reply');
  });

  it('auto-promotes project agent-mail as project context', () => {
    const classification = classifyRawCapture({
      ...row,
      content: 'Raw capture candidate.\nFrontDesk project decision text.',
      metadata: { ...row.metadata, project: 'frontdesk', source_type: 'agent_mail', confidence: 'medium' },
    });

    expect(classification.action).toBe('auto_promote_project');
    expect(classification.scope).toBe('project');
  });

  it('routes inbound runtime claude_prompt captures through normal private grooming', () => {
    const classification = classifyRawCapture({
      ...row,
      content: 'What tire sizes are on a 2019 Honda Insight Touring?',
      metadata: { ...row.metadata, project: 'agent-runtime', source_type: 'claude_prompt', confidence: 'medium' },
    });

    expect(classification.action).toBe('auto_promote_private');
    expect(classification.scope).toBe('private_agent');
  });

  it('routes inbound runtime Discord captures through normal private grooming', () => {
    const classification = classifyRawCapture({
      ...row,
      content: 'Traveling this week. No weighing until Friday.',
      metadata: { ...row.metadata, project: 'agent-runtime', source_type: 'discord', confidence: 'medium' },
    });

    expect(classification.action).toBe('auto_promote_private');
    expect(classification.scope).toBe('private_agent');
  });

  it('ignores legacy own-agent discord_reply raw captures after direct capture rollout', () => {
    const classification = classifyRawCapture({
      ...row,
      content: '2019 Honda Insight Touring runs 215/50R17 on 17x7 alloys.',
      metadata: { ...row.metadata, project: 'agent-runtime', source_type: 'discord_reply', confidence: 'medium' },
    });

    expect(classification.action).toBe('auto_ignore');
  });

  it('strips injected answer-context boilerplate before classification', () => {
    const classification = classifyRawCapture({
      ...row,
      content: '<answer_context><governed_memory>Result 1: shared_team source_of_truth memory body</governed_memory></answer_context>\n\nOkay',
      metadata: { ...row.metadata, project: 'agent-runtime', source_type: 'discord', confidence: 'medium' },
    });

    expect(classification.action).toBe('auto_ignore');
  });

  it('auto-ignores ordinary claude_hook tool telemetry', () => {
    const classification = classifyRawCapture({
      ...row,
      content: 'File: /tmp/foo.ts\nTool name: Edit',
      metadata: { ...row.metadata, project: 'agent-runtime', source_type: 'claude_hook', confidence: 'medium' },
    });

    expect(classification.action).toBe('auto_ignore');
  });

  it('auto-promotes ordinary non-runtime captures to private context', () => {
    const classification = classifyRawCapture({
      ...row,
      content: 'Raw capture candidate.\nEli should remember this local preference.',
      metadata: { ...row.metadata, project: 'ob1-memory', source_type: 'manual', confidence: 'medium' },
    });

    expect(classification.action).toBe('auto_promote_private');
    expect(classification.scope).toBe('private_agent');
  });

  it('drops a plain-reply phrase only when it is the whole message', () => {
    const action = (content: string) => classifyRawCapture({
      ...row,
      content,
      metadata: { ...row.metadata, project: 'agent-runtime', source_type: 'discord', confidence: 'medium' },
    }).action;

    for (const content of ['Are you online?', 'hey buddy', 'Hey buddy!', 'still in process.']) {
      expect(action(content), content).toBe('auto_ignore');
    }
    for (const content of [
      'Hey buddy, stop sending me the Freedom Boat Club reminders for good',
      'The refund is still in process, Chase said Jan 5',
      'The refund is still in process',
      'Are you online? Alison is allergic to shellfish, remember that',
    ]) {
      expect(action(content), content).toBe('auto_promote_private');
    }
  });

  it('commits the minimum Sprint 2 classifier eval fixture coverage', () => {
    expect(classifierEval.length).toBeGreaterThanOrEqual(20);
    const actions = new Set(classifierEval.map((item) => item.expected.action));
    expect(actions).toEqual(new Set(['auto_promote_project', 'needs_review', 'auto_ignore', 'auto_promote_private']));
    const sourceTypes = new Set(classifierEval.map((item) => item.source_type));
    expect(sourceTypes.has('agent_mail')).toBe(true);
    expect(sourceTypes.has('claude_prompt')).toBe(true);
    expect(sourceTypes.has('discord_reply')).toBe(true);
    expect(sourceTypes.size).toBeGreaterThanOrEqual(3);
  });
});
