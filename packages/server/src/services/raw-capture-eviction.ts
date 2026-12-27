export interface EvictionOptions {
  dryRun: boolean;
  force: boolean;
  markOnly: boolean;
  deleteLimit?: number;
  maxMarks?: number;
  maxKept: number;
}

type EvictionCall = (args: Record<string, unknown>) => Promise<{ text: string }>;

export function parseEvictionArgs(argv: string[]): EvictionOptions {
  const wholeNumber = (flag: string, minimum: number): number | undefined => {
    const index = argv.indexOf(flag);
    if (index === -1) return undefined;
    const text = argv[index + 1] ?? '';
    if (!/^\d+$/.test(text) || Number(text) < minimum) {
      throw new Error(`${flag} needs a whole number of at least ${minimum}.`);
    }
    return Number(text);
  };
  const options = {
    dryRun: argv.includes('--dry-run') || !argv.includes('--apply'),
    force: argv.includes('--force'),
    markOnly: argv.includes('--mark-only'),
    deleteLimit: wholeNumber('--delete-limit', 1),
    maxMarks: wholeNumber('--max-marks', 1),
    maxKept: wholeNumber('--max-kept', 0) ?? 0,
  };
  if (!options.dryRun && !options.markOnly && options.deleteLimit === undefined) {
    throw new Error('An apply that can delete needs --delete-limit.');
  }
  return options;
}

export async function runRawCaptureEviction(
  options: EvictionOptions,
  call: EvictionCall,
): Promise<{ text: string; warning?: string }> {
  const args = {
    dry_run: options.dryRun,
    force: options.force,
    mark_only: options.markOnly,
    ...(options.deleteLimit === undefined ? {} : { delete_limit: options.deleteLimit }),
    ...(options.maxMarks === undefined ? {} : { max_marks: options.maxMarks }),
  };

  // An older server silently drops arguments it doesn't know and would delete without the
  // limit or the memory check. Prove support with a dry run before anything can be written.
  if (!options.dryRun) {
    const preview = await call({ ...args, dry_run: true });
    const plan = JSON.parse(preview.text) as Record<string, unknown>;
    const limit = options.markOnly ? 0 : options.deleteLimit as number;
    const confirmed = plan.mark_only === options.markOnly
      && (options.markOnly || plan.delete_limit === limit)
      && typeof plan.groomed_deleted === 'number' && plan.groomed_deleted <= limit
      && plan.expired_deleted === 0;
    if (!confirmed) {
      throw new Error(`Refusing to apply: the server did not confirm the delete limit. Preview: ${preview.text}`);
    }
  }

  const { text } = await call(args);
  const kept = Number((JSON.parse(text) as Record<string, unknown>).kept_count ?? 0);
  return kept > options.maxKept
    ? { text, warning: `${kept} row(s) were kept because their memory or review could not be confirmed (allowed: ${options.maxKept}). See "kept" in the output.` }
    : { text };
}
