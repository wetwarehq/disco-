import { describe, expect, it } from 'vitest';
import { THREAD_NAME_PROMPT } from '../src/discord/thread-prompt.js';
import { fallbackThreadName, threadName } from '../src/discord/thread-name.js';

function response(content: string, status = 200): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status });
}

function stubFetch(result: Response | Error): {
  calls: { input: RequestInfo | URL; init?: RequestInit }[];
  fetchFn: typeof fetch;
} {
  const calls: { input: RequestInfo | URL; init?: RequestInit }[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ input, init });
    if (result instanceof Error) throw result;
    return result;
  }) as typeof fetch;
  return { calls, fetchFn };
}

const options = (fetchFn: typeof fetch) => ({
  apiKey: 'test-key',
  model: 'openrouter/google/gemini-model',
  fetchFn,
});

describe('fallbackThreadName', () => {
  it('uses three normalized slug words and an emoji suffix', () => {
    expect(fallbackThreadName('Frontier world models for agents')).toBe('frontier-world-models-🧵');
    expect(fallbackThreadName('Über AI')).toBe('uber-ai-research-🧵');
    expect(fallbackThreadName('research')).toBe('research-thread-notes-🧵');
    expect(fallbackThreadName('ABCDEFGHIJKLMNOPQRSTUV next')).toBe('abcdefghijklmnopqrst-next-research-🧵');
    expect(fallbackThreadName('')).toBe('research-thread-notes-🧵');
  });
});

describe('threadName', () => {
  it('uses the OpenRouter response and sends the expected request', async () => {
    const { calls, fetchFn } = stubFetch(response(JSON.stringify({ slugs: ['swarms', 'from', 'ensemble'], emoji: '🐝' })));
    const subject = `A research subject ${'x'.repeat(600)}`;

    await expect(threadName(subject, options(fetchFn))).resolves.toBe('swarms-from-ensemble-🐝');

    expect(calls).toHaveLength(1);
    expect(calls[0]!.input).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(calls[0]!.init?.method).toBe('POST');
    expect(calls[0]!.init?.headers).toEqual({
      'content-type': 'application/json',
      authorization: 'Bearer test-key',
    });
    expect(calls[0]!.init?.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({
      model: 'google/gemini-model',
      temperature: 0,
      max_tokens: 200,
      messages: [
        { role: 'system', content: THREAD_NAME_PROMPT },
        { role: 'user', content: subject.slice(0, 500) },
      ],
    });
  });

  it.each([
    ['two slugs', { slugs: ['swarms', 'from'], emoji: '🐝' }],
    ['an uppercase slug', { slugs: ['Swarms', 'from', 'ensemble'], emoji: '🐝' }],
    ['two emojis', { slugs: ['swarms', 'from', 'ensemble'], emoji: '🐝🦋' }],
    ['a non-emoji character', { slugs: ['swarms', 'from', 'ensemble'], emoji: 'x' }],
  ])('falls back for %s', async (_label, result) => {
    const { fetchFn } = stubFetch(response(JSON.stringify(result)));

    await expect(threadName('Frontier world models', options(fetchFn))).resolves.toBe(
      'frontier-world-models-🧵',
    );
  });

  it.each([
    ['a non-OK HTTP response', () => stubFetch(response('ignored', 503))],
    ['a fetch error', () => stubFetch(new Error('network failure'))],
    ['non-JSON response content', () => stubFetch(response('no JSON here'))],
  ])('falls back on %s', async (_label, makeFetch) => {
    const { fetchFn } = makeFetch();

    await expect(threadName('Frontier world models', options(fetchFn))).resolves.toBe(
      'frontier-world-models-🧵',
    );
  });
});
