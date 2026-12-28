/**
 * Buzz channels whose text must never leave this machine. Saving a memory and searching with a
 * prompt both send text to an outside model for its vector, and Jeremy hasn't agreed to that
 * for his job search. Buzz itself keeps the messages.
 */
const PRIVATE_CHANNEL_IDS = ['0fba9456-db21-4775-9710-6df421e8db21']; // job-applications

/** True when the text comes from, or names, a private channel. Too much is better than too little here. */
export function mentionsPrivateChannel(text: string): boolean {
  const lower = text.toLowerCase();
  return PRIVATE_CHANNEL_IDS.some((id) => lower.includes(id));
}
