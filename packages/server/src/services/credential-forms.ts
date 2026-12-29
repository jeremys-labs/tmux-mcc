// The forms of a key or login that the list in credential-redaction.ts lets through (dc-20261228-001).
//
// THIS FILE IS THE SAME, BYTE FOR BYTE, IN TWO REPOSITORIES: open-brain (supabase/functions/open-brain-mcp)
// and mcc-tmux (packages/server/src/services). credential-redaction.test.ts compares them. It imports nothing.
//
// Blanking can't be undone: the text is overwritten before it is stored. So each form names what stands in
// front of the value and keeps it, and where that is also ordinary English ("the password manager", "--token
// is required") the value has to look like one.
//
// A `(?<!...)` in front of a repeat makes it start once for each word. Without it a long a.a.a.a. takes seconds.

const MARKER = "[REDACTED]";
/** Where a password is kept is not a password. */
const KEPT_AT = "op://|1Password";
/** Quoted or not. A variable ($TOKEN) or a placeholder (<token>) is no value. */
const VALUE = `(?!["']?(?:[$<]|${KEPT_AT}))(?:"[^"\\n]+"|'[^'\\n]+'|[^\\s"']+)`;
/** The same after a word that is also used in sentences: not a small word, and at least 6 long. */
const PLAIN_VALUE = `(?!(?:option|options|argument|flag|flags|value|which|because|should|instead|before|without|parameter|is|to)\\b)(?!["']?(?:[$<]|${KEPT_AT}))(?:"[^"\\n]+"|'[^'\\n]+'|[^\\s"']{6,})`;
/**
 * Between a program and its option, in one command. A backslash at the end of a line goes on with the next one. Not longer,
 * so that no text can make this slow. An address after curl may have a & in it.
 */
const NEAR = "(?:(?:[^\\n|;&\\\\]|\\\\[\\s\\S]){0,200}?\\s)?";
const CURL = "\\bcurl\\s(?:(?:[^\\n\\\\]|\\\\[\\s\\S]){0,300}?\\s)?";
const COOKIE = `(?:"[^"\\n]*=[^"\\n]*"|'[^'\\n]*=[^'\\n]*'|[^\\s"'=]+=\\S+)`;
const SECRET = "(?:passw\\w*|passphrase|token|secret|api[_-]?key)";

/** What stands in front of a value and stays, the value, and the flags. */
const FORMS: RegExp[] = ([
  ["", /\b(?:tvly-|nsec1)[\w-]{8,}/, "gi"],
  // A login in an address.
  [/:\/\/[^\s/@:]*:/, /(?![$<])[^\s/@]+(?=@)/, "g"],
  // The addresses of the TV provider: name and password, then a number.
  [/\/(?:movie|series|live|timeshift)\//, /(?!\[REDACTED\])[^\s/]+\/[^\s/]+(?=\/\d)/, "gi"],
  // The short form has no such word, so not on this machine and not for a path that programs use.
  [/:\/\/(?!(?:localhost|127\.[\d.]+):)[^\s/:@]+:\d+\//, /(?!(?:api|v\d+|items|users|shows|videos|repos)\/)[^\s/]+\/[^\s/]+(?=\/\d+(?:\.\w+)?(?:[\s"'?|<>)\]\\,;]|$))/, "gi"],
  [/\/api\/webhooks\/\d+\//, /[\w-]+/, "gi"],
  // curl -u name:password, also without a name. Not an address, a date format (date -u +%H:%M) or two numbers
  // (docker -u 1000:1000, or :1000). A name may start with a = only where that can't be the one after --user.
  [/\s(?:-u\s+["']?|--user[\s=]+(?:["']|(?!=)))(?!\+|\d*:\d+(?!\S))[^\s:"']*:/, /(?!\/\/|[$<])[^\s"']+/, "g"],
  [`${CURL}-u["']?(?!\\+)(?:[^\\s:"'-][^\\s:"']*)?:`, `(?!//|[$<])[^\\s"']+`, "g"],
  // A key as the name, with nothing after the colon. It has to look like one, or `curl -u name:` would go as well.
  [`${CURL}(?:-u\\s*|--user[\\s=]+)["']?`, `(?=[^\\s:"']*\\d)(?=[^\\s:"']*[A-Za-z])[^\\s:"'@$<]{16,}(?=:(?:["'\\s]|$))`, "g"],
  // A cookie. The short option only after curl, because `git checkout -b fix=login` and `go build -buildmode=pie` have it too.
  [`${CURL}-b\\s*`, COOKIE, "g"],
  [`(?<![\\w-])--cookie[\\s=]+`, COOKIE, "g"],
  [`(?<![\\w-])--[\\w-]*${SECRET}[\\s=]+`, PLAIN_VALUE, "gi"],
  [`(?<![\\w-])--(?:[\\w-]*-)?key[\\s=]+["']?`, `(?=[^\\s"']*\\d)(?=[^\\s"']*[A-Za-z])[^\\s"'$<./]{12,}`, "gi"],
  [`\\bsshpass\\s+-p\\s*`, VALUE, "g"],
  [`\\b(?:mysql\\w*|mariadb[\\w-]*)\\s${NEAR}-p`, VALUE, "g"],
  [`\\bssh-keygen\\s${NEAR}-[NP]\\s*`, VALUE, "g"],
  // openssl. Not every "pass:", because "pass: 28 tests" is a result.
  [/\s-pass(?:in|out)?\s+["']?pass:/, /[^\s"']+/, "g"],
  [/(?<!\w)\w*_PASS\\?["']?\s*[=:]\s*\\?["']?/, /(?!\d+\b|true\b|false\b|[$<])[^\s"'\\,;]{4,}/, "gi"],
  // In words. With a digit, because "the password manager" is no password.
  [`\\b(?:password(?:\\s+(?:is|was):?)?\\s+|pw\\s*[:=]\\s*)["'\`]?`, `(?!${KEPT_AT})(?=[^\\s"'\`]*\\d)[^\\s"'\`]{6,}`, "gi"],
  // .netrc. Without the start of such a line it may be a sentence: "the login page password reset".
  [`\\b(?:machine\\s+\\S+|default)\\s+login\\s+\\S+\\s+password\\s+`, `(?!${KEPT_AT})\\S+`, "gi"],
  [`\\blogin\\s+\\S+\\s+password\\s+`, `(?!${KEPT_AT})(?=\\S*\\d)\\S+`, "gi"],
  [`\\bpassword for [^\\s:]+(?:://[^\\s:]+)?:\\s*`, `(?!\\s|${KEPT_AT})\\S+`, "gi"],
  // A line of .pgpass, a table, and a settings file of macOS.
  [/^[^\s:]+:(?:\d+|\*):[^\s:]+:[^\s:]+:/, /\S+$/, "gm"],
  [`\\b${SECRET}\\s*\\|\\s*`, `(?=[^\\s|]*\\d)[^\\s|]{6,}`, "gi"],
  [`<key>[^<\\n]{0,100}?${SECRET}[^<\\n]{0,100}</key>\\s*<string>\\s*`, `[^<]+`, "gi"],
  [/\bcookie\\?["']?\s*[:=]\s*\\?["']?/, /(?=[^\s=;"']+=)[^"'\n]+/, "gi"],
  [/\bauthorization\\?["']?\s*[:=]\s*\\?["']?basic\s+/, /[\w+/=-]+/, "gi"],
  // Inside a string of a program, quotes have a backslash.
  [`${SECRET}\\\\["']\\s*:\\s*\\\\["']`, `[^"'\\\\]+`, "gi"],
] as [before: RegExp | string, value: RegExp | string, flags: string][]).map(([before, value, flags]) => {
  const source = (part: RegExp | string) => typeof part === "string" ? part : part.source;
  // Looks back, and doesn't take what stands in front along: in `ssh-keygen -p -N new -P old` both need the same start.
  // Not in the middle of spaces, or each of a long row would look back over all the others.
  // The same goes for a row of = where one may stand in front, such as a line of =====.
  const start = source(before).includes("[\\s=]+") ? "(?!\\s|(?<=[\\s=])=)" : "(?!\\s)";
  return new RegExp(`${start}(?<=${source(before)})${source(value)}`, flags);
});

/** A private key, PEM or PGP. */
const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----(?:(?!-----BEGIN )[\s\S])*?-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;
/**
 * One without its end, because the text was cut. Only the lines that look like key material go, so a sentence about
 * "-----BEGIN PRIVATE KEY-----" keeps the rest of its text.
 */
const LINE_END = "(?:\\s|\\\\+[nr])";
/**
 * Up to five header lines; behind the last one the key may follow after a space. One line is one header, however many
 * "A: " it has: when a line could be split in several ways, 400 characters took seconds.
 */
const HEADER = "[\\w-]+: [^\\n\\\\]*";
const NEXT_LINE = `(?:\\n|\\\\+[nr])${LINE_END}*`;
const HEADERS = `(?:${HEADER}${NEXT_LINE}){0,4}(?:${HEADER}(?:${NEXT_LINE}|[^\\S\\n]))?`;
const CUT_PRIVATE_KEY = new RegExp(
  "-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----" +
    `${LINE_END}*${HEADERS}(?:[A-Za-z0-9+/=]{16,}${LINE_END}*)+`,
  "g",
);

/**
 * A code of 32 hexadecimal digits: the shape of a Jellyfin key, and of a Jellyfin item and of an md5. Only the words
 * around it tell them apart (Isla, 2026-12-28): a key word within 40 characters before it or 20 after.
 */
const CODE = /(?<![0-9a-f])[0-9a-f]{32}(?![0-9a-f])/gi;
const KEY_WORD = "(?:(?<![A-Za-z])(?:[Aa]pi|API)?(?:[Kk]ey|KEY|[Tt]oken|TOKEN|[Ss]ecret|SECRET|[Pp]assword|PASSWORD)|(?<=[a-z])(?:Key|Token|Secret|Password))(?![A-Za-z])";
const WORD_BEFORE = new RegExp(KEY_WORD);
/** Not `<id>?api_key=`: there the word belongs to the next value. */
const WORD_AFTER = new RegExp(`${KEY_WORD}(?!\\\\?["']?\\s*[:=])`);
/** What an item's own address or id field looks like. */
const NAMED_AS_ID = /(?:\/|\b\w*[Ii][Dd]s?\\?["']?\s*[:=]\s*\\?["']?)$/;

type Span = [start: number, end: number];

function codes(text: string): { keys: Span[]; kept: number } {
  const all = [...text.matchAll(CODE)].map((found): Span => [found.index, found.index + 32]);
  const keys = all.filter(([start, end]) => {
    const before = text.slice(Math.max(0, start - 40), start);
    return !NAMED_AS_ID.test(before) && (WORD_BEFORE.test(before) || WORD_AFTER.test(text.slice(end, end + 20)));
  });
  return { keys, kept: all.length - keys.length };
}

/** How many 32-digit codes stay in a text. For counting what this lets through, without showing any of it. */
export function countKeptCodes(text: string): number {
  return codes(text).kept;
}

/**
 * Inside JSON or a program a new line is the letters \n, and `\npassword` is one word for a pattern. The same goes for a
 * color, such as \u001b[32m, and for %0A in an address. This covers them with as many NULs, so that places stay the same.
 */
const parted = (text: string) =>
  text.replace(/\\(?:(?:u001b|x1b|033|e)\[[\d;]*m|u000[9ad]|[nrtfv])|%0[9ad]/gi, (found) => "\0".repeat(found.length));

/**
 * Blanks what `list` finds, whole, and the values of the forms. Every pattern reads the text as it came, and only then all
 * they found goes at once. One after the other, a pattern could take a piece out of a password, and what stayed was too
 * short for the next: `password=nsec1...!1234` kept its end.
 *
 * The list also runs one after the other, as it did before there were forms: so what it blanked then, it blanks now.
 */
export function blankForms(text: string, list: RegExp[]): string {
  const spans = codes(text).keys;
  const add = (pattern: RegExp, view: string) => {
    for (const found of view.matchAll(pattern)) spans.push([found.index, found.index + found[0].length]);
  };
  // A marker that is in the text already looks like a value. As a span of its own, it is never cut.
  add(/\[REDACTED\]/g, text);
  for (const view of new Set([text, parted(text)])) {
    let step = view;
    for (const pattern of list) {
      add(pattern, view);
      add(pattern, step);
      // As long as what it stands for, so that places stay the same. With the bracket of a marker, where a value ends.
      step = step.replace(pattern, (found) => "R".repeat(found.length - 1) + "]");
    }
    for (const pattern of [PRIVATE_KEY, CUT_PRIVATE_KEY, ...FORMS]) add(pattern, view);
  }
  let out = "", at = 0;
  for (const [start, end] of spans.sort((a, b) => a[0] - b[0])) {
    if (start > at || !out) out += text.slice(at, start) + MARKER;
    at = Math.max(at, end);
  }
  return out + text.slice(at);
}
