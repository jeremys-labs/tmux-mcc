import { NoAnswer, ServiceDown } from './conversation-job.js';
import { MAX_ANSWER_TOKENS } from './conversation-review.js';

/** The request itself was refused, so asking about another conversation can still work. */
const ABOUT_THIS_REQUEST = new Set([400, 413, 422]);
const TIMEOUT_MS = 180_000;

function failure(status: number): Error {
  return ABOUT_THIS_REQUEST.has(status) ? new NoAnswer(`OpenRouter refused the question: ${status}`, 0) : new ServiceDown(`OpenRouter: ${status}`, 0);
}

/** One question to OpenRouter, with its price. */
export async function askModel(key: string, model: string, messages: { role: string; content: string }[], timeoutMs = TIMEOUT_MS): Promise<{ response: unknown; cost: number | null }> {
  let status = 0, answer: { usage?: { cost?: number }; error?: { code?: number } };
  try {
    const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, max_tokens: MAX_ANSWER_TOKENS, response_format: { type: 'json_object' }, messages }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    status = response.status;
    if (!response.ok) throw failure(status);
    answer = await response.json() as typeof answer;
  } catch (error) {
    if (error instanceof ServiceDown || error instanceof NoAnswer) throw error;
    if ((error as Error).name === 'TimeoutError') throw new NoAnswer('OpenRouter took too long', null);
    // Once the 200 is in, the answer may be on the bill, even if it broke off on the way.
    throw new ServiceDown(`OpenRouter: ${(error as Error).message}`, status === 200 ? null : 0);
  }
  // OpenRouter also reports failures of the model's provider inside a normal reply.
  if (answer.error) throw failure(Number(answer.error.code));
  return { response: answer, cost: answer.usage?.cost ?? null };
}
