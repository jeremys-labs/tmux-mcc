import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sendOperatorMail } from './open-brain-runtime-health-monitor.js';

// The real agent-mail with its real guard, and a mail folder of its own.
const BIN = path.resolve(import.meta.dirname, '../../../node_modules/.bin');
let folder: string;

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-mail-'));
  vi.stubEnv('PATH', `${BIN}:${process.env.PATH}`);
  vi.stubEnv('DEFERRAL_GUARD_JOURNAL', path.join(folder, 'guard.jsonl'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(folder, { recursive: true, force: true });
});

it('a finding arrives, whatever its error text says', async () => {
  const body = 'isla: delivery failed, the bridge says retry in 2 hours';
  const env = { ...process.env, AGENT_MAIL_DIR: path.join(folder, 'mail') };
  const fromAnAgent = spawnSync('agent-mail', ['send', '--from', 'marcus', '--to', 'isla', '--type', 'note', '--subject', 's', '--body', body], { env, encoding: 'utf8' });
  expect(fromAnAgent).toMatchObject({ status: 2, stderr: expect.stringContaining('agent-time rule') });
  await sendOperatorMail({ to: 'isla', subject: 'runtime monitor: 1 finding(s)', body, mailDir: env.AGENT_MAIL_DIR });
  expect(execFileSync('agent-mail', ['inbox', '--agent', 'isla'], { env, encoding: 'utf8' })).toContain(body);
});
