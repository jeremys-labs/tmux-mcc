import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { conversationsOf, runConversationJob, spentToday, type WaitingMessage } from './conversation-job.js';
import { dailyReport } from './conversation-report.js';

let folder: string;
beforeEach(() => { folder = fs.mkdtempSync(path.join(os.tmpdir(), 'conversations-')); fs.mkdirSync(path.join(folder, 'waiting')); });
afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));

const NOW = new Date('2026-12-31T20:00:00Z');
const HOUR = 3600, noon = Date.parse('2026-12-31T12:00:00Z') / 1000;
const message = (id: string, extra: Partial<WaitingMessage> = {}): WaitingMessage => ({ id, channel: 'c1', root: null, owner: 'eli', author: 'Jeremy', at: noon, text: `I like ${id}`, ...extra });
const leave = (...messages: WaitingMessage[]) => messages.forEach((item) => fs.writeFileSync(path.join(folder, 'waiting', `${item.id}.json`), JSON.stringify(item)));
const waiting = () => fs.readdirSync(path.join(folder, 'waiting')).map((name) => name.replace('.json', '')).sort();
const complete = (value: unknown) => ({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(value) } }] });

/** The model keeps one fact for each message, and the check agrees with all of them. */
function setup(options: { cost?: number | null; keyLeft?: number | Error } = {}) {
  const saved: { owner: string; content: string; sourceRef: string }[] = [];
  const ask = vi.fn(async (_model: string, question: { content: string }[]): Promise<{ response: unknown; cost: number | null }> => {
    const { messages, notes } = JSON.parse(question[1].content);
    const answer = notes
      ? { checks: notes.map((note: { n: number }) => ({ fact: note.n, right: true, text: null, why: null })) }
      : { facts: messages.map((item: { n: number; text: string }) => ({ text: item.text.replace('I like', 'Jeremy likes'), from: [item.n], topic: 't', understood: true, lasting: true, anothers_wish: false, sensitive: item.text.includes('private') })) };
    return { response: complete(answer), cost: options.cost === undefined ? 0.004 : options.cost };
  });
  const save = vi.fn(async (owner: string, fact: { content: string; sourceRef: string }) => { saved.push({ owner, ...fact }); });
  const keyLeft = vi.fn(async () => { if (options.keyLeft instanceof Error) throw options.keyLeft; return options.keyLeft ?? 9; });
  const run = (now = NOW) => runConversationJob({ folder, now: () => now, agentNames: ['Eli'], keyLeft, ask, save });
  return { saved, ask, save, keyLeft, run };
}

it('every saved fact carries the ids of the messages it rests on', async () => {
  leave(message('tea'), message('jazz', { at: noon + 60 }));
  const { saved, run } = setup();
  expect(await run()).toMatchObject({ judged: 1, saved: 2, waiting: 0, stopped: null, errors: [] });
  expect(saved.map((fact) => fact.sourceRef)).toEqual(['buzz:c1:tea', 'buzz:c1:jazz']);
  expect(saved[0].content).toBe('Jeremy likes tea\n(Jeremy to eli in Buzz, 2026-12-31 07:00 ET, message tea)');
});

it('a conversation waits until it has been quiet for an hour', async () => {
  leave(message('tea', { at: NOW.getTime() / 1000 - HOUR + 60 }));
  const { ask, run } = setup();
  expect(await run()).toMatchObject({ judged: 0, waiting: 1 });
  expect(ask).not.toHaveBeenCalled();
});

it('a thread stays together with the message that started it, and other talk does not join', () => {
  const start = message('start'), answer = message('answer', { root: 'start', at: noon + 5 * HOUR });
  const other = message('other', { at: noon + 60 }), later = message('later', { at: noon + 60 + HOUR + 1 }), elsewhere = message('elsewhere', { channel: 'c2' });
  expect(conversationsOf([answer, other, start, later, elsewhere]).map((item) => item.messages.map((m) => m.id)).sort())
    .toEqual([['elsewhere'], ['later'], ['other'], ['start', 'answer']].sort());
  const long = Array.from({ length: 41 }, (_, n) => message(`m${String(n).padStart(2, '0')}`, { root: 'r', at: noon + n }));
  expect(conversationsOf(long).map((item) => item.messages.length)).toEqual([40, 1]);
});

it('stops at the daily limit, keeps the rest, and goes on the next day', async () => {
  leave(...Array.from({ length: 30 }, (_, n) => message(`m${String(n).padStart(2, '0')}`, { channel: `c${n}`, at: noon + n })));
  const { ask, run } = setup({ cost: 0.01 });
  const first = await run();
  expect(first).toMatchObject({ stopped: 'the daily limit is reached', errors: [] });
  const paid = ask.mock.calls.length;
  // 15 questions of 1 cent. The eighth conversation needs two and gets one: it stops there and stays waiting.
  expect(paid).toBe(15);
  expect(spentToday(folder, NOW)).toBeCloseTo(0.15);
  expect(first.judged).toBe(7);
  expect(first.judged + first.waiting).toBe(30);
  await run();
  expect(ask).toHaveBeenCalledTimes(paid);
  // 11 PM and 1 AM in Charlotte are two days, although both are January 1 in UTC.
  expect((await run(new Date('2027-01-01T04:00:00Z'))).judged).toBe(0);
  expect((await run(new Date('2027-01-01T06:00:00Z'))).judged).toBeGreaterThan(0);
});

it('counts a call of unknown cost, and one whose answer is useless', async () => {
  leave(message('tea'));
  const { ask, run } = setup({ cost: null });
  ask.mockImplementationOnce(async () => ({ response: { choices: [{ finish_reason: 'length' }] }, cost: 0.03 }));
  await run();
  expect(spentToday(folder, NOW)).toBeCloseTo(0.03 + (ask.mock.calls.length - 1) * 0.05);
});

it('asks nothing when less than 2 dollars are left, or when the balance is unknown', async () => {
  leave(message('tea'));
  for (const keyLeft of [1.99, new Error('down')]) {
    const { ask, run } = setup({ keyLeft });
    expect((await run()).stopped).toMatch(/2 dollars|balance/);
    expect(ask).not.toHaveBeenCalled();
    expect(waiting()).toEqual(['tea']);
  }
  expect((await setup({ keyLeft: 2 }).run()).judged).toBe(1);
});

it('looks at the balance again before each conversation', async () => {
  leave(message('tea'), message('jazz', { channel: 'c2', at: noon + 1 }));
  const { keyLeft, run } = setup();
  keyLeft.mockResolvedValueOnce(2.01).mockResolvedValueOnce(1.99);
  expect(await run()).toMatchObject({ judged: 1, waiting: 1 });
});

it('a run that breaks off while saving goes on without paying again or saving twice', async () => {
  leave(message('tea'), message('jazz', { at: noon + 60 }));
  const { saved, ask, save, run } = setup();
  save.mockImplementationOnce(async (owner, fact) => { saved.push({ owner, ...fact }); }).mockRejectedValueOnce(new Error('memory is down'));
  expect((await run()).errors).toHaveLength(1);
  expect(waiting()).toEqual([]);
  const paid = ask.mock.calls.length;
  expect(await run()).toMatchObject({ saved: 1, errors: [] });
  expect(ask).toHaveBeenCalledTimes(paid);
  expect(saved.map((fact) => fact.sourceRef)).toEqual(['buzz:c1:tea', 'buzz:c1:jazz']);
});

it('memory being down does not count against the conversation', async () => {
  leave(message('tea'));
  const { save, run } = setup();
  save.mockRejectedValue(new Error('memory is down'));
  for (let n = 0; n < 4; n++) await run();
  save.mockResolvedValue(undefined);
  expect(await run()).toMatchObject({ saved: 1, errors: [] });
});

it('a conversation that keeps failing is set aside and does not hold up the others', async () => {
  leave(message('bad'), message('good', { channel: 'c2', at: noon + 1 }));
  const { ask, run } = setup();
  const answer = ask.getMockImplementation()!;
  ask.mockImplementation(async (model, question) => question[1].content.includes('I like bad') ? { response: {}, cost: 0.001 } : answer(model, question));
  expect(await run()).toMatchObject({ judged: 1, waiting: 1 });
  await run(); await run();
  const paid = ask.mock.calls.length;
  await run();
  expect(ask).toHaveBeenCalledTimes(paid);
  expect(dailyReport(folder, [], NOW).body).toContain('set aside:** bad');
});

it('a late answer in a thread is read with what came before, and what is already saved', async () => {
  leave(message('start'), message('second', { root: 'start', at: noon + 1 }));
  const { ask, run } = setup();
  await run();
  leave(message('late', { root: 'start', at: noon + 3 * HOUR }));
  ask.mockClear();
  await run();
  const question = ask.mock.calls[0][1][1].content;
  expect(question).toContain('I like start');
  expect(question).toContain('Jeremy likes start');
  expect(JSON.parse(question).messages).toHaveLength(1);
});

it('a message delivered again after it was judged is not judged twice', async () => {
  leave(message('tea'));
  const { ask, run } = setup();
  await run();
  const paid = ask.mock.calls.length;
  leave(message('tea'));
  expect(await run()).toMatchObject({ judged: 0, waiting: 0 });
  expect(ask).toHaveBeenCalledTimes(paid);
});

it('a password is taken out before anything is sent or kept', async () => {
  leave(message('tea', { text: 'I like tea. password: Hunter2Horse99', before: 'token=abcdEFGH12345678' }));
  const { ask, run } = setup();
  // Already on the first run, also while the conversation is still going on.
  await run(new Date((noon + 60) * 1000));
  expect(fs.readFileSync(path.join(folder, 'waiting', 'tea.json'), 'utf8')).not.toMatch(/Hunter2Horse99|abcdEFGH12345678/);
  await run();
  const kept = path.join(folder, 'judged', 'tea.json');
  for (const text of [JSON.stringify(ask.mock.calls), fs.readFileSync(kept, 'utf8')]) expect(text).not.toMatch(/Hunter2Horse99|abcdEFGH12345678/);
  expect(fs.statSync(kept).mode & 0o077).toBe(0);
});

it('the daily report counts what is missing and shows each review item until its mail is out', async () => {
  leave(message('tea'), message('private', { at: noon + 1 }));
  await setup().run();
  const ts = NOW.getTime() / 1000 - 60;
  const leftOut = { ts, event: 'conversation_left_out', id: 'job', channel: '0fba9456-x', reason: 'left out on purpose' };
  const log = [
    ...['tea', 'private', 'job', 'gone'].flatMap((id) => [{ ts, event: 'receipt_reacted', id }, { ts, event: 'receipt_failed', id }]),
    { ts, event: 'conversation_recorded', id: 'tea' }, { ts, event: 'conversation_recorded', id: 'private' }, leftOut, leftOut,
    { ts: ts - 90_000, event: 'receipt_reacted', id: 'old' },
  ];
  const report = dailyReport(folder, log, NOW);
  expect(report.body).toContain('4 received, 2 stored for review, 1 left out on purpose, 1 missing');
  expect(report.body).toContain('Missing: gone');
  expect(report.body).toContain('- 1: left out on purpose (channel 0fba9456)');
  expect(dailyReport(folder, log, NOW).body).toContain('Jeremy likes private');
  report.done();
  expect(dailyReport(folder, log, NOW).body).not.toContain('Jeremy likes private');
});
