import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkHealth } from './useHealthCheck';

const respondWith = (respond: () => Promise<Response>) => vi.stubGlobal('fetch', vi.fn(respond));

describe('checkHealth', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('is connected for the body the server really sends', async () => {
    respondWith(async () => Response.json({ status: 'ok', timestamp: 1 }));
    expect((await checkHealth()).status).toBe('connected');
  });

  it('is disconnected when the server refuses', async () => {
    respondWith(async () => new Response('{}', { status: 403 }));
    expect(await checkHealth()).toEqual({ status: 'disconnected', latency: 0 });
  });

  it('is disconnected when the server is unreachable', async () => {
    respondWith(async () => { throw new TypeError('Failed to fetch'); });
    expect(await checkHealth()).toEqual({ status: 'disconnected', latency: 0 });
  });
});
