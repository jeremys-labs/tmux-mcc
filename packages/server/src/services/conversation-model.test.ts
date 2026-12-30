import { afterEach, expect, it, vi } from 'vitest';
import { NoAnswer, ServiceDown } from './conversation-job.js';
import { askModel } from './conversation-model.js';

afterEach(() => vi.unstubAllGlobals());
const answer = (status: number, body: unknown = {}) => vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status })));
const ask = (timeoutMs?: number) => askModel('key', 'model', [], timeoutMs).catch((error: unknown) => error);

it('gives back the answer and its price, or null when the price is missing', async () => {
  answer(200, { choices: [], usage: { cost: 0.01 } });
  expect(await ask()).toMatchObject({ cost: 0.01 });
  answer(200, { choices: [] });
  expect(await ask()).toMatchObject({ cost: null });
});

it.each([401, 402, 403, 404, 429, 500, 502, 503])('%i is an outage, also inside a normal reply', async (status) => {
  answer(status);
  expect(await ask()).toBeInstanceOf(ServiceDown);
  answer(200, { error: { code: status } });
  expect(await ask()).toBeInstanceOf(ServiceDown);
});

it.each([400, 413, 422])('%i is about this conversation, and free', async (status) => {
  answer(status);
  const error = await ask();
  expect(error).toBeInstanceOf(NoAnswer);
  expect(error).toMatchObject({ cost: 0 });
});

it('a lost connection is an outage', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed'); }));
  const error = await ask();
  expect(error).toBeInstanceOf(ServiceDown);
  expect(error).toMatchObject({ cost: 0 });
});

it('a reply that breaks off is an outage that may cost', async () => {
  const body = new ReadableStream({ start(stream) { stream.enqueue(new TextEncoder().encode('{"choices":')); stream.error(new TypeError('terminated')); } });
  vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 200 })));
  const error = await ask();
  expect(error).toBeInstanceOf(ServiceDown);
  expect(error).toMatchObject({ cost: null });
});

it('a timeout is about this conversation and may cost', async () => {
  vi.stubGlobal('fetch', vi.fn((_url: string, { signal }: RequestInit) => new Promise((_resolve, reject) => {
    signal!.addEventListener('abort', () => reject(signal!.reason));
  })));
  const error = await ask(20);
  expect(error).toBeInstanceOf(NoAnswer);
  expect(error).toMatchObject({ cost: null });
});
