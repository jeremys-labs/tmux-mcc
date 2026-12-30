import { execFileSync, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { dailyReport } from './conversation-report.js';
import { mailGroomingAlert, runBudgetedGrooming } from './open-brain-grooming-budget.js';
import { keepUntilSaved, resendUnsaved } from './unsaved-memories.js';

// The real agent-mail with its real guard, and a mail folder of its own: a made-up mail command takes anything.
const BIN = path.resolve(import.meta.dirname, '../../../../node_modules/.bin');
const NOW = new Date('2026-12-30T13:10:00Z');
const REFUSED = 'retry in 2 hours\nor I\'ll fix it tomorrow';
let folder: string;

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'automatic-mail-'));
  vi.stubEnv('PATH', `${BIN}:${process.env.PATH}`);
  vi.stubEnv('AGENT_MAIL_DIR', path.join(folder, 'mail'));
  vi.stubEnv('DEFERRAL_GUARD_JOURNAL', path.join(folder, 'guard.jsonl'));
  vi.stubEnv('UNSAVED_MEMORIES_DIR', path.join(folder, 'unsaved'));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  fs.rmSync(folder, { recursive: true, force: true });
});

const arrived = () => (JSON.parse(execFileSync('agent-mail', ['inbox', '--agent', 'isla'], { encoding: 'utf8' })) as Array<{ bodyMd: string }>).map((mail) => mail.bodyMd);
const put = (name: string, value: unknown) => {
  fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
  fs.writeFileSync(path.join(folder, name), JSON.stringify(value));
};

it('agent-mail refuses the text these tests use when it is not quoted', () => {
  const { status, stderr } = spawnSync('agent-mail', ['send', '--from', 'eli', '--to', 'isla', '--type', 'note', '--subject', 's', '--body', REFUSED], { encoding: 'utf8' });
  expect([status, stderr]).toEqual([2, expect.stringMatching(/2 hours[\s\S]*tomorrow|tomorrow[\s\S]*2 hours/)]);
});

it.each([
  ['a fact to decide', () => put('judged/k.json', { key: 'k', owner: 'eli', judgedAt: NOW.toISOString(), messages: [], ids: [], plan: { save: [], review: [{ text: REFUSED, reason: REFUSED, from: ['m'] }] } }), []],
  ['the error of the last run', () => put('last-run', { at: NOW.toISOString(), stopped: REFUSED, errors: [REFUSED] }), []],
  ['the reason a message was not recorded', () => {}, [{ ts: NOW.getTime() / 1000 - 60, event: 'conversation_not_recorded', id: 'm', channel: 'c', reason: REFUSED }]],
])('the daily report arrives with "2 hours" in %s', async (_, prepare, log) => {
  prepare();
  await mailGroomingAlert(dailyReport(folder, log, NOW));
  expect(arrived()).toEqual([expect.stringContaining('retry in 2 hours')]);
});

it('the sorter and search-vector alerts arrive with "2 hours" in the error', async () => {
  const outcome = await runBudgetedGrooming({ classifierFailureCycles: 2, vectorFailureCycles: 2 } as never, NOW.toISOString(), {
    fillVectors: async () => { throw new Error(REFUSED); },
    readBudget: async () => ({ remaining: 10, limit: 10 }),
    groom: async () => { throw new Error(REFUSED); },
    sendAlert: mailGroomingAlert,
  });
  expect(outcome.alertsSent).toEqual({ failing: 'yes', vectors: 'yes' });
  expect(arrived()).toEqual([expect.stringContaining('retry in 2 hours'), expect.stringContaining('retry in 2 hours')]);
});

it('the mail about failed saves arrives with "2 hours" in OB1\'s answer', async () => {
  vi.useFakeTimers({ now: Date.parse('2026-12-01T12:00:00Z'), toFake: ['Date'] });
  keepUntilSaved({ agent_id: 'eli', source_ref: 'r', content: 'tea' });
  vi.useRealTimers();
  for (let run = 0; run < 3; run++) await resendUnsaved(async () => { throw new Error(REFUSED); }, mailGroomingAlert);
  expect(arrived()).toEqual([expect.stringContaining('retry in 2 hours')]);
});
