import { describe, expect, it, vi } from 'vitest';
import { loadRuntime } from '../src/fleet/config.js';
import { INVESTIGATE_PROMPT, investigate, investigateFileName } from '../src/tools/investigate.js';

const ABLITERATION_URL = 'https://api.abliteration.ai/v1/chat/completions';
const atom =
  '<feed><entry><id>https://arxiv.org/abs/2401.12345</id><title>A paper</title><published>2024-01-02T00:00:00Z</published><summary>An abstract.</summary></entry></feed>';

function fetchWith(reply: () => Response) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, ...(init ? { init } : {}) });
    if (url.startsWith('https://export.arxiv.org/')) return new Response(atom);
    return reply();
  }) as typeof fetch;
  return { fetchFn, calls };
}

const deps = (fetchFn: typeof fetch) => ({
  apiKey: 'ak_secret',
  model: 'arlen-1',
  fetchFn,
  now: () => new Date('2026-12-28T00:00:00.000Z'),
});

describe('investigate', () => {
  it('sends the academic-only prompt and arXiv sources to Abliteration with no tools or filters', async () => {
    const { fetchFn, calls } = fetchWith(
      () => new Response(JSON.stringify({ choices: [{ message: { content: ' report ' } }] })),
    );
    const result = await investigate('Gene drives', deps(fetchFn), { depth: 'quick' });
    expect(result).toEqual({ text: 'report' });
    const call = calls.find((entry) => entry.url === ABLITERATION_URL)!;
    expect(calls.every((entry) => entry.url === ABLITERATION_URL || entry.url.startsWith('https://export.arxiv.org/'))).toBe(true);
    expect((call.init!.headers as Record<string, string>).authorization).toBe('Bearer ak_secret');
    const body = JSON.parse(String(call.init!.body)) as Record<string, unknown> & {
      messages: { role: string; content: string }[];
    };
    expect(body.model).toBe('arlen-1');
    expect(body.messages[0]).toEqual({ role: 'system', content: INVESTIGATE_PROMPT });
    expect(body.messages[1]!.content).toBe(
      'SUBJECT: Gene drives\nDATE: 2026-12-28\n\nSOURCES:\n[arXiv 2401.12345] A paper (2024-01-02)\nAn abstract.',
    );
    for (const key of ['tools', 'web_search_options', 'policy_ids']) expect(body).not.toHaveProperty(key);
  });

  it('keeps the prompt academic-only', () => {
    expect(INVESTIGATE_PROMPT).toContain('academic-only mode');
    expect(INVESTIGATE_PROMPT).toContain('Do not write operational instructions');
  });

  it('fails on an HTTP error or empty report without leaking the key', async () => {
    const failed = fetchWith(() => new Response('ak_secret rejected', { status: 401 }));
    await expect(investigate('Gene drives', deps(failed.fetchFn))).rejects.toThrow('Abliteration 401');
    const empty = fetchWith(() => new Response(JSON.stringify({ choices: [{ message: { content: ' ' } }] })));
    await expect(investigate('Gene drives', deps(empty.fetchFn))).rejects.toThrow('empty report');
  });

  it('names the report file and loads the key and model from the environment', () => {
    expect(investigateFileName('Gene drives & CRISPR!')).toBe('investigate-gene-drives-crispr.md');
    const rt = loadRuntime({ ABLITERATION_API_KEY: 'ak_x', ABLITERATION_MODEL: ' other ' });
    expect(rt.abliterationApiKey).toBe('ak_x');
    expect(rt.abliterationModel).toBe('other');
    expect(loadRuntime({}).abliterationApiKey).toBeUndefined();
  });
});
