import { execFileSync, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { dailyReport } from './conversation-report.js';
import { mailGroomingAlert, runBudgetedGrooming, type GroomingAlert } from './open-brain-grooming-budget.js';
import { keepUntilSaved, resendUnsaved } from './unsaved-memories.js';

// The real agent-mail with its real guard, and a mail folder of its own: a made-up mail command takes anything.
const BIN = path.resolve(import.meta.dirname, '../../../../node_modules/.bin');
let folder: string;

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'automatic-mail-'));
  vi.stubEnv('PATH', `${BIN}:${process.env.PATH}`);
  vi.stubEnv('AGENT_MAIL_DIR', path.join(folder, 'mail'));
  vi.stubEnv('DEFERRAL_GUARD_JOURNAL', path.join(folder, 'guard.jsonl'));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  fs.rmSync(folder, { recursive: true, force: true });
});

const inbox = () => execFileSync('agent-mail', ['inbox', '--agent', 'isla'], { encoding: 'utf8' });
/** What happens to the same text when an agent writes it. */
const fromAnAgent = ({ subject, body }: GroomingAlert) =>
  spawnSync('agent-mail', ['send', '--from', 'eli', '--to', 'isla', '--type', 'note', '--subject', subject, '--body', body], { encoding: 'utf8' });

it('the daily report arrives, whatever a fact to decide says', async () => {
  const now = new Date('2026-12-30T13:10:00Z');
  fs.mkdirSync(path.join(folder, 'judged'));
  fs.writeFileSync(path.join(folder, 'judged', 'k.json'), JSON.stringify({ key: 'k', owner: 'eli', judgedAt: now.toISOString(), messages: [], ids: [],
    plan: { save: [], review: [{ text: 'The drive to Midlands takes about 4 hours', reason: 'unclear', from: ['m'] }] } }));
  const report = dailyReport(folder, [], now);
  expect(fromAnAgent(report)).toMatchObject({ status: 2, stderr: expect.stringContaining('agent-time rule') });
  await mailGroomingAlert(report);
  expect(inbox()).toContain('The drive to Midlands takes about 4 hours');
});

it('the sorter alert arrives, whatever the error says', async () => {
  const sent: GroomingAlert[] = [];
  const outcome = await runBudgetedGrooming({ classifierFailureCycles: 2 } as never, '2026-12-30T13:10:00Z', {
    fillVectors: async () => '{}',
    readBudget: async () => ({ remaining: 10, limit: 10 }),
    groom: async () => { throw new Error('refused, retry in 2 hours'); },
    sendAlert: async (alert) => { sent.push(alert); await mailGroomingAlert(alert); },
  });
  expect(outcome.alertsSent.failing).toBe('yes');
  expect(fromAnAgent(sent[0]).status).toBe(2);
  expect(inbox()).toContain('retry in 2 hours');
});

it('the mail about failed saves arrives, whatever OB1 answers', async () => {
  vi.stubEnv('UNSAVED_MEMORIES_DIR', path.join(folder, 'unsaved'));
  vi.useFakeTimers({ now: Date.parse('2026-12-01T12:00:00Z'), toFake: ['Date'] });
  keepUntilSaved({ agent_id: 'eli', source_ref: 'r', content: 'tea' });
  vi.useRealTimers();
  const sent: GroomingAlert[] = [];
  for (let run = 0; run < 3; run++) {
    await resendUnsaved(async () => { throw new Error('refused, retry in 2 hours'); }, async (alert) => { sent.push(alert); await mailGroomingAlert(alert); });
  }
  expect(sent).toHaveLength(1);
  expect(fromAnAgent(sent[0]).status).toBe(2);
  expect(inbox()).toContain('retry in 2 hours');
});
