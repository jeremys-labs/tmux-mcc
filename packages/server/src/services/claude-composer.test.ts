import { describe, expect, it } from 'vitest';
import { claudeBoxState, readClaudeScreen } from './claude-composer.js';

// Rows as Claude Code 2.1.358 draws them, recorded with `tmux capture-pane -p -e`.
const G = '\x1b[38;5;244m';
const rule = `${G}${'─'.repeat(82)}`;
const footer = '\x1b[39m  \x1b[38;5;211m⏵⏵ bypass permissions on\x1b[38;5;248m (shift+tab to cycle)';
const screen = (box: string[], opts: { top?: string; footer?: string; above?: string } = {}) => [
  '\x1b[38;5;248m\x1b[48;5;236m❯ \x1b[38;5;231man earlier message\x1b[39m',
  '\x1b[49m\x1b[38;5;231m⏺\x1b[39m Done, thank you.',
  opts.above ?? '\x1b[38;5;248m✻\x1b[39m \x1b[38;5;248mCooked for 11s · done 6:21 PM\x1b[39m',
  opts.top ?? rule,
  ...box,
  rule,
  opts.footer ?? `${footer}\x1b[39m`,
  '',
  '',
].join('\n');
const box = (text: string) => `\x1b[39m❯\u00a0${text}\x1b[7m \x1b[0m`;
const state = (raw: string, prompt?: string) => claudeBoxState(readClaudeScreen(raw), prompt);

describe('reading the Claude window', () => {
  it('knows an empty input box, and that a finished turn is not work', () => {
    expect(readClaudeScreen(screen([box('')]))).toMatchObject({ working: false, scrolled: false });
    expect(state(screen([box('')]))).toBe('empty');
  });

  it('sees work in the status line, or in the spinner when a hint replaces the status line', () => {
    const busy = screen([box('')], { footer: `${footer} · esc to interrupt\x1b[39m` });
    const hint = screen([box('')], {
      footer: '\x1b[39m  \x1b[38;5;248mpaste again to expand\x1b[39m',
      above: '\x1b[38;5;174m✳\x1b[39m \x1b[38;5;174mShimmyin\x1b[38;5;216mg…\x1b[38;5;174m \x1b[39m(2m 6s · ↓ 12.1k tokens)',
    });
    expect(readClaudeScreen(busy).working).toBe(true);
    expect(readClaudeScreen(hint).working).toBe(true);
  });

  it('does not take a question box, an old message or an unreadable screen for the input box', () => {
    expect(state(`${rule}\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel`)).toBe('none');
    expect(state(`${rule}\n❯ 1. Yes\n  2. No\n${rule}\n Esc to cancel`)).toBe('none');
    expect(state('❯ an earlier message\n⏺ Done')).toBe('none');
    expect(claudeBoxState(readClaudeScreen(null))).toBe('none');
  });

  it('ignores dim hint text, but not a color whose number happens to be 2', () => {
    expect(state(screen([box('\x1b[2mPress up to edit queued messages\x1b[22m')]))).toBe('empty');
    expect(state(screen([box('\x1b[38;5;2mtyped\x1b[39m')]))).toBe('other');
    expect(state(screen([box('\x1b[38;2;2;2;2mtyped\x1b[39m')]))).toBe('other');
  });
});

describe('whose text is in the box', () => {
  const rows = Array.from({ length: 60 }, (_, i) => `row ${i} of a mail with some words in it`);
  const prompt = `${rows.join('\n')}\n`;

  it('recognizes our whole prompt, wrapped or not', () => {
    expect(state(screen([box('[Agent Mail] hello'), '  there']), '[Agent Mail] hello there')).toBe('ours');
    expect(state(screen([box('[Agent Mail] hel'), '  lo there']), '[Agent Mail] hello there')).toBe('ours');
  });

  it('recognizes the end of a long prompt whose first rows are out of sight', () => {
    const top = `${G}─── ↑ 45 more ${'─'.repeat(60)}`;
    expect(state(screen(rows.slice(45).map((row) => `  ${row}`), { top }), prompt)).toBe('ours');
  });

  it('recognizes our prompt with folded pasted blocks between its parts', () => {
    const folded = `row 0 of a mail [Pasted text #1 +20 lines] row 30 of a mail with some words in it [Pasted text #2 +27 lines]${rows[59]}`;
    expect(state(screen([box(folded)]), prompt)).toBe('ours');
  });

  it.each([
    ['one letter after our text', '[Agent Mail] hello therex'],
    ['one letter before it', 'x[Agent Mail] hello there'],
    ['one letter inside it', '[Agent Mail] helxlo there'],
    ['our text with its end missing', '[Agent Mail] hello'],
    ['the end of our text alone', 'hello there'],
    ['only what a person typed', 'please wait'],
    ['nothing but a folded block', '[Pasted text #1 +20 lines]'],
  ])('leaves %s alone', (_name, text) => {
    expect(state(screen([box(text)]), '[Agent Mail] hello there')).toBe('other');
  });

  it('leaves a scrolled box alone when something was typed after our text', () => {
    const top = `${G}─── ↑ 45 more ${'─'.repeat(60)}`;
    expect(state(screen([...rows.slice(45), 'wait'].map((row) => `  ${row}`), { top }), prompt)).toBe('other');
  });

  it('leaves a scrolled box alone when the last row of our text is gone', () => {
    const top = `${G}─── ↑ 45 more ${'─'.repeat(60)}`;
    expect(state(screen(rows.slice(45, 59).map((row) => `  ${row}`), { top }), prompt)).toBe('other');
  });
});
