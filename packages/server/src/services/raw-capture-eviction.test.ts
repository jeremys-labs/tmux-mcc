import { describe, expect, it, vi } from 'vitest';
import { parseEvictionArgs, runRawCaptureEviction } from './raw-capture-eviction.js';

const reply = (body: Record<string, unknown>) => ({ text: JSON.stringify(body) });

describe('raw capture eviction command', () => {
  it('is a dry run unless --apply is given, and --dry-run wins', () => {
    expect(parseEvictionArgs([]).dryRun).toBe(true);
    expect(parseEvictionArgs(['--apply']).dryRun).toBe(false);
    expect(parseEvictionArgs(['--apply', '--dry-run']).dryRun).toBe(true);
    expect(parseEvictionArgs(['--apply', '--max-deletes', '5'])).toMatchObject({ maxDeletes: 5, markOnly: false });
  });

  it('previews a mark-only apply, then applies it', async () => {
    const call = vi.fn().mockResolvedValue(reply({ mark_only: true, groomed_deleted: 0, expired_deleted: 0 }));
    await runRawCaptureEviction(parseEvictionArgs(['--apply', '--force', '--mark-only']), call);
    expect(call.mock.calls.map(([args]) => [args.dry_run, args.mark_only, args.force])).toEqual([
      [true, true, true],
      [false, true, true],
    ]);
  });

  it.each([
    ['a server that ignores mark_only', { groomed_deleted: 0, expired_deleted: 0 }],
    ['a preview with groomed deletes', { mark_only: true, groomed_deleted: 1, expired_deleted: 0 }],
    ['a preview with expired deletes', { mark_only: true, groomed_deleted: 0, expired_deleted: 1 }],
  ])('never applies against %s', async (_name, body) => {
    const call = vi.fn().mockResolvedValue(reply(body));
    await expect(runRawCaptureEviction(parseEvictionArgs(['--apply', '--mark-only']), call)).rejects.toThrow('Refusing');
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0][0].dry_run).toBe(true);
  });

  it('passes --max-marks through and refuses a missing or bad value', async () => {
    const call = vi.fn().mockResolvedValue(reply({}));
    await runRawCaptureEviction(parseEvictionArgs(['--max-marks', '1000']), call);
    expect(call.mock.calls[0][0].max_marks).toBe(1000);
    for (const bad of [[], ['0'], ['-1'], ['many'], ['1.5']]) {
      expect(() => parseEvictionArgs(['--apply', '--max-marks', ...bad])).toThrow('--max-marks');
    }
  });

  it('leaves the ordinary scheduled apply as a single call', async () => {
    const call = vi.fn().mockResolvedValue(reply({}));
    await runRawCaptureEviction(parseEvictionArgs(['--apply']), call);
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0][0]).toMatchObject({ dry_run: false, mark_only: false });
    expect(call.mock.calls[0][0]).not.toHaveProperty('max_marks');
  });
});
