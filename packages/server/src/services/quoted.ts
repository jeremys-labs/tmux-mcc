/**
 * For text in an automatic mail that the mail's author didn't write: facts, error messages.
 * agent-mail refuses a mail that puts work off or estimates in hours or days, except in quoted text.
 */
export const quoted = (text: string) => text.replace(/^/gm, '> ');
