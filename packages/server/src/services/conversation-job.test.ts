import { spawn } from 'child_process';
import { once } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { writeCopy, type SavedCopy } from './conversation-folder.js';
import { conversationsOf, NoAnswer, runConversationJob, ServiceDown, spentToday, switchJob, type WaitingMessage } from './conversation-job.js';
import { dailyReport, keepFact, listSaved, removeSaved } from './conversation-report.js';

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
  const save = vi.fn(async (owner: string, fact: { content: string; sourceRef: string }) => { saved.push({ owner, ...fact }); return `id-${fact.sourceRef.split(':')[2]}`; });
  const keyLeft = vi.fn(async () => { if (options.keyLeft instanceof Error) throw options.keyLeft; return options.keyLeft ?? 9; });
  const setCopy = vi.fn(async (_agent: string, _memory: string, _hidden: boolean) => undefined);
  const run = (now = NOW) => runConversationJob({ folder, now: () => now, agentNames: ['Eli'], keyLeft, ask, save, setCopy });
  return { saved, ask, save, keyLeft, setCopy, run };
}

it('every saved fact carries the ids of the messages it rests on', async () => {
  leave(message('tea'), message('jazz', { at: noon + 60 }));
  const { saved, run } = setup();
  expect(await run()).toMatchObject({ judged: 1, saved: 2, waiting: 0, stopped: null, errors: [] });
  expect(saved.map((fact) => fact.sourceRef)).toEqual(['buzz-conversation:c1:tea', 'buzz-conversation:c1:jazz']);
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

it.each([
  ['just under 2 dollars', 1.999, 0], ['exactly 2 dollars', 2, 1], ['just over 2 dollars', 2.001, 1],
  ['the balance cannot be read', new Error('down'), 0], ['the balance is not a number', NaN, 0],
])('key: %s', async (_name, keyLeft, judged) => {
  leave(message('tea'));
  const { ask, run } = setup({ keyLeft });
  const outcome = await run();
  expect(outcome.judged).toBe(judged);
  expect(ask.mock.calls.length > 0).toBe(judged > 0);
  expect(waiting()).toEqual(judged ? [] : ['tea']);
  if (!judged) expect(outcome.stopped).toMatch(/2 dollars|balance/);
});

it.each([['just under 15 cents', '0.1499', true], ['exactly 15 cents', '0.15', false], ['the amount cannot be read', 'broken', false], ['the amount is not a number', '"x"', false]])(
  'day: %s', async (_name, spent, asks) => {
    leave(message('tea'));
    fs.mkdirSync(path.join(folder, 'spent'));
    fs.writeFileSync(path.join(folder, 'spent', '2026-12-31.json'), spent);
    const { ask, run } = setup();
    const outcome = await run();
    expect(ask.mock.calls.length).toBe(asks ? 1 : 0);
    expect(outcome.stopped).toMatch(/daily limit|could not be read/);
    expect(dailyReport(folder, [], NOW).body).toContain('of 15 cents');
    expect(waiting()).toEqual(['tea']);
  });

it('what waited for the next day is judged and saved once', async () => {
  leave(message('tea'), message('jazz', { channel: 'c2', at: noon + 1 }));
  const { saved, run } = setup({ cost: 0.08 });
  expect(await run()).toMatchObject({ judged: 1, waiting: 1, stopped: 'the daily limit is reached' });
  const tomorrow = new Date('2027-01-01T12:00:00Z');
  expect(await run(tomorrow)).toMatchObject({ judged: 1, waiting: 0 });
  await run(tomorrow); await run(new Date('2027-01-02T12:00:00Z'));
  expect(saved.map((fact) => fact.sourceRef)).toEqual(['buzz-conversation:c1:tea', 'buzz-conversation:c2:jazz']);
});

it('switched off it neither asks nor saves, and afterwards it goes on where it was', async () => {
  leave(message('tea'), message('jazz', { at: noon + 60 }), message('rain', { channel: 'c2', at: noon + 61 }));
  const { ask, save, run } = setup();
  save.mockRejectedValue(new Error('memory is down'));
  const answer = ask.getMockImplementation()!;
  // Switched off in the middle of a run.
  ask.mockImplementation(async (model, question) => { switchJob(folder, false); return answer(model, question); });
  expect(await run()).toMatchObject({ judged: 1, stopped: 'switched off' });
  save.mockClear(); ask.mockClear();
  expect(await run()).toMatchObject({ judged: 0, saved: 0, waiting: 1, stopped: 'switched off' });
  expect(ask).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
  expect(dailyReport(folder, [], NOW).body).toContain('The job is switched off');
  switchJob(folder, true);
  ask.mockImplementation(answer);
  save.mockImplementation(async (_owner, fact) => `id-${fact.sourceRef}`);
  expect(await run()).toMatchObject({ judged: 1, saved: 3, waiting: 0, stopped: null });
});

it('lists each saved fact with its messages, and takes back one or all', async () => {
  leave(message('tea'), message('private', { at: noon + 1 }), message('jazz', { channel: 'c2', at: noon + 2, owner: 'nova' }));
  await setup().run();
  const list = listSaved(folder, '2026-12-31');
  expect(list).toContain('2 conversations, 2 facts saved');
  expect(list).toContain('> tea, Jeremy, 2026-12-31 07:00 ET: I like tea');
  expect(list).toContain('- saved: Jeremy likes tea [from tea; memory id-tea]');
  expect(list).toMatch(/- to decide, \w{8}: Jeremy likes private/);
  expect(listSaved(folder, '2027-01-01')).toContain('0 conversations');

  const reject = vi.fn(async () => undefined), setCopy = async () => undefined;
  expect(await removeSaved(folder, 'id-tea', reject, setCopy)).toMatchObject({ removed: 1 });
  expect(listSaved(folder)).toContain('- REMOVED: Jeremy likes tea');
  expect(await removeSaved(folder, 'all', reject, setCopy)).toMatchObject({ removed: 1 });
  expect(await removeSaved(folder, 'all', reject, setCopy)).toMatchObject({ removed: 0 });
  expect(reject.mock.calls).toEqual([['eli', 'id-tea'], ['nova', 'id-jazz']]);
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
  save.mockImplementationOnce(async (owner, fact) => { saved.push({ owner, ...fact }); return `id-${fact.sourceRef.split(':')[2]}`; }).mockRejectedValueOnce(new Error('memory is down'));
  expect((await run()).errors).toHaveLength(1);
  expect(waiting()).toEqual([]);
  const paid = ask.mock.calls.length;
  expect(await run()).toMatchObject({ saved: 1, errors: [] });
  expect(ask).toHaveBeenCalledTimes(paid);
  expect(saved.map((fact) => fact.sourceRef)).toEqual(['buzz-conversation:c1:tea', 'buzz-conversation:c1:jazz']);
});

it('memory being down does not count against the conversation', async () => {
  leave(message('tea'));
  const { save, run } = setup();
  save.mockRejectedValue(new Error('memory is down'));
  for (let n = 0; n < 4; n++) await run();
  save.mockResolvedValue('id-tea');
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

it('an outage ends the run and is not held against any conversation', async () => {
  leave(message('tea'), message('jazz', { channel: 'c2', at: noon + 1 }));
  const { ask, run } = setup();
  const answer = ask.getMockImplementation()!;
  ask.mockImplementation(async () => { throw new ServiceDown('OpenRouter: 503', 0); });
  for (let n = 1; n <= 4; n++) {
    expect(await run()).toMatchObject({ judged: 0, waiting: 2, setAside: 0, stopped: 'OpenRouter is not answering', errors: ['OpenRouter: 503'] });
    expect(ask).toHaveBeenCalledTimes(2 * n);
  }
  expect(spentToday(folder, NOW)).toBe(0);
  expect(dailyReport(folder, [], NOW).body).toContain('OpenRouter is not answering; OpenRouter: 503');
  ask.mockImplementation(answer);
  expect(await run()).toMatchObject({ judged: 2, waiting: 0 });
});

/** Flags every question that contains one of these words, like a moderation filter. */
function flag(ask: ReturnType<typeof setup>['ask'], ...words: string[]) {
  const answer = ask.getMockImplementation()!;
  ask.mockImplementation(async (model, question) => {
    if (words.some((word) => question[1].content.includes(word))) throw new ServiceDown('OpenRouter: 403', 0);
    return answer(model, question);
  });
}

it('a flagged conversation does not hold up the others, and is set aside after three runs', async () => {
  leave(message('bad'), message('good1', { channel: 'c2', at: noon + 1 }));
  const { ask, run } = setup();
  flag(ask, 'I like bad');
  expect(await run()).toMatchObject({ judged: 1, waiting: 1, setAside: 0, stopped: null, errors: ['bad: Error: OpenRouter: 403'] });
  for (const id of ['good2', 'good3']) {
    leave(message(id, { channel: id, at: noon + 2 }));
    expect(await run()).toMatchObject({ judged: 1, waiting: 1, stopped: null });
  }
  ask.mockClear();
  expect(await run()).toMatchObject({ judged: 0, setAside: 1 });
  expect(ask).not.toHaveBeenCalled();
});

it('two flagged conversations at the front do not block the queue either', async () => {
  leave(message('bad1'), message('bad2', { channel: 'c2', at: noon + 1 }), message('good', { channel: 'c3', at: noon + 2 }));
  const { ask, run } = setup();
  flag(ask, 'I like bad');
  expect(await run()).toMatchObject({ judged: 0, stopped: 'OpenRouter is not answering' });
  expect(await run()).toMatchObject({ judged: 1, waiting: 2 });
});

it('a conversation that fails while it waits alone is not counted', async () => {
  leave(message('bad'));
  const { ask, run } = setup();
  flag(ask, 'I like bad');
  for (let n = 0; n < 4; n++) expect(await run()).toMatchObject({ setAside: 0, stopped: 'OpenRouter is not answering' });
});

it('an outage in the middle of a run counts against nobody', async () => {
  leave(message('good'), message('tea', { channel: 'c2', at: noon + 1 }), message('jazz', { channel: 'c3', at: noon + 2 }));
  const { ask, run } = setup();
  flag(ask, 'I like tea', 'I like jazz');
  expect(await run()).toMatchObject({ judged: 1, stopped: 'OpenRouter is not answering' });
  expect(fs.existsSync(path.join(folder, 'failed'))).toBe(false);
});

it('a timeout right after an outage counts against nobody, but is booked', async () => {
  leave(message('tea'), message('jazz', { channel: 'c2', at: noon + 1 }));
  const { ask, run } = setup();
  ask.mockRejectedValueOnce(new ServiceDown('OpenRouter: 503', 0)).mockRejectedValueOnce(new NoAnswer('too long', null));
  expect(await run()).toMatchObject({ judged: 0, stopped: 'OpenRouter is not answering' });
  expect(fs.existsSync(path.join(folder, 'failed'))).toBe(false);
  expect(spentToday(folder, NOW)).toBeCloseTo(0.05);
});

it('a reply that broke off is booked', async () => {
  leave(message('tea'));
  const { ask, run } = setup();
  ask.mockRejectedValueOnce(new ServiceDown('terminated', null));
  expect(await run()).toMatchObject({ judged: 0, stopped: 'OpenRouter is not answering' });
  expect(spentToday(folder, NOW)).toBeCloseTo(0.05);
});

it('a timeout counts against the conversation and is booked, a refused question only counts', async () => {
  leave(message('tea'));
  const { ask, run } = setup();
  ask.mockRejectedValueOnce(new NoAnswer('too long', null)).mockRejectedValueOnce(new NoAnswer('too long', null)).mockRejectedValueOnce(new NoAnswer('refused', 0));
  await run();
  expect(spentToday(folder, NOW)).toBeCloseTo(0.05);
  await run(); await run();
  expect(spentToday(folder, NOW)).toBeCloseTo(0.1);
  expect(await run()).toMatchObject({ judged: 0, setAside: 1 });
  expect(ask).toHaveBeenCalledTimes(3);
});

it('two runs at once pay and save once', async () => {
  leave(message('tea'));
  const { ask, save, run } = setup();
  const outcomes = await Promise.all([run(), run()]);
  expect(outcomes.map((item) => item.stopped).sort()).toEqual(['another run is still going', null]);
  expect(save).toHaveBeenCalledTimes(1);
  const paid = ask.mock.calls.length;
  await run();
  expect(ask).toHaveBeenCalledTimes(paid);
});

it('a killed run leaves no lock behind', async () => {
  leave(message('tea'));
  const script = `const D=require('better-sqlite3');const d=new D(${JSON.stringify(path.join(folder, 'lock.db'))});d.exec('BEGIN EXCLUSIVE');console.log('held');setInterval(()=>{},1000)`;
  const other = spawn(process.execPath, ['-e', script], { cwd: import.meta.dirname });
  await once(other.stdout, 'data');
  expect((await setup().run()).stopped).toBe('another run is still going');
  other.kill('SIGKILL');
  await once(other, 'exit');
  expect(await setup().run()).toMatchObject({ judged: 1, stopped: null });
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

it('the daily report names ten missing messages and counts the rest', () => {
  const ids = Array.from({ length: 12 }, (_, n) => String(n).padStart(2, '0').repeat(32));
  const log = ids.map((id) => ({ ts: NOW.getTime() / 1000 - 60, event: 'receipt_reacted', id }));
  expect(dailyReport(folder, log, NOW).body).toContain(`Missing: ${ids.slice(0, 10).map((id) => id.slice(0, 12)).join(', ')}, and 2 more\n`);
  expect(dailyReport(folder, log.slice(0, 10), NOW).body).toContain(`${ids[9].slice(0, 12)}\n`);
});

/** The hook's own memory of a message, and which of them the agents can still find. */
const copyOf = (id: string, agent = 'eli') => writeCopy(folder, { message: id, agent, memory: `copy-${id}-${agent}` });
const active = () => fs.readdirSync(path.join(folder, 'copies'))
  .map((name) => JSON.parse(fs.readFileSync(path.join(folder, 'copies', name), 'utf8')) as SavedCopy)
  .filter((copy) => !copy.hidden).map((copy) => copy.memory).sort();
const nothingIn = (id: string) => async (_model: string, question: { content: string }[]) => {
  const { messages, notes } = JSON.parse(question[1].content);
  return { cost: 0.001, response: complete(notes
    ? { checks: notes.map((note: { n: number }) => ({ fact: note.n, right: true, text: null, why: null })) }
    : { facts: messages.filter((item: { text: string }) => !item.text.includes(id)).map((item: { n: number; text: string }) => ({ text: item.text, from: [item.n], topic: 't', understood: true, lasting: true, anothers_wish: false, sensitive: false })) }) };
};

it('hides the copies of judged messages, but not of one behind a fact to decide', async () => {
  leave(message('tea'), message('private', { at: noon + 1 }), message('new', { channel: 'c2', at: NOW.getTime() / 1000 - 60 }));
  ['tea', 'private', 'new', 'unknown'].forEach((id) => copyOf(id));
  copyOf('tea', 'nova');
  const { setCopy, run } = setup();
  expect(await run()).toMatchObject({ judged: 1, review: 1, errors: [] });
  // Nova got the same message, but the fact is only in Eli's memory.
  expect(active()).toEqual(['copy-new-eli', 'copy-private-eli', 'copy-tea-nova', 'copy-unknown-eli']);
  await run();
  expect(setCopy.mock.calls).toEqual([['eli', 'copy-tea-eli', true]]);
});

it('hides the copy of a message that held nothing worth keeping', async () => {
  leave(message('hello'));
  copyOf('hello');
  const { ask, run } = setup();
  ask.mockImplementation(nothingIn('hello'));
  expect(await run()).toMatchObject({ judged: 1, saved: 0 });
  expect(active()).toEqual([]);
});

it('keeps every copy of a conversation until all its facts are saved', async () => {
  leave(message('tea'), message('jazz', { at: noon + 60 }), message('rain', { channel: 'c2', at: noon + 61 }));
  ['tea', 'jazz', 'rain'].forEach((id) => copyOf(id));
  const { save, run } = setup();
  save.mockResolvedValueOnce('id-tea').mockRejectedValueOnce(new Error('memory is down'));
  await run();
  expect(active()).toEqual(['copy-jazz-eli', 'copy-tea-eli']);
  await run();
  expect(active()).toEqual([]);
});

it('a copy that cannot be hidden is tried again and holds up nothing', async () => {
  leave(message('tea'), message('jazz', { channel: 'c2', at: noon + 1 }));
  ['tea', 'jazz'].forEach((id) => copyOf(id));
  const { setCopy, run } = setup();
  setCopy.mockImplementation(async (_agent, memory) => { if (memory === 'copy-jazz-eli') throw new Error('memory is down'); });
  const first = await run();
  expect(first).toMatchObject({ judged: 2, saved: 2, waiting: 0 });
  expect(first.errors).toEqual([expect.stringContaining('copy-jazz-eli')]);
  expect(active()).toEqual(['copy-jazz-eli']);
  leave(message('rain', { channel: 'c3', at: noon + 2 }));
  expect(await run()).toMatchObject({ judged: 1, saved: 1 });
  setCopy.mockImplementation(async () => undefined);
  expect((await run()).errors).toEqual([]);
  expect(active()).toEqual([]);
});

it('an unreadable note holds up nothing', async () => {
  leave(message('tea'));
  copyOf('tea');
  fs.writeFileSync(path.join(folder, 'copies', 'broken.json'), '{');
  const outcome = await setup().run();
  expect(outcome).toMatchObject({ judged: 1, saved: 1 });
  expect(outcome.errors).toHaveLength(1);
});

it('hides a copy that was noted late, or saved a second time', async () => {
  leave(message('tea'));
  const { run } = setup();
  await run();
  for (let n = 0; n < 2; n++) {
    copyOf('tea');
    await run();
    expect(active()).toEqual([]);
  }
});

it('switched off it hides nothing, also when that happens during a run', async () => {
  leave(message('tea'));
  copyOf('tea');
  const { ask, setCopy, run } = setup();
  const answer = ask.getMockImplementation()!;
  ask.mockImplementation(async (model, question) => { switchJob(folder, false); return answer(model, question); });
  expect(await run()).toMatchObject({ judged: 1 });
  await run();
  await removeSaved(folder, 'another', async () => undefined, setCopy);
  expect(active()).toEqual(['copy-tea-eli']);
  switchJob(folder, true);
  await run();
  expect(active()).toEqual([]);
});

it('taking back one fact brings back the copies of its messages, and they stay', async () => {
  leave(message('tea'), message('jazz', { at: noon + 60 }));
  ['tea', 'jazz'].forEach((id) => copyOf(id));
  const { setCopy, run } = setup();
  await run();
  expect(await removeSaved(folder, 'id-tea', async () => undefined, setCopy)).toEqual({ removed: 1, broughtBack: 1, errors: [] });
  expect(setCopy).toHaveBeenLastCalledWith('eli', 'copy-tea-eli', false);
  await run();
  expect(active()).toEqual(['copy-tea-eli']);
});

it('taking back everything brings back every copy, also of messages without a fact', async () => {
  leave(message('tea'), message('hello', { at: noon + 60 }), message('hello2', { channel: 'c2' }));
  ['tea', 'hello', 'hello2'].forEach((id) => copyOf(id));
  const { ask, setCopy, run } = setup();
  ask.mockImplementation(nothingIn('hello'));
  await run();
  expect(active()).toEqual([]);
  switchJob(folder, false);
  copyOf('hello');
  expect(await removeSaved(folder, 'all', async () => undefined, setCopy)).toEqual({ removed: 1, broughtBack: 2, errors: [] });
  switchJob(folder, true);
  await run();
  expect(active()).toHaveLength(3);
});

it('taking back goes on after a failure, and repeating it finishes the rest', async () => {
  leave(message('tea'), message('jazz', { at: noon + 60 }));
  ['tea', 'jazz'].forEach((id) => copyOf(id));
  const { setCopy, run } = setup();
  await run();
  const reject = vi.fn(async () => undefined).mockRejectedValueOnce(new Error('memory is down'));
  setCopy.mockRejectedValueOnce(new Error('memory is down'));
  const first = await removeSaved(folder, 'all', reject, setCopy);
  expect(first).toMatchObject({ removed: 1, broughtBack: 1 });
  expect(first.errors).toHaveLength(2);
  expect(await removeSaved(folder, 'all', reject, setCopy)).toEqual({ removed: 1, broughtBack: 1, errors: [] });
  expect(active()).toHaveLength(2);
});

const heldNames = () => [...listSaved(folder).matchAll(/- to decide, (\w{8}): /g)].map((match) => match[1]);

it('a held fact that a person keeps is saved like any other, and its copy is hidden', async () => {
  leave(message('tea'), message('private', { at: noon + 60 }));
  ['tea', 'private'].forEach((id) => copyOf(id));
  const { save, saved, setCopy, run } = setup();
  await run();
  const [name] = heldNames();
  const report = dailyReport(folder, [], NOW);
  expect(report.body).toContain(`- ${name}, eli: Jeremy likes private`);
  report.done();
  expect(await keepFact(folder, name, undefined, save)).toEqual({ owner: 'eli', text: 'Jeremy likes private', id: 'id-private' });
  expect(saved.at(-1)).toMatchObject({ owner: 'eli', sourceRef: 'buzz-conversation:c1:private', content: expect.stringMatching(/^Jeremy likes private\n\(Jeremy to eli in Buzz, .*message private\)$/) });
  expect(heldNames()).toEqual([]);
  expect(listSaved(folder)).toContain('- saved: Jeremy likes private [from private; memory id-private]');
  await expect(keepFact(folder, name, undefined, save)).rejects.toThrow('Nothing waits');
  await run();
  expect(save).toHaveBeenCalledTimes(2);
  expect(active()).toEqual([]);
  expect(await removeSaved(folder, 'id-private', async () => undefined, setCopy)).toEqual({ removed: 1, broughtBack: 1, errors: [] });
});

it('of two held facts from one message, only the named one is saved, in the better words', async () => {
  leave(message('tea'));
  const { ask, save, run } = setup();
  const fact = (text: string) => ({ text, from: [1], topic: 't', understood: true, lasting: true, anothers_wish: false, sensitive: true });
  ask.mockImplementation(async (_model, question) => {
    const { notes } = JSON.parse(question[1].content);
    return { response: complete(notes
      ? { checks: notes.map((note: { n: number }) => ({ fact: note.n, right: true, text: null, why: null })) }
      : { facts: [fact('Jeremy likes green tea'), fact('Jeremy likes black tea')] }), cost: 0.004 };
  });
  await run();
  const names = heldNames();
  expect(new Set(names).size).toBe(2);
  await expect(keepFact(folder, names[1], ' ', save)).rejects.toThrow('empty');
  expect(heldNames()).toEqual(names);
  await keepFact(folder, names[1], 'Jeremy drinks black tea', save);
  expect(heldNames()).toEqual([names[0]]);
  expect(listSaved(folder)).toContain('- saved: Jeremy drinks black tea');
  expect(listSaved(folder)).not.toContain('Jeremy likes black tea');
});

it('when saving a kept fact fails, the next run finishes it', async () => {
  leave(message('private'));
  const { save, run } = setup();
  await run();
  save.mockRejectedValueOnce(new Error('memory is down'));
  await expect(keepFact(folder, heldNames()[0], undefined, save)).rejects.toThrow('memory is down');
  expect(listSaved(folder)).toContain('- NOT YET SAVED: Jeremy likes private');
  expect(await run()).toMatchObject({ saved: 1, errors: [] });
  expect(listSaved(folder)).toContain('- saved: Jeremy likes private');
});
