import { describe, expect, it, vi } from 'vitest';
import { parseEvictionArgs, runRawCaptureEviction } from './raw-capture-eviction.js';

const server = (body: Record<string, unknown>) => vi.fn().mockResolvedValue({ text: JSON.stringify(body) });
const run = (argv: string[], call: ReturnType<typeof server>) => runRawCaptureEviction(parseEvictionArgs(argv), call);
const LIMITED = { mark_only: false, delete_limit: 300, groomed_deleted: 300, expired_deleted: 0, kept_count: 0 };
const MARKING = { mark_only: true, delete_limit: null, groomed_deleted: 0, expired_deleted: 0, kept_count: 0 };

describe('raw capture eviction command', () => {
  it('is a dry run unless --apply is given, and --dry-run wins', () => {
    expect(parseEvictionArgs([]).dryRun).toBe(true);
    expect(parseEvictionArgs(['--apply', '--delete-limit', '5']).dryRun).toBe(false);
    expect(parseEvictionArgs(['--apply', '--dry-run']).dryRun).toBe(true);
  });

  it('refuses an apply that can delete without a limit', () => {
    expect(() => parseEvictionArgs(['--apply', '--force'])).toThrow('--delete-limit');
    expect(parseEvictionArgs(['--apply', '--mark-only']).deleteLimit).toBeUndefined();
  });

  it.each(['--delete-limit', '--max-marks', '--max-kept'])('refuses a missing or bad %s', (flag) => {
    for (const bad of [[], ['-1'], ['many'], ['1.5'], ['--force']]) {
      expect(() => parseEvictionArgs([flag, ...bad])).toThrow(flag);
    }
  });

  it('refuses a zero limit but allows zero kept rows', () => {
    expect(() => parseEvictionArgs(['--delete-limit', '0'])).toThrow('--delete-limit');
    expect(() => parseEvictionArgs(['--max-marks', '0'])).toThrow('--max-marks');
    expect(parseEvictionArgs(['--max-kept', '0']).maxKept).toBe(0);
  });

  it.each([
    [['--apply', '--delete-limit', '300'], LIMITED, { delete_limit: 300, mark_only: false }],
    [['--apply', '--mark-only', '--max-marks', '1000'], MARKING, { max_marks: 1000, mark_only: true }],
  ])('previews %j, then applies it with the same limits', async (argv, body, sent) => {
    const call = server(body);
    await run(argv, call);
    expect(call.mock.calls.map(([args]) => args.dry_run)).toEqual([true, false]);
    for (const [args] of call.mock.calls) expect(args).toMatchObject(sent);
  });

  it.each([
    ['ignores the limit', { ...LIMITED, delete_limit: undefined }],
    ['reports another limit', { ...LIMITED, delete_limit: 500 }],
    ['would delete more', { ...LIMITED, groomed_deleted: 301 }],
    ['does not say how many', { ...LIMITED, groomed_deleted: undefined }],
    ['gives no number', { ...LIMITED, groomed_deleted: null }],
    ['would delete unreviewed rows', { ...LIMITED, expired_deleted: 1 }],
  ])('never applies when the server %s', async (_name, body) => {
    const call = server(body);
    await expect(run(['--apply', '--delete-limit', '300'], call)).rejects.toThrow('Refusing');
    expect(call.mock.calls.map(([args]) => args.dry_run)).toEqual([true]);
  });

  it.each([
    ['ignores mark-only', { ...MARKING, mark_only: undefined }],
    ['would delete', { ...MARKING, groomed_deleted: 1 }],
  ])('never applies mark-only when the server %s', async (_name, body) => {
    const call = server(body);
    await expect(run(['--apply', '--mark-only'], call)).rejects.toThrow('Refusing');
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('warns when more rows were kept than allowed', async () => {
    const argv = ['--apply', '--delete-limit', '300'];
    expect((await run(argv, server({ ...LIMITED, kept_count: 1 }))).warning).toContain('1 row(s) were kept');
    expect((await run([...argv, '--max-kept', '1'], server({ ...LIMITED, kept_count: 1 }))).warning).toBeUndefined();
    expect((await run(argv, server(LIMITED))).warning).toBeUndefined();
  });
});
