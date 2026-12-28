import { describe, expect, it, vi } from 'vitest';
import { loadRuntime } from '../src/fleet/config.js';
import { INVESTIGATE_PROMPT, investigate, investigateFileName } from '../src/tools/investigate.js';

const ABLITERATION_URL = 'https://api.abliteration.ai/v1/chat/completions';
const atom =
  '<feed><entry><id>https://arxiv.org/abs/2401.12345</id><title>A paper</title><published>2024-01-02T00:00:00Z</published><summary>An abstract.</summary></entry></feed>';

function sse(content: string, finish: string | null = 'stop'): Response {
  const half = Math.ceil(content.length / 2);
  const events = [
    { choices: [{ delta: { reasoning: 'thinking' } }] },
    { choices: [{ delta: { content: content.slice(0, half) } }] },
    { choices: [{ delta: { content: content.slice(half) }, finish_reason: finish }] },
  ];
  return new Response(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`);
}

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
      () => sse(' report '),
    );
    const result = await investigate('Gene drives', deps(fetchFn), { depth: 'quick' });
    expect(result).toEqual({ text: 'report\n\n-# Academic-only: abstracts read; full PDFs not read.' });
    const call = calls.find((entry) => entry.url === ABLITERATION_URL)!;
    expect(calls.every((entry) => entry.url === ABLITERATION_URL || entry.url.startsWith('https://export.arxiv.org/'))).toBe(true);
    expect((call.init!.headers as Record<string, string>).authorization).toBe('Bearer ak_secret');
    const body = JSON.parse(String(call.init!.body)) as Record<string, unknown> & {
      messages: { role: string; content: string }[];
    };
    expect(body.model).toBe('arlen-1');
    expect(body.stream).toBe(true);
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
    const empty = fetchWith(() => sse(' '));
    await expect(investigate('Gene drives', deps(empty.fetchFn))).rejects.toThrow('empty report');
  });

  it('retries once on a timeout or 5xx, and rejects a cut-off report', async () => {
    let attempts = 0;
    const flaky = fetchWith(() => {
      attempts += 1;
      if (attempts === 1) throw new DOMException('timeout', 'TimeoutError');
      return sse('report');
    });
    expect((await investigate('Gene drives', deps(flaky.fetchFn))).text).toContain('report');
    expect(attempts).toBe(2);

    let failures = 0;
    const down = fetchWith(() => {
      failures += 1;
      return new Response('down', { status: 503 });
    });
    await expect(investigate('Gene drives', deps(down.fetchFn))).rejects.toThrow('Abliteration 503');
    expect(failures).toBe(2);

    const cut = fetchWith(
      () => sse('half a rep', 'length'),
    );
    await expect(investigate('Gene drives', deps(cut.fetchFn))).rejects.toThrow('cut off');
    expect(cut.calls.filter((entry) => entry.url === ABLITERATION_URL)).toHaveLength(1);
  });

  it('retries a stream that is dropped before it finishes', async () => {
    let attempts = 0;
    const dropped = fetchWith(() => {
      attempts += 1;
      return attempts === 1 ? sse('', null) : sse('report');
    });
    expect((await investigate('Gene drives', deps(dropped.fetchFn))).text).toContain('report');
    expect(attempts).toBe(2);
  });

  it('aborts a stalled stream and retries it', async () => {
    let attempts = 0;
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).startsWith('https://export.arxiv.org/')) return new Response(atom);
      attempts += 1;
      if (attempts > 1) return sse('report');
      return new Promise<Response>((_, reject) => {
        init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason));
      });
    }) as typeof fetch;
    const result = await investigate('Gene drives', { ...deps(fetchFn), idleTimeoutMs: 20 });
    expect(result.text).toContain('report');
    expect(attempts).toBe(2);
  });

  it('says so in the footer and the request when no papers are found', async () => {
    const calls: string[] = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).startsWith('https://export.arxiv.org/')) return new Response('<feed></feed>');
      calls.push(String(init?.body));
      return sse('report');
    }) as typeof fetch;
    const result = await investigate('Gene drives', deps(fetchFn));
    expect(result.text).toBe('report\n\n-# Academic-only: no papers found; claims are inferences.');
    expect(calls[0]).toContain('SOURCES:\\n(none found)');
  });

  it('names the report file and loads the key and model from the environment', () => {
    expect(investigateFileName('Gene drives & CRISPR!')).toBe('investigate-gene-drives-crispr.md');
    const rt = loadRuntime({ ABLITERATION_API_KEY: 'ak_x', ABLITERATION_MODEL: ' other ' });
    expect(rt.abliterationApiKey).toBe('ak_x');
    expect(rt.abliterationModel).toBe('other');
    expect(loadRuntime({}).abliterationApiKey).toBeUndefined();
  });
});
