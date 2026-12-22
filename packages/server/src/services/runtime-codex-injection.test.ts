import { describe, expect, it, vi } from 'vitest';
import {
  createCodexInjectionGate,
  CodexInjectionDeferredError,
  CodexUsageLimitedError,
} from './runtime-codex-injection.js';

describe('createCodexInjectionGate', () => {
  it('submits when the injection window is open', async () => {
    const submit = vi.fn(async () => {});
    const gate = createCodexInjectionGate({
      waitForWindow: async () => 'idle',
      submit,
      retryBudget: 3,
    });

    await gate.deliver('hello', 'msg-1', 'discord');

    expect(submit).toHaveBeenCalledWith('hello', 'msg-1', 'discord');
  });

  it('refuses before waiting or typing while a usage-limit hold is on, without spending the budget', async () => {
    const submit = vi.fn(async () => {});
    const waitForWindow = vi.fn(async () => 'timeout' as const);
    let held = true;
    const gate = createCodexInjectionGate({ waitForWindow, submit, retryBudget: 1, isHeld: () => held });

    for (let i = 0; i < 5; i += 1) {
      await expect(gate.deliver('hi', 'msg-1', 'mail')).rejects.toBeInstanceOf(CodexUsageLimitedError);
    }
    expect(waitForWindow).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();

    // Five held refusals did not consume the one-deferral budget: the next timeout defers.
    held = false;
    await expect(gate.deliver('hi', 'msg-1', 'mail')).rejects.toBeInstanceOf(CodexInjectionDeferredError);
    expect(submit).not.toHaveBeenCalled();
  });

  it('windowRequired never takes the without-confirmation path and spends no budget (redelivery, isla PR #60)', async () => {
    const submit = vi.fn(async () => {});
    const gate = createCodexInjectionGate({ waitForWindow: async () => 'timeout', submit, retryBudget: 1 });
    for (let i = 0; i < 10; i += 1) {
      await expect(gate.deliver('again', 'm1', 'mail', { windowRequired: true })).rejects.toBeInstanceOf(CodexInjectionDeferredError);
    }
    expect(submit).not.toHaveBeenCalled();
    // The same id's ordinary budget is untouched: one normal deferral, then the old fallback.
    await expect(gate.deliver('again', 'm1', 'mail')).rejects.toBeInstanceOf(CodexInjectionDeferredError);
    await gate.deliver('again', 'm1', 'mail');
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('windowRequired still submits when the window opens', async () => {
    const submit = vi.fn(async () => {});
    const gate = createCodexInjectionGate({ waitForWindow: async () => 'idle', submit, retryBudget: 1 });
    await gate.deliver('again', 'm1', 'mail', { windowRequired: true });
    expect(submit).toHaveBeenCalledWith('again', 'm1', 'mail');
  });

  it('a usage-limit refusal is a deferral to every poller (not acked, redelivered)', () => {
    expect(new CodexUsageLimitedError('mail', 'm1')).toBeInstanceOf(CodexInjectionDeferredError);
  });

  it('defers (throws, does not submit) while the retry budget remains', async () => {
    const submit = vi.fn(async () => {});
    const gate = createCodexInjectionGate({
      waitForWindow: async () => 'timeout',
      submit,
      retryBudget: 2,
    });

    await expect(gate.deliver('hi', 'msg-1', 'mail')).rejects.toBeInstanceOf(CodexInjectionDeferredError);
    await expect(gate.deliver('hi', 'msg-1', 'mail')).rejects.toBeInstanceOf(CodexInjectionDeferredError);
    expect(submit).not.toHaveBeenCalled();
  });

  it('injects without confirmation once the retry budget is exhausted', async () => {
    const submit = vi.fn(async () => {});
    const gate = createCodexInjectionGate({
      waitForWindow: async () => 'timeout',
      submit,
      retryBudget: 2,
    });

    await expect(gate.deliver('hi', 'msg-1', 'discord')).rejects.toBeInstanceOf(CodexInjectionDeferredError);
    await expect(gate.deliver('hi', 'msg-1', 'discord')).rejects.toBeInstanceOf(CodexInjectionDeferredError);
    // Third attempt: budget spent, submit anyway rather than lose the message forever.
    await gate.deliver('hi', 'msg-1', 'discord');
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith('hi', 'msg-1', 'discord');
  });

  it('tracks the retry budget per message id', async () => {
    const submit = vi.fn(async () => {});
    const gate = createCodexInjectionGate({
      waitForWindow: async () => 'timeout',
      submit,
      retryBudget: 1,
    });

    await expect(gate.deliver('a', 'msg-1', 'discord')).rejects.toBeInstanceOf(CodexInjectionDeferredError);
    // A different id starts its own budget rather than inheriting msg-1's.
    await expect(gate.deliver('b', 'msg-2', 'discord')).rejects.toBeInstanceOf(CodexInjectionDeferredError);
    expect(submit).not.toHaveBeenCalled();
  });

  it('clears the retry counter after a confirmed delivery', async () => {
    const submit = vi.fn(async () => {});
    let window: 'idle' | 'timeout' = 'timeout';
    const gate = createCodexInjectionGate({
      waitForWindow: async () => window,
      submit,
      retryBudget: 2,
    });

    await expect(gate.deliver('x', 'msg-1', 'discord')).rejects.toBeInstanceOf(CodexInjectionDeferredError);
    window = 'idle';
    await gate.deliver('x', 'msg-1', 'discord');
    expect(submit).toHaveBeenCalledTimes(1);

    // Counter reset: a later timeout for the same id gets the full budget again.
    window = 'timeout';
    await expect(gate.deliver('x', 'msg-1', 'discord')).rejects.toBeInstanceOf(CodexInjectionDeferredError);
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('never forces an injection before Codex reaches its first prompt', async () => {
    let reachedPrompt = false;
    const submit = vi.fn(async () => {});
    const gate = createCodexInjectionGate({
      waitForWindow: async () => 'timeout',
      submit,
      retryBudget: 1,
      canInjectWithoutConfirmation: () => reachedPrompt,
    });

    await expect(gate.deliver('startup message', 'm-start', 'mail')).rejects.toThrow(CodexInjectionDeferredError);
    await expect(gate.deliver('startup message', 'm-start', 'mail')).rejects.toThrow(CodexInjectionDeferredError);
    expect(submit).not.toHaveBeenCalled();

    reachedPrompt = true;
    await expect(gate.deliver('startup message', 'm-start', 'mail')).resolves.toBeUndefined();
    expect(submit).toHaveBeenCalledWith('startup message', 'm-start', 'mail');
  });
});

describe('never-ready runtime reports a fault instead of deferring silently forever', () => {
  // 2026-08-24: the retry budget bounded each DELIVERY but nothing bounded the STATE.
  // Eli's runtime sat undeliverable for seven hours emitting the same deferral line
  // 171,655 times, and no monitoring anywhere fired, because "not ready yet" and
  // "never going to be ready" are the same string.
  const neverReady = () => false;

  it('reports a FAULT once after the threshold, and does not repeat it', async () => {
    const lines: string[] = [];
    const gate = createCodexInjectionGate({
      waitForWindow: async () => 'timeout',
      submit: async () => {},
      retryBudget: 1,
      canInjectWithoutConfirmation: neverReady,
      neverReadyFaultThreshold: 3,
      log: (line) => lines.push(line),
    });

    for (let i = 0; i < 8; i += 1) {
      await expect(gate.deliver('p', `id-${i}`, 'mail')).rejects.toThrow();
      await expect(gate.deliver('p', `id-${i}`, 'mail')).rejects.toThrow();
    }

    const faults = lines.filter((line) => line.startsWith('FAULT:'));
    expect(faults).toHaveLength(1);
    expect(faults[0]).toContain('has not reached a prompt after 3 consecutive deferrals');
  });

  it('does not report a fault when the runtime is merely busy but reachable', async () => {
    const lines: string[] = [];
    const gate = createCodexInjectionGate({
      waitForWindow: async () => 'timeout',
      submit: async () => {},
      retryBudget: 1,
      canInjectWithoutConfirmation: () => true,
      neverReadyFaultThreshold: 2,
      log: (line) => lines.push(line),
    });

    for (let i = 0; i < 6; i += 1) {
      await expect(gate.deliver('p', `id-${i}`, 'mail')).rejects.toThrow();
      await gate.deliver('p', `id-${i}`, 'mail');
    }

    expect(lines.filter((line) => line.startsWith('FAULT:'))).toHaveLength(0);
  });

  it('a successful injection clears the streak, so a later stall re-reports', async () => {
    const lines: string[] = [];
    let ready = false;
    const gate = createCodexInjectionGate({
      waitForWindow: async () => 'timeout',
      submit: async () => {},
      retryBudget: 0,
      canInjectWithoutConfirmation: () => ready,
      neverReadyFaultThreshold: 2,
      log: (line) => lines.push(line),
    });

    await expect(gate.deliver('p', 'a', 'mail')).rejects.toThrow();
    await expect(gate.deliver('p', 'b', 'mail')).rejects.toThrow();
    expect(lines.filter((l) => l.startsWith('FAULT:'))).toHaveLength(1);

    ready = true;
    await gate.deliver('p', 'c', 'mail');

    ready = false;
    await expect(gate.deliver('p', 'd', 'mail')).rejects.toThrow();
    await expect(gate.deliver('p', 'e', 'mail')).rejects.toThrow();
    expect(lines.filter((l) => l.startsWith('FAULT:'))).toHaveLength(2);
  });

  it('routes the FAULT to an operator hook, not only to the log', async () => {
    const log = vi.fn();
    const onFault = vi.fn();
    const gate = createCodexInjectionGate({
      waitForWindow: async () => 'timeout',
      submit: async () => {},
      retryBudget: 0,
      canInjectWithoutConfirmation: () => false,
      neverReadyFaultThreshold: 3,
      log,
      onFault,
    });

    for (let i = 0; i < 5; i += 1) {
      await expect(gate.deliver('p', `id-${i}`, 'mail')).rejects.toThrow();
    }

    // Once per stuck episode, not once per deferral.
    expect(onFault).toHaveBeenCalledTimes(1);
    expect(onFault.mock.calls[0][0]).toContain('undeliverable');
  });

  it('a throwing FAULT route cannot break the delivery path', async () => {
    const log = vi.fn();
    const gate = createCodexInjectionGate({
      waitForWindow: async () => 'timeout',
      submit: async () => {},
      retryBudget: 0,
      canInjectWithoutConfirmation: () => false,
      neverReadyFaultThreshold: 1,
      log,
      onFault: () => {
        throw new Error('mailbox locked');
      },
    });

    // Still the ordinary deferral, not the route's error.
    await expect(gate.deliver('p', 'id-1', 'mail')).rejects.toThrow(CodexInjectionDeferredError);
    expect(log.mock.calls.flat().join('\n')).toContain('FAULT route failed');
  });
});
