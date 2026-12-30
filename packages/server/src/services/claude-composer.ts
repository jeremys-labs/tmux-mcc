/**
 * Reads Claude Code's input box from a rendered screen (`tmux capture-pane -p -e`).
 *
 * Three questions, because each wrong answer cost mail (2026-12-28, Nova got nothing for 2h20):
 *   - is Claude working?
 *   - is there an input box at all? A question box also shows `❯`, but only the input box has
 *     `❯` + a NO-BREAK space between two rules. Text typed anywhere else is simply gone.
 *   - what is in it: nothing, exactly the prompt we typed, or something else? "Something else"
 *     may be a person typing, so nothing may ever be submitted or typed over it.
 */
const RULE = /^\s*─{3,}/u;
const BOX_PROMPT = /^❯(?:\u00a0|$)/u;
/** `✻ Brewing…` or `· Brewing… (2m 6s · …)`; a finished turn reads `✻ Brewed for 9s · done`. */
const SPINNER = /^[·✢✳✶✻✽*]\s+\S+…(?:\s|$)/u;
// A label at the edge of the window goes on in the next row. Read as one row only, it hid our own
// text from us: on 2026-12-30 Eli and Nova each sat on an unsent mail for over ten minutes.
const PASTE_CHIP = /\[Pasted\s+text\s+#\d+(?:\s+\+\d+\s+lines?)?\]/;

export type ClaudeBoxState = 'empty' | 'ours' | 'other' | 'none';

export interface ClaudeScreen {
  working: boolean;
  /** Text in the input box, or null when no input box is visible. */
  box: string | null;
  /** The box is taller than the window: its first rows are out of sight. */
  scrolled: boolean;
}

/** Drops escape codes, and text drawn dim: that is a hint from Claude, not something typed. */
function plainText(raw: string): string {
  let out = '';
  let dim = false;
  let last = 0;
  for (const match of raw.matchAll(/\x1b\[([0-9;:]*)([A-Za-z])/g)) {
    if (!dim) out += raw.slice(last, match.index);
    last = match.index + match[0].length;
    if (match[2] !== 'm') continue;
    const codes = match[1] === '' ? ['0'] : match[1].split(';');
    for (let i = 0; i < codes.length; i += 1) {
      const code = codes[i];
      // 38;5;N and 38;2;R;G;B carry numbers that are not codes: a color 2 is not "dim".
      if (code === '38' || code === '48') i += codes[i + 1] === '5' ? 2 : 4;
      else if (code === '2') dim = true;
      else if (code === '0' || code === '22') dim = false;
    }
  }
  return dim ? out : out + raw.slice(last);
}

export function readClaudeScreen(raw: string | null): ClaudeScreen {
  if (raw === null) return { working: false, box: null, scrolled: false };
  // Line by line would lose a color that runs on; strip first, then split.
  const lines = plainText(raw).split('\n').map((line) => line.trimEnd());
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  let bottom = lines.length - 1;
  while (bottom >= 0 && !RULE.test(lines[bottom])) bottom -= 1;
  let top = bottom - 1;
  while (top >= 0 && !RULE.test(lines[top])) top -= 1;

  const footer = lines.slice(Math.max(bottom + 1, lines.length - 8));
  const above = lines.slice(Math.max(0, top - 20), Math.max(0, top));
  const working = footer.some((line) => /esc to interrupt/i.test(line))
    || above.some((line) => SPINNER.test(line));

  if (top < 0) return { working, box: null, scrolled: false };
  const scrolled = /↑ \d+ more/.test(lines[top]);
  const rows = lines.slice(top + 1, bottom);
  if (!scrolled && !BOX_PROMPT.test(rows[0] ?? '')) return { working, box: null, scrolled };
  return { working, box: rows.join('\n').replace(BOX_PROMPT, ''), scrolled };
}

function squash(text: string): string {
  return text.replace(/\s+/g, '');
}

/**
 * True only when everything visible in the box is our prompt, in order, down to its last
 * character. One extra or missing character is somebody else's and makes it false. Blocks
 * Claude folded to `[Pasted text #1 +20 lines]` may stand for any stretch of the prompt.
 */
function holdsExactly(screen: ClaudeScreen, prompt: string): boolean {
  const wanted = squash(prompt);
  const parts = (screen.box ?? '').split(PASTE_CHIP).map(squash);
  if (wanted === '' || parts.every((part) => part === '')) return false;
  let from = 0;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    const first = i === 0;
    const final = i === parts.length - 1;
    if (final && part !== '') {
      const at = wanted.length - part.length;
      return wanted.endsWith(part) && at >= from && (!first || screen.scrolled || at === 0);
    }
    if (first && !screen.scrolled) {
      if (!wanted.startsWith(part)) return false;
      from = part.length;
    } else {
      const at = wanted.indexOf(part, from);
      if (at < 0) return false;
      from = at + part.length;
    }
  }
  return true;
}

export function claudeBoxState(screen: ClaudeScreen, prompt?: string): ClaudeBoxState {
  if (screen.box === null) return 'none';
  if (squash(screen.box) === '' && !screen.scrolled) return 'empty';
  return prompt !== undefined && holdsExactly(screen, prompt) ? 'ours' : 'other';
}
