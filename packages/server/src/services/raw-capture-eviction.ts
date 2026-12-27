export interface EvictionOptions {
  dryRun: boolean;
  force: boolean;
  markOnly: boolean;
  maxDeletes: number;
  maxMarks?: number;
}

type EvictionCall = (args: Record<string, unknown>) => Promise<{ text: string }>;

export function parseEvictionArgs(argv: string[]): EvictionOptions {
  const maxIndex = argv.indexOf('--max-deletes');
  const marksIndex = argv.indexOf('--max-marks');
  const maxMarks = marksIndex === -1 ? undefined : Number(argv[marksIndex + 1]);
  if (maxMarks !== undefined && !(Number.isInteger(maxMarks) && maxMarks > 0)) {
    throw new Error('--max-marks needs a whole number above zero.');
  }
  return {
    dryRun: argv.includes('--dry-run') || !argv.includes('--apply'),
    force: argv.includes('--force'),
    markOnly: argv.includes('--mark-only'),
    maxDeletes: Number((maxIndex === -1 ? undefined : argv[maxIndex + 1]) ?? '10000'),
    maxMarks,
  };
}

export async function runRawCaptureEviction(options: EvictionOptions, call: EvictionCall): Promise<string> {
  const args = {
    dry_run: options.dryRun,
    max_deletes: options.maxDeletes,
    force: options.force,
    mark_only: options.markOnly,
    ...(options.maxMarks === undefined ? {} : { max_marks: options.maxMarks }),
  };

  // An older server silently drops the unknown mark_only field and would delete.
  // Prove support with a dry run before a mark-only apply can write anything.
  if (options.markOnly && !options.dryRun) {
    const preview = await call({ ...args, dry_run: true });
    const result = JSON.parse(preview.text) as Record<string, unknown>;
    if (result.mark_only !== true || result.groomed_deleted !== 0 || result.expired_deleted !== 0) {
      throw new Error(`Refusing mark-only apply: the server did not confirm it would delete nothing. Preview: ${preview.text}`);
    }
  }

  return (await call(args)).text;
}
