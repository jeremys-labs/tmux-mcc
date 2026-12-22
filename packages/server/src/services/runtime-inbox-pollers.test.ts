import { describe, expect, it, vi } from 'vitest';

const enqueueDiscord = vi.fn();
const enqueueAgentMail = vi.fn();
const enqueueRestartAgentMail = vi.fn();
const revalidateRestartAgentMail = vi.fn((_store: unknown, _agent: unknown, _id: unknown, _options: unknown) => true);
const listRestartAgentMail = vi.fn((_store: unknown, _agent: unknown, _options?: unknown) => []);
const enqueueBlueBubbles = vi.fn();
const injectHandoff = vi.fn();
const enqueueEventInbox = vi.fn();

vi.mock('./runtime-discord-inbox.js', () => ({
  enqueuePendingRuntimeDiscordInbox: (input: unknown) => enqueueDiscord(input),
}));
vi.mock('./runtime-agent-mail.js', () => ({
  enqueuePendingRuntimeAgentMail: (input: unknown) => enqueueAgentMail(input),
  enqueueRuntimeAgentMailMessages: (input: unknown) => enqueueRestartAgentMail(input),
  isRestartRecoveryAgentMail: (store: unknown, agent: unknown, id: unknown, options: unknown) =>
    revalidateRestartAgentMail(store, agent, id, options),
  listRestartRecoveryAgentMail: (store: unknown, agent: unknown, options: unknown) =>
    listRestartAgentMail(store, agent, options),
}));
vi.mock('./runtime-bluebubbles-inbox.js', () => ({
  enqueuePendingRuntimeBlueBubblesInbox: (input: unknown) => enqueueBlueBubbles(input),
}));
vi.mock('./runtime-handoff-injection.js', () => ({
  injectPendingRuntimeHandoff: (input: unknown) => injectHandoff(input),
}));
vi.mock('./runtime-event-inbox.js', () => ({
  enqueuePendingRuntimeEventInbox: (input: unknown) => enqueueEventInbox(input),
}));

import { startRuntimeInboxPollers } from './runtime-inbox-pollers.js';

function baseInput(overrides: Partial<Parameters<typeof startRuntimeInboxPollers>[0]> = {}) {
  return {
    agentKey: 'enzo',
    contentRoot: '/tmp/content-root',
    events: {} as never,
    openBrainConfig: null,
    runtimeLogPath: '/tmp/runtime.log',
    enqueue: vi.fn(),
    discord: { submitPrompt: vi.fn(async () => {}) },
    agentMail: {
      mailStore: { ackMessage: vi.fn(), listInbox: vi.fn() } as never,
      submitPrompt: vi.fn(async () => {}),
    },
    blueBubbles: { submitPrompt: vi.fn(async () => {}) },
    eventInbox: {
      eventInbox: { ackEvent: vi.fn(), listInbox: vi.fn() } as never,
      submitPrompt: vi.fn(async () => {}),
    },
    ...overrides,
  };
}

describe('startRuntimeInboxPollers', () => {
  it('schedules a periodic tick that invokes all pollers', () => {
    enqueueDiscord.mockClear();
    enqueueAgentMail.mockClear();
    enqueueRestartAgentMail.mockClear();
    listRestartAgentMail.mockClear();
    enqueueBlueBubbles.mockClear();
    enqueueEventInbox.mockClear();

    let registered: (() => void) | null = null;
    const fakeHandle = {} as NodeJS.Timeout;
    const setIntervalImpl = vi.fn((handler: () => void, _ms: number) => {
      registered = handler;
      return fakeHandle;
    });
    const clearIntervalImpl = vi.fn();

    const handle = startRuntimeInboxPollers(
      baseInput({ setIntervalImpl, clearIntervalImpl, intervalMs: 1234 }),
    );

    expect(setIntervalImpl).toHaveBeenCalledTimes(1);
    expect(setIntervalImpl.mock.calls[0][1]).toBe(1234);
    expect(registered).toBeTypeOf('function');

    registered!();
    expect(enqueueBlueBubbles).toHaveBeenCalledTimes(1);
    expect(enqueueDiscord).toHaveBeenCalledTimes(1);
    expect(enqueueAgentMail).toHaveBeenCalledTimes(1);
    expect(enqueueRestartAgentMail).toHaveBeenCalledTimes(1);
    expect(enqueueRestartAgentMail.mock.calls[0][0].releaseOnTimeout).toBe(false);
    expect(enqueueRestartAgentMail.mock.calls[0][0].settleAfterSubmitError).toBe(true);
    expect(listRestartAgentMail).toHaveBeenCalledTimes(1);
    const snapshotOptions = listRestartAgentMail.mock.calls[0][2];
    expect(snapshotOptions).toEqual({
      nowMs: expect.any(Number),
      maxAgeMs: 24 * 60 * 60 * 1_000,
      limit: 10,
    });
    expect(enqueueEventInbox).toHaveBeenCalledTimes(1);

    handle.tick();
    expect(enqueueBlueBubbles).toHaveBeenCalledTimes(2);
    expect(enqueueDiscord).toHaveBeenCalledTimes(2);
    expect(enqueueAgentMail).toHaveBeenCalledTimes(2);
    expect(enqueueRestartAgentMail).toHaveBeenCalledTimes(2);
    // Restart recovery is a process-start snapshot, not a perpetual ACKED scan.
    expect(listRestartAgentMail).toHaveBeenCalledTimes(1);
    expect(enqueueEventInbox).toHaveBeenCalledTimes(2);

    enqueueRestartAgentMail.mock.calls[1][0].shouldDeliver({ id: 'msg_recovered' });
    expect(revalidateRestartAgentMail).toHaveBeenLastCalledWith(
      expect.anything(), 'enzo', 'msg_recovered', {
        nowMs: (snapshotOptions as { nowMs: number }).nowMs,
        maxAgeMs: 24 * 60 * 60 * 1_000,
      },
    );

    handle.stop();
    expect(clearIntervalImpl).toHaveBeenCalledWith(fakeHandle);
  });

  it('threads agentKey + contentRoot + runtimeLogPath + openBrainConfig into each poller', () => {
    enqueueDiscord.mockClear();
    enqueueAgentMail.mockClear();
    enqueueRestartAgentMail.mockClear();
    listRestartAgentMail.mockClear();
    enqueueBlueBubbles.mockClear();
    enqueueEventInbox.mockClear();

    const openBrainConfig = { agent: 'enzo' } as never;
    const setIntervalImpl = vi.fn((handler: () => void) => {
      handler();
      return {} as NodeJS.Timeout;
    });

    startRuntimeInboxPollers(
      baseInput({
        agentKey: 'enzo',
        contentRoot: '/tmp/cr',
        runtimeLogPath: '/tmp/log',
        openBrainConfig,
        setIntervalImpl,
        clearIntervalImpl: vi.fn(),
      }),
    );

    for (const fn of [enqueueDiscord, enqueueBlueBubbles, enqueueAgentMail]) {
      expect(fn).toHaveBeenCalledTimes(1);
      const call = fn.mock.calls[0][0];
      expect(call.agentKey).toBe('enzo');
      expect(call.runtimeLogPath).toBe('/tmp/log');
      expect(call.openBrainConfig).toBe(openBrainConfig);
    }
    expect(enqueueEventInbox).toHaveBeenCalledTimes(1);
    expect(enqueueEventInbox.mock.calls[0][0].agentKey).toBe('enzo');
    expect(enqueueEventInbox.mock.calls[0][0].runtimeLogPath).toBe('/tmp/log');

    expect(enqueueDiscord.mock.calls[0][0].contentRoot).toBe('/tmp/cr');
    expect(enqueueBlueBubbles.mock.calls[0][0].contentRoot).toBe('/tmp/cr');
  });

  it('retries handoff injection until it is delivered, then stops', async () => {
    injectHandoff.mockReset();
    // First tick: gate never opened (deferred). Second tick: delivered.
    injectHandoff
      .mockResolvedValueOnce('deferred')
      .mockResolvedValueOnce('delivered');

    const tasks: Array<() => Promise<void>> = [];
    const enqueue = vi.fn((task: () => Promise<void>) => { tasks.push(task); });
    const submitHandoff = vi.fn(async () => {});

    const setIntervalImpl = vi.fn(() => ({} as NodeJS.Timeout));
    const handle = startRuntimeInboxPollers(
      baseInput({
        enqueue,
        setIntervalImpl,
        clearIntervalImpl: vi.fn(),
        handoff: { workspace: '/tmp/ws', submitHandoff },
      }),
    );

    // Tick 1 → enqueues a handoff attempt.
    handle.tick();
    expect(enqueue).toHaveBeenCalledTimes(1);
    await tasks.shift()!();
    expect(injectHandoff).toHaveBeenCalledTimes(1);
    expect(enqueueDiscord.mock.calls.at(-1)?.[0].needsPostHandoffContext()).toBe(false);

    // Tick 2 → deferred, so retries.
    handle.tick();
    await tasks.shift()!();
    expect(injectHandoff).toHaveBeenCalledTimes(2);

    // Tick 3 → already delivered, so no further handoff work.
    handle.tick();
    expect(tasks).toHaveLength(0);
    expect(injectHandoff).toHaveBeenCalledTimes(2);
    const discordArgs = enqueueDiscord.mock.calls.at(-1)?.[0];
    expect(discordArgs.needsPostHandoffContext()).toBe(true);
    discordArgs.markPostHandoffContextLoaded();
    expect(discordArgs.needsPostHandoffContext()).toBe(false);
  });

  it('does not re-enqueue a handoff attempt while one is in flight', async () => {
    injectHandoff.mockReset();
    let resolveInject!: (value: string) => void;
    injectHandoff.mockReturnValue(new Promise<string>((r) => { resolveInject = r; }));

    const tasks: Array<() => Promise<void>> = [];
    const enqueue = vi.fn((task: () => Promise<void>) => { tasks.push(task); });

    const handle = startRuntimeInboxPollers(
      baseInput({
        enqueue,
        setIntervalImpl: vi.fn(() => ({} as NodeJS.Timeout)),
        clearIntervalImpl: vi.fn(),
        handoff: { workspace: '/tmp/ws', submitHandoff: vi.fn(async () => {}) },
      }),
    );

    handle.tick();
    expect(enqueue).toHaveBeenCalledTimes(1);
    const running = tasks.shift()!();

    // Second tick while the first attempt is still pending → no new enqueue.
    handle.tick();
    expect(enqueue).toHaveBeenCalledTimes(1);

    resolveInject('delivered');
    await running;
  });

  it('pulls nothing from any source while paused, and resumes when the pause lifts', () => {
    for (const fn of [enqueueDiscord, enqueueAgentMail, enqueueRestartAgentMail, enqueueBlueBubbles, enqueueEventInbox, injectHandoff]) fn.mockClear();
    let paused = true;
    const enqueue = vi.fn();
    const handle = startRuntimeInboxPollers(baseInput({
      enqueue,
      handoff: { workspace: '/tmp/ws', submitHandoff: vi.fn(async () => true) },
      isPaused: () => paused,
      setIntervalImpl: vi.fn(() => ({}) as NodeJS.Timeout),
      clearIntervalImpl: vi.fn(),
    }));
    handle.tick();
    for (const fn of [enqueueDiscord, enqueueAgentMail, enqueueRestartAgentMail, enqueueBlueBubbles, enqueueEventInbox]) {
      expect(fn).not.toHaveBeenCalled();
    }
    expect(enqueue).not.toHaveBeenCalled();
    paused = false;
    handle.tick();
    for (const fn of [enqueueDiscord, enqueueAgentMail, enqueueRestartAgentMail, enqueueBlueBubbles, enqueueEventInbox]) {
      expect(fn).toHaveBeenCalledTimes(1);
    }
    expect(enqueue).toHaveBeenCalledTimes(1); // the handoff attempt
    handle.stop();
  });

  it('gives each channel its own deliveredIds set', () => {
    enqueueDiscord.mockClear();
    enqueueAgentMail.mockClear();
    enqueueBlueBubbles.mockClear();
    enqueueEventInbox.mockClear();

    const setIntervalImpl = vi.fn((handler: () => void) => {
      handler();
      return {} as NodeJS.Timeout;
    });

    startRuntimeInboxPollers(
      baseInput({ setIntervalImpl, clearIntervalImpl: vi.fn() }),
    );

    const discordSet = enqueueDiscord.mock.calls[0][0].deliveredIds;
    const mailSet = enqueueAgentMail.mock.calls[0][0].deliveredIds;
    const bbSet = enqueueBlueBubbles.mock.calls[0][0].deliveredIds;
    const eventSet = enqueueEventInbox.mock.calls[0][0].deliveredIds;

    for (const set of [discordSet, mailSet, bbSet, eventSet]) {
      expect(typeof set.has).toBe('function');
      expect(typeof set.add).toBe('function');
      expect(typeof set.settle).toBe('function'); // bounded DeliveredIdSet, not a bare Set
    }
    expect(discordSet).not.toBe(mailSet);
    expect(discordSet).not.toBe(bbSet);
    expect(discordSet).not.toBe(eventSet);
    expect(mailSet).not.toBe(bbSet);
    expect(mailSet).not.toBe(eventSet);
    expect(bbSet).not.toBe(eventSet);
  });
});
