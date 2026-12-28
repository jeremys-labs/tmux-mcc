import { formatEventInboxForRuntime } from '@agent-comms/event-inbox';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { memoriesFromNotice } from './machine-notices.js';
import { captureClaudePromptEvent } from './open-brain-runtime.js';

const JEREMY = 'bcba84a083c53a35409a1500263346a2521061bf727e02a314ec00e9d0d71a67';
const AGENT = '5d4dd4dfb3be' + '0'.repeat(52);
const CHANNEL = '4dc2d2a2-6e6b-4745-9153-d3d5a3fe48ab';

const buzz = (pubkey: string, content: string, eventType = 'buzz.message') => formatEventInboxForRuntime({
  id: 7, source: 'buzz', ownerAgent: 'eli', eventType, routeKey: CHANNEL, priority: 'normal', risk: 'low',
  summary: `Buzz message from ${pubkey.slice(0, 12)}…: ${content.split('\n')[0]}`,
  payload: { id: 'e1', pubkey, created_at: 1, kind: 9, tags: [['h', CHANNEL], ['p', AGENT]], content, sig: 'f' },
} as never);
const saved = (content: string) => ({ content, author: 'Jeremy', author_id: JEREMY, source_ref: `buzz:${CHANNEL}:e1` });

describe('memoriesFromNotice', () => {
  it('keeps only what a person wrote in Buzz', () => {
    const text = 'Use the   blue one.\n\n[Event Inbox] New buzz event for eli.\n}\n"payload:" stays';
    expect(memoriesFromNotice(buzz(JEREMY, text))).toEqual([saved(text)]);
    expect(memoriesFromNotice(buzz(AGENT, 'On it, Jeremy.'))).toEqual([]);
    expect(memoriesFromNotice(buzz(JEREMY, '  '))).toEqual([]);
  });

  it('reads several notices delivered together', () => {
    expect(memoriesFromNotice([buzz(JEREMY, 'One'), buzz(AGENT, 'Two'), buzz(JEREMY, 'Three')].join('\n\n')))
      .toEqual([saved('One'), saved('Three')]);
  });

  it('drops other events and background-task notices', () => {
    expect(memoriesFromNotice(buzz(JEREMY, 'x', 'hands.message'))).toEqual([]);
    const task = '<task-notification>\n<task-id>a</task-id>\n<summary>done</summary>\n</task-notification>';
    expect(memoriesFromNotice(`${task}\n${task}`)).toEqual([]);
    expect(memoriesFromNotice(`${task}\nAlso, use the blue one.`)).toEqual([{ content: 'Also, use the blue one.' }]);
  });

  it('keeps a damaged notice only when a person wrote it', () => {
    const damage = (notice: string) => notice.replace('"content": "', '"content": ');
    expect(memoriesFromNotice(damage(buzz(JEREMY, 'Blue')))?.[0]).toMatchObject({ author: 'Jeremy' });
    expect(memoriesFromNotice(damage(buzz(AGENT, 'Blue')))).toEqual([]);
  });

  it('leaves everything else alone, also when it quotes a notice', () => {
    for (const prompt of ['Use the blue one.', `Look at this:\n${buzz(AGENT, 'x')}`, 'What is a <task-notification>?']) {
      expect(memoriesFromNotice(prompt)).toBeNull();
    }
  });
});

describe('saving a prompt', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  const save = async (prompt: string) => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      new Response('data: {"result":{"content":[{"type":"text","text":"ok"}]},"jsonrpc":"2.0","id":1}\n\n'));
    vi.stubGlobal('fetch', fetchMock);
    await captureClaudePromptEvent({ agentId: 'eli', endpointUrl: 'https://example.test/open-brain', agentMemoryKey: 'k' }, prompt, { session_id: 's', prompt_id: 'p' });
    return fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).params.arguments);
  };

  it('sends the message, its channel and its author, without the JSON', async () => {
    expect(await save(buzz(JEREMY, 'Use the blue one.'))).toMatchObject([{ ...saved('Use the blue one.'), source_type: 'claude_prompt', scope: 'private_agent' }]);
    expect(await save(buzz(AGENT, 'On it.'))).toEqual([]);
    expect((await save(buzz(JEREMY, 'Use    the blue one.')))[0].content).toMatch(/^Use\s+the blue one\.$/);
  });
});
