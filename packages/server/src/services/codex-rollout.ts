/**
 * Reads codex's own session transcript (the "rollout" jsonl under $CODEX_HOME/sessions) to
 * answer the two questions the screen cannot answer reliably:
 *
 *   1. Did codex actually RECEIVE the prompt we typed? (a `user` message holding it)
 *   2. Did the turn it started fail on the usage limit? (`task_complete` with
 *      `codex_error_info: "usage_limit_exceeded"`)
 *
 * 2026-12-22, Eli: four mails submitted during a usage-limit window (03:27-03:34Z) each
 * started a turn that failed in under a second, and every one was acked as delivered. Then a
 * Buzz event at 05:18Z, after the reset, was logged `confirmed` by the screen check while the
 * rollout recorded NOTHING until Isla pressed Enter at 13:59Z. The rollout is codex's record of
 * what it received; the screen is our guess at it.
 */
import fs from 'node:fs';
import path from 'node:path';

export interface RolloutSubmission {
  /** A user message containing the prompt was recorded at or after `sinceMs`. */
  recorded: boolean;
  /** The turn that message started ended with a usage-limit error: codex's message text. */
  usageLimitMessage: string | null;
  /** The turn is past the point where a usage-limit failure would show (it failed, or it is working). */
  settled: boolean;
}

/** Bounds the per-file meta read: session_meta is the first line (~19 KB on codex 0.177). */
const META_READ_BYTES = 256 * 1024;
/** Bounds the tail read per inspection. Only lines written after the submit matter. */
const TAIL_READ_BYTES = 4 * 1024 * 1024;
/** Files checked per locate, newest first. The live session is the newest for its cwd. */
const LOCATE_SCAN_LIMIT = 64;
/** Codex and the wrapper share a clock, but a write can land a beat before our Date.now(). */
const CLOCK_SLACK_MS = 2_000;

interface RolloutMeta {
  cwd: string | null;
  originator: string | null;
}

function stripWhitespace(text: string): string {
  return text.replace(/\s+/g, '');
}

function realpathOrSelf(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

function readHead(file: string): string {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(META_READ_BYTES);
    const n = fs.readSync(fd, buf, 0, META_READ_BYTES, 0);
    const text = buf.subarray(0, n).toString('utf8');
    const nl = text.indexOf('\n');
    return nl === -1 ? text : text.slice(0, nl);
  } finally {
    fs.closeSync(fd);
  }
}

/** Regex, not JSON.parse: a session_meta line longer than the read bound is still identifiable. */
export function parseRolloutMeta(firstLine: string): RolloutMeta {
  const field = (name: string): string | null => {
    const m = firstLine.match(new RegExp(`"${name}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`));
    if (!m) return null;
    try {
      return JSON.parse(`"${m[1]}"`) as string;
    } catch {
      return null;
    }
  };
  if (!firstLine.includes('"session_meta"')) return { cwd: null, originator: null };
  return { cwd: field('cwd'), originator: field('originator') };
}

function listRollouts(dir: string, out: string[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listRollouts(full, out);
    else if (entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith('.jsonl')) out.push(full);
  }
}

export interface CodexRolloutLocator {
  /** The interactive session's rollout for this cwd, or null when none can be identified. */
  locate(): string | null;
}

/**
 * Newest rollout whose session_meta names this cwd AND an interactive originator. The
 * originator filter matters: a `codex exec` or review run from the same directory writes its
 * own, newer rollout, and watching that one would report every delivery as never received.
 */
export function createCodexRolloutLocator(sessionsDir: string, cwd: string): CodexRolloutLocator {
  const wanted = realpathOrSelf(cwd);
  const metaCache = new Map<string, RolloutMeta>();
  return {
    locate() {
      const files: string[] = [];
      listRollouts(sessionsDir, files);
      const dated = files
        .map((file) => {
          try {
            return { file, mtimeMs: fs.statSync(file).mtimeMs };
          } catch {
            return null;
          }
        })
        .filter((entry): entry is { file: string; mtimeMs: number } => entry !== null)
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, LOCATE_SCAN_LIMIT);
      for (const { file } of dated) {
        let meta = metaCache.get(file);
        if (!meta) {
          try {
            meta = parseRolloutMeta(readHead(file));
          } catch {
            continue;
          }
          metaCache.set(file, meta);
        }
        if (meta.originator !== 'codex-tui' || !meta.cwd) continue;
        if (realpathOrSelf(meta.cwd) === wanted) return file;
      }
      return null;
    },
  };
}

/** Current size, so a caller can read only what codex writes after its submit. */
export function rolloutSize(file: string): number {
  return fs.statSync(file).size;
}

function readTailLines(file: string, fromOffset?: number): string[] {
  const size = fs.statSync(file).size;
  const tailStart = Math.max(0, size - TAIL_READ_BYTES);
  // An offset past the end means the file was replaced; fall back to the tail.
  const fromStart = fromOffset !== undefined && fromOffset <= size ? fromOffset : undefined;
  const start = fromStart !== undefined ? Math.max(fromStart, tailStart) : tailStart;
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(size - start);
    const n = fs.readSync(fd, buf, 0, buf.length, start);
    const lines = buf.subarray(0, n).toString('utf8').split('\n');
    if (start > 0 && start !== fromStart) lines.shift(); // a tail read starts mid-line
    return lines;
  } finally {
    fs.closeSync(fd);
  }
}

function userText(payload: any): string | null {
  if (payload?.type !== 'message' || payload?.role !== 'user' || !Array.isArray(payload.content)) return null;
  return payload.content
    .filter((part: any) => typeof part?.text === 'string')
    .map((part: any) => part.text)
    .join('');
}

/**
 * Looks for the prompt among user messages written at or after `sinceMs`, then for how the
 * turn it started went. Matching is on the WHOLE prompt (whitespace-insensitive), never a
 * tail fingerprint: prompts from one template share their tail, so a tail match could
 * credit this delivery with an earlier one's receipt. A message holding two queued prompts
 * (codex submits a composer of both as one) matches each.
 */
export function inspectRolloutSubmission(file: string, prompt: string, sinceMs: number, fromOffset?: number): RolloutSubmission {
  const needle = stripWhitespace(prompt);
  const cutoff = sinceMs - CLOCK_SLACK_MS;
  const result: RolloutSubmission = { recorded: false, usageLimitMessage: null, settled: false };
  if (!needle) return result;
  for (const line of readTailLines(file, fromOffset)) {
    if (!line) continue;
    let row: any;
    try {
      row = JSON.parse(line);
    } catch {
      continue; // a line still being written
    }
    const ts = Date.parse(row?.timestamp ?? '');
    if (!Number.isFinite(ts) || ts < cutoff) continue;
    const payload = row?.payload;
    if (!result.recorded) {
      const text = userText(payload);
      if (text !== null && stripWhitespace(text).includes(needle)) result.recorded = true;
      continue;
    }
    if (payload?.type === 'task_complete') {
      if (payload?.error?.codex_error_info === 'usage_limit_exceeded') {
        result.usageLimitMessage = String(payload.error.message ?? 'usage limit exceeded');
      }
      result.settled = true;
      return result;
    }
    // Any completed non-user item means the model answered: the turn is working, not refused.
    if (payload?.type === 'item_completed' && payload?.item?.type && payload.item.type !== 'UserMessage') {
      result.settled = true;
      return result;
    }
  }
  return result;
}
