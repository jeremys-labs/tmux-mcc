// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectionStatus } from '../components/ConnectionStatus';
import { useConnectionStore } from '../stores/connectionStore';
import { useHealthCheck } from './useHealthCheck';

function Label() {
  useHealthCheck();
  return <ConnectionStatus />;
}

describe('useHealthCheck', () => {
  beforeEach(() => useConnectionStore.setState({ gatewayStatus: 'reconnecting' }));
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('shows connected for the body the server really sends', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ status: 'ok', timestamp: 1 })));
    render(<Label />);
    expect(await screen.findByText(/^(Connected|\d+ms)$/)).toBeTruthy();
  });

  it.each([
    ['refuses', async () => new Response('{}', { status: 403 })],
    ['is unreachable', async () => { throw new TypeError('Failed to fetch'); }],
  ])('shows disconnected when the server %s', async (_name, respond) => {
    vi.stubGlobal('fetch', vi.fn(respond));
    render(<Label />);
    expect(await screen.findByText('Disconnected')).toBeTruthy();
  });
});
