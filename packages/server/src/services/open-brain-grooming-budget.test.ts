import { afterEach, describe, expect, it, vi } from 'vitest';
import { runBudgetedGrooming, type GroomingAlert } from './open-brain-grooming-budget.js';
import { fetchAllRawCapturesSince, type GroomingDigestState } from './open-brain-grooming-digest.js';
import type { GroomingRawCaptureRow } from './open-brain-grooming-review.js';
import { runScheduledGrooming } from './open-brain-grooming-schedule.js';

const callTool = vi.hoisted(() => vi.fn());
vi.mock('./open-brain-runtime.js', async (original) => ({
  ...await original<object>(),
  callOpenBrainTool: callTool,
  resolveOpenBrainGroomingConfig: () => ({ agentId: 'grooming-bot' }),
}));

const NOW = '2026-12-28T01:00:00.000Z';
const row = (id: string, source: string, hour: string): GroomingRawCaptureRow => ({
  id,
  created_at: `2026-12-27T${hour}:00:00.000Z`,
  content: `A durable project decision from ${id}.`,
  metadata: { owner_agent: 'eli', project: 'test', source_type: source, source_ref: `${source}:${id}` },
});

afterEach(() => { delete process.env.OPEN_BRAIN_GROOMING_CLASSIFIER_ENABLED; });

/** Real sorting over fake rows; `classify` stands in for the paid model. */
function setup(rows: GroomingRawCaptureRow[], remaining: number | Error, classify: () => Promise<any>, limit = 10, keyLimit = 5) {
  process.env.OPEN_BRAIN_GROOMING_CLASSIFIER_ENABLED = '1';
  const alerts: GroomingAlert[] = [];
  const sorted: string[] = [];
  const broken = { sorting: false };
  const model = vi.fn(classify);
  const fillVectors = vi.fn(async () => '{"filled":2}');
  const run = (state: GroomingDigestState, sendAlert = async (alert: GroomingAlert) => { alerts.push(alert); }) =>
    runBudgetedGrooming(state, NOW, {
      fillVectors,
      readBudget: async () => {
        if (remaining instanceof Error) throw remaining;
        return { remaining, limit: keyLimit };
      },
      groom: () => runScheduledGrooming({
        actorAgent: 'eli', generatedAtIso: NOW, limit,
        dependencies: {
          readState: () => state,
          fetchWaiting: async (since) => broken.sorting ? Promise.reject(new Error('memory service is down')) : rows.filter((item) => item.created_at >= since),
          fetchByIds: async () => [],
          classifyWithOpenBrain: model,
          applyItem: async (item) => { sorted.push(item.id); return 'promoted'; },
          patchMetadata: async () => undefined,
        },
      }),
      sendAlert,
    });
  return { alerts, sorted, model, fillVectors, broken, run };
}
const keep = async () => ({ action: 'auto_promote_project', scope: 'project', reason: 'durable' });
const down = async () => { throw new Error('OpenRouter classifier failed: 402'); };
const since = { lastRunIso: '2026-12-27T00:00:00.000Z' };

describe('budgeted grooming', () => {
  it('reads every page, so Discord messages past the first 200 rows are seen', async () => {
    const page = (rows: unknown[], next_cursor: unknown) => ({ text: JSON.stringify({ rows, next_cursor }) });
    callTool
      .mockResolvedValueOnce(page([row('a', 'agent_mail', '10')], { created_at: 'T', id: 'a' }))
      .mockResolvedValueOnce(page([row('b', 'discord', '11')], null));
    expect((await fetchAllRawCapturesSince('S')).map((item) => item.id)).toEqual(['a', 'b']);
    expect(callTool.mock.calls[1]![2]).toMatchObject({ since: 'S', after_created_at: 'T', after_id: 'a' });
  });

  it('never calls the model when a run could take the key below the floor', async () => {
    const low = setup([row('a', 'discord', '10')], 0.069, keep);
    const outcome = await low.run(since);
    expect(low.model).not.toHaveBeenCalled();
    expect(outcome.result).toBeNull();
    expect(outcome.skipped).toContain('0.069 dollars left');
    expect(outcome.failed).toBe(false);

    const enough = setup([row('a', 'discord', '10')], 0.071, keep);
    await enough.run(since);
    expect(enough.model).toHaveBeenCalledTimes(1);
  });

  it('fills in missing vectors down to the floor and not below it, and sorts even when that fails', async () => {
    const low = setup([row('a', 'discord', '10')], 0.05, keep);
    expect(await low.run(since)).toMatchObject({ vectors: '{"filled":2}', result: null });
    const below = setup([], 0.049, keep);
    await below.run(since);
    expect(below.fillVectors).not.toHaveBeenCalled();
    const unknown = setup([], new Error('500'), keep);
    await unknown.run(since);
    expect(unknown.fillVectors).not.toHaveBeenCalled();

    const broken = setup([row('a', 'discord', '10')], 4, keep);
    broken.fillVectors.mockRejectedValueOnce(new Error('tool missing'));
    const outcome = await broken.run(since);
    expect(outcome.vectors).toContain('tool missing');
    expect(broken.sorted).toEqual(['a']);
  });

  it('sorts Discord first, then newest mail, and never moves past a row still waiting', async () => {
    const rows = [row('old-mail', 'agent_mail', '08'), row('discord', 'discord', '09'), row('mid-mail', 'agent_mail', '10'), row('new-mail', 'agent_mail', '11')];
    const s = setup(rows, 4, keep, 2);
    const first = await s.run(since);
    expect(s.sorted).toEqual(['discord', 'new-mail']);
    expect(first.result?.nextSinceIso).toBe(rows[0]!.created_at);

    rows.splice(0, 4, rows[0]!, rows[2]!);
    const second = await s.run({ lastRunIso: first.result!.nextSinceIso });
    expect(s.sorted).toEqual(['discord', 'new-mail', 'mid-mail', 'old-mail']);
    expect(second.result?.nextSinceIso).toBe('2026-12-27T10:00:00.000Z');
  });

  it('does not let rows queued for retry use up the places for new ones', async () => {
    const s = setup([row('failed', 'discord', '12'), row('new', 'agent_mail', '10')], 4, keep, 1);
    await s.run({ ...since, retryQueue: [{ rowId: 'failed', sourceRef: 'discord:failed', attempts: 1, stage: 'classifier', lastError: 'x' }] });
    expect(s.sorted).toEqual(['new']);
  });

  it('mails once and fails from the third bad run, then resets after a good one', async () => {
    const s = setup([row('a', 'agent_mail', '10')], 4, down);
    expect((await s.run({ ...since, classifierFailureCycles: 1 })).failed).toBe(false);
    expect(s.alerts).toHaveLength(0);
    const third = await s.run({ ...since, classifierFailureCycles: 2 });
    expect(third.failed).toBe(true);
    expect(s.alerts.map((alert) => alert.subject)).toEqual(['Memory sorter: three bad runs in a row']);
    expect(s.alerts[0]!.body).toContain('402');
    const fourth = await s.run({ ...since, classifierFailureCycles: 3, alertsSent: third.alertsSent });
    expect(fourth.failed).toBe(true);
    expect(s.alerts).toHaveLength(1);

    const good = await setup([row('a', 'agent_mail', '10')], 4, keep).run({ ...since, classifierFailureCycles: 4, alertsSent: third.alertsSent });
    expect(good).toMatchObject({ failed: false, classifierFailureCycles: 0 });
    expect(good.alertsSent).toEqual({});
  });

  it('counts a sorting step that throws as a bad run and keeps the place marker', async () => {
    const s = setup([row('a', 'discord', '10')], 4, keep);
    s.broken.sorting = true;
    const outcome = await s.run({ ...since, classifierFailureCycles: 2 });
    expect(outcome).toMatchObject({ result: null, classifierFailureCycles: 3, failed: true });
    expect(s.alerts[0]!.body).toContain('memory service is down');
  });

  it('does not report old failures again when a run is skipped to save money', async () => {
    const s = setup([], 0.06, keep);
    const outcome = await s.run({ ...since, classifierFailureCycles: 15, alertsSent: { lowBudget: '2026-12:5' } });
    expect(outcome).toMatchObject({ failed: false, classifierFailureCycles: 15 });
    expect(s.alerts).toHaveLength(0);
  });

  it('mails once when filling in vectors fails three runs in a row, and starts over after a good one', async () => {
    const s = setup([], 4, keep);
    s.fillVectors.mockResolvedValue('{"stopped":"503"}');
    expect((await s.run({ ...since, vectorFailureCycles: 1 })).failed).toBe(false);
    const third = await s.run({ ...since, vectorFailureCycles: 2 });
    expect(third).toMatchObject({ failed: true, vectorFailureCycles: 3 });
    s.fillVectors.mockRejectedValue(new Error('tool missing'));
    const fourth = await s.run({ ...since, vectorFailureCycles: 3, alertsSent: third.alertsSent });
    expect(fourth).toMatchObject({ failed: true, vectorFailureCycles: 4 });
    expect(s.alerts).toHaveLength(1);
    s.fillVectors.mockResolvedValue('{"stopped":null}');
    const good = await s.run({ ...since, vectorFailureCycles: 4, alertsSent: third.alertsSent });
    expect(good).toMatchObject({ failed: false, vectorFailureCycles: 0 });
    expect(good.alertsSent).toEqual({});

    const skipped = setup([], 0.01, keep);
    expect(await skipped.run({ ...since, vectorFailureCycles: 3 })).toMatchObject({ failed: false, vectorFailureCycles: 3 });
  });

  it('counts an unreadable balance as a bad run and does not sort', async () => {
    const s = setup([row('a', 'discord', '10')], new Error('OpenRouter key check failed: 500'), keep);
    const outcome = await s.run({ ...since, classifierFailureCycles: 2 });
    expect(s.model).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ classifierFailureCycles: 3, failed: true });
    expect(s.alerts[0]!.body).toContain('500');
  });

  it('reports rows set aside without a vector, again only when there are more', async () => {
    const s = setup([], 4, keep);
    s.fillVectors.mockResolvedValue('{"set_aside_total":2}');
    const outcome = await s.run(since);
    expect(s.alerts.map((alert) => alert.body.slice(0, 16))).toEqual(['2 saved messages']);
    await s.run({ ...since, alertsSent: outcome.alertsSent });
    s.fillVectors.mockResolvedValue('{"set_aside_total":1}');
    await s.run({ ...since, alertsSent: outcome.alertsSent });
    expect(s.alerts).toHaveLength(1);
    s.fillVectors.mockResolvedValue('{"set_aside_total":3}');
    await s.run({ ...since, alertsSent: outcome.alertsSent });
    expect(s.alerts).toHaveLength(2);
  });

  it('warns once a month below 20 percent of the limit', async () => {
    const s = setup([], 0.99, keep);
    const outcome = await s.run(since);
    expect(s.alerts.map((alert) => alert.subject)).toEqual(['Memory key: less than 20 percent of the monthly limit is left']);
    await s.run({ ...since, alertsSent: outcome.alertsSent });
    expect(s.alerts).toHaveLength(1);
    await s.run({ ...since, alertsSent: { lowBudget: '2026-11:5' } });
    expect(s.alerts).toHaveLength(2);
    const raised = setup([], 1.9, keep, 10, 10);
    await raised.run({ ...since, alertsSent: outcome.alertsSent });
    expect(raised.alerts).toHaveLength(1);
    const fine = setup([], 1, keep);
    await fine.run(since);
    expect(fine.alerts).toHaveLength(0);
  });

  it('reports a retired main model once, but not a passing error', async () => {
    const answered = (error: string) => async () => ({ ...await keep(), classifier: { model: 'backup/b', primary_failure: { model: 'main/a', error } } });
    const s = setup([row('a', 'discord', '10')], 4, answered('OpenRouter classifier failed: 404 gone'));
    const outcome = await s.run(since);
    expect(s.alerts[0]!.body).toContain('main/a');
    await s.run({ ...since, alertsSent: outcome.alertsSent });
    expect(s.alerts).toHaveLength(1);
    const busy = setup([row('a', 'discord', '10')], 4, answered('OpenRouter classifier failed: 503 busy'));
    await busy.run(since);
    expect(busy.alerts).toHaveLength(0);
  });

  it('fails the run and tries again when an alert cannot be delivered', async () => {
    const s = setup([], 0.5, keep);
    const outcome = await s.run(since, async () => { throw new Error('mail is down'); });
    expect(outcome.failed).toBe(true);
    expect(outcome.alertsSent.lowBudget).toBeUndefined();
  });
});
