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
/**
 * Stands for the marker while we work: a character that no text has, and the bracket, because the list stops at one.
 * The marker itself is long enough to look like a value.
 */
const OUT = "\uFDD0]";
/** Where a password is kept is not a password. */
const KEPT_AT = "op://|1Password";
/** Quoted or not. A variable ($TOKEN) or a placeholder (<token>) is no value. */
const VALUE = `(?!["']?(?:[$<]|${KEPT_AT}))(?:"[^"\\n]+"|'[^'\\n]+'|[^\\s"']+)`;
/** The same after a word that is also used in sentences: not a small word, and at least 6 long. */
const PLAIN_VALUE = `(?!(?:option|options|argument|flag|flags|value|which|because|should|instead|before|without|parameter|is|to)\\b)(?!["']?(?:[$<]|${KEPT_AT}))(?:"[^"\\n]+"|'[^'\\n]+'|[^\\s"']{6,})`;
/** Between a program and its option, on one line. Not longer, so that no text can make this slow. */
const NEAR = "[^\\n|;&]{0,200}?";
const SECRET = "(?:passw\\w*|passphrase|token|secret|api[_-]?key)";

const FORMS: [RegExp, string][] = [
  [/\b(?:tvly-|nsec1)[\w-]{8,}/gi, OUT],
  // A login in an address.
  [/(:\/\/[^\s/@:]*:)(?![$<])[^\s/@]+@/g, `$1${OUT}@`],
  // The addresses of the TV provider: name and password, then a number.
  [/(\/(?:movie|series|live|timeshift)\/)[^\s/\uFDD0]+\/[^\s/]+(?=\/\d)/gi, `$1${OUT}`],
  // The short form has no such word, so not on this machine and not for a path that programs use.
  [/(:\/\/(?!(?:localhost|127\.[\d.]+):)[^\s/:@]+:\d+\/)(?!(?:api|v\d+|items|users|shows|videos|repos)\/)[^\s/]+\/[^\s/]+(?=\/\d+(?:\.\w+)?(?:[\s"'?|<>)\]\\,;]|$))/gi, `$1${OUT}`],
  [/(\/api\/webhooks\/\d+\/)[\w-]+/gi, `$1${OUT}`],
  // curl -u name:password. Not an address, a date format (date -u +%H:%M) or two numbers (docker -u 1000:1000).
  [/(\s(?:-u\s*|--user[\s=]+)["']?(?!\+|\d+:\d+(?!\S))[^\s:"']+:)(?!\/\/|[$<])[^\s"']+/g, `$1${OUT}`],
  [/(\s(?:-b|--cookie)[\s=]*)(?:"[^"\n]*=[^"\n]*"|'[^'\n]*=[^'\n]*'|[^\s"'=]+=\S+)/g, `$1${OUT}`],
  [new RegExp(`((?<![\\w-])--[\\w-]*${SECRET}[\\s=]+)${PLAIN_VALUE}`, "gi"), `$1${OUT}`],
  [new RegExp(`((?<![\\w-])--(?:[\\w-]*-)?key[\\s=]+["']?)(?=[^\\s"']*\\d)(?=[^\\s"']*[A-Za-z])[^\\s"'$<./]{12,}`, "gi"), `$1${OUT}`],
  [new RegExp(`(\\bsshpass\\s+-p\\s*)${VALUE}`, "g"), `$1${OUT}`],
  [new RegExp(`(\\b(?:mysql\\w*|mariadb[\\w-]*)\\s(?:${NEAR}\\s)?-p)${VALUE}`, "g"), `$1${OUT}`],
  [new RegExp(`(\\bssh-keygen\\s(?:${NEAR}\\s)?-[NP]\\s*)${VALUE}`, "g"), `$1${OUT}`],
  // openssl. Not every "pass:", because "pass: 28 tests" is a result.
  [/(\s-pass(?:in|out)?\s+["']?pass:)[^\s"']+/g, `$1${OUT}`],
  [/((?<!\w)\w*_PASS\\?["']?\s*[=:]\s*\\?["']?)(?!\d+\b|true\b|false\b|[$<])[^\s"'\\,;]{4,}/gi, `$1${OUT}`],
  // In words. With a digit, because "the password manager" is no password.
  [new RegExp(`(\\b(?:password(?:\\s+(?:is|was):?)?\\s+|pw\\s*[:=]\\s*)["'\`]?)(?!${KEPT_AT})(?=[^\\s"'\`]*\\d)[^\\s"'\`]{6,}`, "gi"), `$1${OUT}`],
  // .netrc. Without the start of such a line it may be a sentence: "the login page password reset".
  [new RegExp(`(\\b(?:machine\\s+\\S+|default)\\s+login\\s+\\S+\\s+password\\s+)(?!${KEPT_AT})\\S+`, "gi"), `$1${OUT}`],
  [new RegExp(`(\\blogin\\s+\\S+\\s+password\\s+)(?!${KEPT_AT})(?=\\S*\\d)\\S+`, "gi"), `$1${OUT}`],
  [new RegExp(`(\\bpassword for [^\\s:]+(?:://[^\\s:]+)?:\\s*)(?!\\s|${KEPT_AT})\\S+`, "gi"), `$1${OUT}`],
  // A line of .pgpass, a table, and a settings file of macOS.
  [/^([^\s:]+:(?:\d+|\*):[^\s:]+:[^\s:]+:)\S+$/gm, `$1${OUT}`],
  [new RegExp(`(\\b${SECRET}\\s*\\|\\s*)(?=[^\\s|]*\\d)[^\\s|]{6,}`, "gi"), `$1${OUT}`],
  [new RegExp(`(<key>[^<\\n]{0,100}?${SECRET}[^<\\n]{0,100}</key>\\s*<string>)[^<]+`, "gi"), `$1${OUT}`],
  [/(\bcookie\\?["']?\s*[:=]\s*\\?["']?)(?=[^\s=;"']+=)[^"'\n]+/gi, `$1${OUT}`],
  [/(\bauthorization\\?["']?\s*[:=]\s*\\?["']?basic\s+)[\w+/=-]+/gi, `$1${OUT}`],
  // Inside a string of a program, quotes have a backslash.
  [new RegExp(`(${SECRET}\\\\["']\\s*:\\s*\\\\["'])[^"'\\\\]+`, "gi"), `$1${OUT}`],
];

/** A private key, PEM or PGP. */
const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----(?:(?!-----BEGIN )[\s\S])*?-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;
/**
 * One without its end, because the text was cut. Only the lines that look like key material go, so a sentence about
 * "-----BEGIN PRIVATE KEY-----" keeps the rest of its text. The list may have taken the `-----BEGIN` already.
 */
const LINE_END = "(?:\\s|\\\\+[nr]\\0?)";
const CUT_PRIVATE_KEY = new RegExp(
  "(?:-----BEGIN|\uFDD0\\]) [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----" +
    `${LINE_END}*(?:[\\w-]+: [^\\n\\\\]*${LINE_END}+){0,5}(?:[A-Za-z0-9+/=]{16,}${LINE_END}*)+`,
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

function eachCode(text: string, onKey: string): { text: string; kept: number } {
  let kept = 0;
  const out = text.replace(CODE, (code, at: number) => {
    const before = text.slice(Math.max(0, at - 40), at);
    const isKey = !NAMED_AS_ID.test(before) &&
      (WORD_BEFORE.test(before) || WORD_AFTER.test(text.slice(at + 32, at + 52)));
    if (isKey) return onKey;
    kept++;
    return code;
  });
  return { text: out, kept };
}

/** How many 32-digit codes stay in a text. For counting what this lets through, without showing any of it. */
export function countKeptCodes(text: string): number {
  return eachCode(text, MARKER).kept;
}

/**
 * `others` blanks by the list of the caller. It runs first and on the text as it is, so that nothing it catches gets
 * through because of the forms: one that took a piece out of `password=nsec1...!1234` would leave too little for the list.
 */
export function blankForms(text: string, others: (text: string) => string): string {
  const list = (part: string) => others(part).replaceAll(MARKER, OUT);
  // Only whole private keys go before it: its pattern for `private_key": "-----BEGIN` would take the start and leave the rest.
  let out = list(text.replaceAll(MARKER, OUT).replace(PRIVATE_KEY, OUT));
  // Inside JSON or a program a new line is the letters \n, and `\npassword` is one word for a pattern. The same goes for
  // a color, such as \u001b[32m, and for %0A in an address. A NUL parts them; no stored text can have one of its own.
  out = list(out.replace(/\\(?:(?:u001b|x1b|033|e)\[[\d;]*m|u000[9ad]|[nrtfv])|%0[9ad]/gi, "$&\0")).replace(CUT_PRIVATE_KEY, OUT);
  for (const [pattern, to] of FORMS) out = out.replace(pattern, to);
  return eachCode(out, OUT).text.replaceAll("\0", "").replaceAll(OUT, MARKER);
}
