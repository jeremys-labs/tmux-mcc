import { formatEventInboxForRuntime } from '@agent-comms/event-inbox';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { memoriesFromNotice } from './machine-notices.js';
import { captureClaudePromptEvent } from './open-brain-runtime.js';

const JEREMY = 'bcba84a083c53a35409a1500263346a2521061bf727e02a314ec00e9d0d71a67';
const AGENT = '5d4dd4dfb3be' + '0'.repeat(52);
const CHANNEL = '4dc2d2a2-6e6b-4745-9153-d3d5a3fe48ab';

const buzz = (pubkey: string, content: string, eventType = 'buzz.message', extra = {}) => formatEventInboxForRuntime({
  id: 7, source: 'buzz', ownerAgent: 'eli', eventType, routeKey: CHANNEL, priority: 'normal', risk: 'low',
  summary: `Buzz message from ${pubkey.slice(0, 12)}…: ${content.split('\n')[0]}`,
  payload: { id: 'e1', pubkey, created_at: 1798417380, kind: 9, tags: [['h', CHANNEL], ['p', AGENT]], content, sig: 'f', ...extra },
} as never);
const saved = (content: string) => ({
  content, author: 'Jeremy', author_id: JEREMY, source_ref: `buzz:${CHANNEL}:e1`,
  origin: { place: 'Buzz', at: 1798417380000, ref: 'event e1', replyingTo: undefined },
});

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
    expect(memoriesFromNotice('[Runtime Handoff]\n\nschema: 1')).toEqual([]);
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
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  const save = async (prompt: string, agentId = 'eli') => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      new Response('data: {"result":{"content":[{"type":"text","text":"ok"}]},"jsonrpc":"2.0","id":1}\n\n'));
    vi.stubGlobal('fetch', fetchMock);
    await captureClaudePromptEvent({ agentId, endpointUrl: 'https://example.test/open-brain', agentMemoryKey: 'k' }, prompt, { session_id: 's', prompt_id: 'p' });
    return fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).params.arguments);
  };

  it('sends the message, its channel and its author, without the JSON', async () => {
    expect(await save(buzz(JEREMY, 'Use the blue one.'))).toMatchObject([{
      content: 'Jeremy to Eli in Buzz, 2026-12-27 19:23:00 ET (event e1)\n\nUse the blue one.',
      author: 'Jeremy', author_id: JEREMY, source_ref: `buzz:${CHANNEL}:e1`, source_type: 'claude_prompt', scope: 'private_agent',
    }]);
    expect(await save(buzz(AGENT, 'On it.'))).toEqual([]);
    expect((await save(buzz(JEREMY, 'Use    the blue one.')))[0].content).toMatch(/\n\nUse\s+the blue one\.$/);
  });

  it('says what a reply answers: the last thing an agent said, shortened', async () => {
    const thread = (messages: object[]) => ({ _thread_context: { messages } });
    const [reply] = await save(buzz(JEREMY, 'Yes', 'buzz.message', thread([
      { author: 'Isla', text: 'Old question?' }, { author: 'Nova', text: `Shall I\nbook it? ${'x'.repeat(400)}` }, { author: 'jeremy', text: 'Hm.' },
    ])));
    const line = reply.content.split('\n')[1];
    expect(line).toMatch(/^Replying to: Nova: Shall I book it\? x+$/);
    expect(line.length).toBe('Replying to: '.length + 300);
    expect((await save(buzz(JEREMY, 'Yes', 'buzz.message', thread([]))))[0].content).not.toContain('Replying');
  });

  it('keeps equal texts apart, but not the same delivery', async () => {
    const text = async (prompt: string, agentId?: string) => (await save(prompt, agentId))[0].content;
    const discord = (id: string) => `<channel source="discord" chat_id="1" message_id="${id}" user="kingclueless_" ts="2026-12-28T00:23:00+00:00" user_id="1030632000756920371">Yes</channel>`;
    expect(await text(discord('11'))).toBe('Jeremy to Eli in Discord, 2026-12-27 19:23:00 ET (message 11)\n\nYes');

    const first = buzz(JEREMY, 'Yes');
    const second = buzz(JEREMY, 'Yes', 'buzz.message', { id: 'e2' });
    const all = [await text(first), await text(second), await text(first, 'nova'), await text(discord('11')), await text(discord('12')), await text(discord('11'), 'nova')];
    expect(new Set(all).size).toBe(all.length);
    expect(await text(first)).toBe(all[0]);
    expect(await text(discord('11'))).toBe(all[3]);

    vi.useFakeTimers({ now: new Date('2026-12-28T00:23:05Z'), toFake: ['Date'] });
    expect(await text(discord('11').replace(/ts="[^"]*"/, 'ts="soon"'))).toContain('2026-12-27 19:23:05 ET (message 11)');
    expect(await text('Yes')).toBe('Prompt to Eli, 2026-12-27 19:23:05 ET\n\nYes');
  });
});
