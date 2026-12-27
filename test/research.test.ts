import { describe, expect, it, vi } from 'vitest';
import { loadRuntime } from '../src/fleet/config.js';
import { RESEARCH_PROMPT } from '../src/tools/research-prompt.js';
import { RESEARCH_TOOLS_NOTE } from '../src/tools/research-agent.js';
import { discoverAlphaxiv, gatherSources, parseAtom, research, researchTerms } from '../src/tools/research.js';
import type { ParseResult } from '../src/tools/parse.js';

const ALPHAXIV_URL = 'https://api.alphaxiv.org/mcp/v1';

function entry(id: string, date: string, title: string, summary: string): string {
  return `<entry><id>https://arxiv.org/abs/${id}</id><title>${title}</title><published>${date}T00:00:00Z</published><summary>${summary}</summary></entry>`;
}

function atom(...entries: string[]): string {
  return `<feed>${entries.join('')}</feed>`;
}

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
}

async function runResearchWithAlphaFailure(alphaFetch: () => Promise<Response>): Promise<{
  report: string;
  userMessage: string;
}> {
  let userMessage = '';
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === ALPHAXIV_URL) return alphaFetch();
    if (url.startsWith('https://export.arxiv.org/')) {
      return new Response(atom(entry('2401.12345', '2024-01-02', 'A paper', 'An abstract.')));
    }
    const request = JSON.parse(String(init?.body)) as {
      messages: { role: string; content: string }[];
    };
    userMessage = request.messages.find((message) => message.role === 'user')!.content;
    return jsonResponse({ choices: [{ message: { content: 'Research report' } }] });
  }) as typeof fetch;
  const report = await research('Neural systems', {
    apiKey: 'openrouter-key',
    model: 'planning-model',
    alphaxivApiKey: 'alphaxiv-key',
    fetchFn,
    now: () => new Date('2026-12-26T12:00:00.000Z'),
  });
  return { report: report.text, userMessage };
}

const fallbackUserMessage =
  'SUBJECT: Neural systems\nDATE: 2026-12-26\n\nSOURCES:\n[arXiv 2401.12345] A paper (2024-01-02)\nAn abstract.';

describe('researchTerms', () => {
  it('deduplicates subject words of at least three letters and caps the result at six', () => {
    expect(researchTerms('AI graph neural GRAPH, network-based frontier frontier analysis models')).toEqual([
      'graph',
      'neural',
      'network',
      'based',
      'frontier',
      'analysis',
    ]);
    expect(researchTerms('AI ML')).toEqual([]);
  });
});

describe('parseAtom', () => {
  it('decodes Atom fields, strips arXiv versions, caps summaries, and keeps the 12 newest papers', () => {
    const entries = Array.from({ length: 13 }, (_, index) => {
      const day = String(index + 1).padStart(2, '0');
      const id = `2401.${String(index + 1).padStart(5, '0')}v2`;
      const summary = index === 12 ? 'Recent &amp; important.' : 'x'.repeat(1300);
      return entry(id, `2024-01-${day}`, `Paper ${index + 1}`, summary);
    });

    const papers = parseAtom(atom(...entries));

    expect(papers).toHaveLength(12);
    expect(papers[0]).toMatchObject({
      id: '2401.00013',
      title: 'Paper 13',
      published: '2024-01-13',
      summary: 'Recent & important.',
    });
    expect(papers.some((paper) => paper.id === '2401.00001')).toBe(false);
    expect(papers[1]!.summary).toHaveLength(1200);
  });

  it('preserves legacy category paths and strips only trailing versions', () => {
    const papers = parseAtom(
      atom(
        entry('hep-th/9901001v2', '2026-12-26', 'Legacy paper', 'Summary.'),
        entry('2612.40933v1', '2026-12-26', 'Recent paper', 'Summary.'),
      ),
    );

    expect(papers.map((paper) => paper.id)).toEqual(['hep-th/9901001', '2612.40933']);
  });
});

describe('discoverAlphaxiv', () => {
  it('sends a discover_papers tools/call request with the user phrase and required headers', async () => {
    let call: { url: string; init?: RequestInit } | undefined;
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      call = { url: String(input), init };
      return jsonResponse({
        jsonrpc: '2.0',
        id: 1,
        result: { content: [{ type: 'text', text: 'Paper results.' }] },
      });
    }) as typeof fetch;

    const result = await discoverAlphaxiv(fetchFn, 'alphaxiv-secret', '  quantum error correction  ');

    expect(result).toBe('Paper results.');
    expect(call?.url).toBe(ALPHAXIV_URL);
    expect(call?.init?.method).toBe('POST');
    const headers = new Headers(call?.init?.headers);
    expect(headers.get('authorization')).toBe('Bearer alphaxiv-secret');
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('accept')).toBe('application/json, text/event-stream');
    expect(call?.init?.signal).toBeDefined();
    expect(JSON.parse(String(call?.init?.body))).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'discover_papers',
        arguments: {
          keywords: ['quantum error correction'],
          question: 'quantum error correction',
          difficulty: 5,
          prioritize: 'recency',
        },
      },
    });
  });

  it('parses a plain JSON response and joins text content blocks', async () => {
    const fetchFn = (async () =>
      jsonResponse({
        jsonrpc: '2.0',
        id: 1,
        result: {
          content: [
            { type: 'image', text: 'ignored' },
            { type: 'text', text: 'First result.' },
            { type: 'text', text: 'Second result.' },
          ],
        },
      })) as typeof fetch;

    await expect(discoverAlphaxiv(fetchFn, 'alphaxiv-secret', 'subject')).resolves.toBe(
      'First result.\nSecond result.',
    );
  });

  it('caps cleaned text at 12,000 characters', async () => {
    const fetchFn = (async () =>
      jsonResponse({
        jsonrpc: '2.0',
        id: 1,
        result: { content: [{ type: 'text', text: 'x'.repeat(12_500) }] },
      })) as typeof fetch;

    const result = await discoverAlphaxiv(fetchFn, 'alphaxiv-secret', 'subject');

    expect(result).toHaveLength(12_000);
  });

  it('returns null for JSON-RPC errors, tool errors, non-OK responses, empty text, thrown fetches, and invalid JSON', async () => {
    const failures: { name: string; fetch: () => Promise<Response> }[] = [
      {
        name: 'JSON-RPC error',
        fetch: async () => jsonResponse({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'invalid input' } }),
      },
      {
        name: 'tool error',
        fetch: async () =>
          jsonResponse({ jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text: 'bad' }] } }),
      },
      { name: 'HTTP 500', fetch: async () => new Response('failed', { status: 500 }) },
      {
        name: 'empty text',
        fetch: async () => jsonResponse({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: '  ' }] } }),
      },
      { name: 'thrown fetch', fetch: async () => Promise.reject(new Error('network error')) },
      {
        name: 'invalid JSON',
        fetch: async () => new Response('not JSON', { headers: { 'content-type': 'application/json' } }),
      },
    ];

    for (const failure of failures) {
      await expect(
        discoverAlphaxiv(failure.fetch as typeof fetch, 'alphaxiv-secret', 'subject'),
        failure.name,
      ).resolves.toBeNull();
    }
  });
});

describe('research', () => {
  it('adds a parsed page to report sources and returns its context', async () => {
    let userMessage = '';
    const parsed: ParseResult = {
      url: 'https://example.com/page',
      title: 'Page title',
      pages: [{ url: 'https://example.com/page', title: 'Page title', markdown: 'Page body' }],
      markdown: '# Page title\n\nPage body',
      truncated: false,
    };
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://export.arxiv.org/')) return new Response('<feed></feed>');
      const request = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] };
      userMessage = request.messages.find((message) => message.role === 'user')!.content;
      return jsonResponse({ choices: [{ message: { content: 'Research report' } }] });
    }) as typeof fetch;
    const result = await research('Research https://example.com/page', {
      apiKey: 'openrouter-key',
      model: 'planning-model',
      fetchFn,
      parse: async () => parsed,
    });

    expect(result).toEqual({
      text: 'Research report',
      context: {
        url: parsed.url,
        title: parsed.title,
        pages: 1,
        markdown: parsed.markdown,
        fileName: 'context-example.com-page-title.md',
      },
    });
    expect(userMessage).toContain(`CITED PAGE (${parsed.title}, ${parsed.url}):\n${parsed.markdown}`);
  });

  it('gathers the arXiv fallback sources without code text', async () => {
    const fetchFn = (async () =>
      new Response(atom(entry('2401.12345', '2024-01-02', 'A paper', 'An abstract.')))) as typeof fetch;

    await expect(
      gatherSources('Neural systems', { apiKey: 'openrouter-key', model: 'planning-model', fetchFn }, 'quick'),
    ).resolves.toEqual({
      sources: '[arXiv 2401.12345] A paper (2024-01-02)\nAn abstract.',
      hasCodeText: false,
    });
  });

  it('strips the default planning model prefix and retries arXiv with OR', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    let arxivCalls = 0;
    let chatBody: Record<string, unknown> | undefined;
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.startsWith('https://export.arxiv.org/')) {
        arxivCalls++;
        return new Response(arxivCalls === 1 ? atom() : atom(entry('2401.12345v3', '2024-01-02', 'A finding', 'An abstract.')));
      }
      chatBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse({ choices: [{ message: { content: '### research::quantum-error-correction (2026-12-26)' } }] });
    }) as typeof fetch;

    const result = await research('Quantum error correction', {
      apiKey: 'openrouter-secret',
      model: 'openrouter/~google/gemini-neon-latest',
      fetchFn,
      now: () => new Date('2026-12-26T12:00:00.000Z'),
    });

    const searches = calls.filter((call) => call.url.startsWith('https://export.arxiv.org/'));
    expect(searches).toHaveLength(2);
    expect(searches.map((call) => new URL(call.url).searchParams.get('search_query'))).toEqual([
      'all:Quantum+AND+error+AND+correction',
      'all:Quantum+OR+error+OR+correction',
    ]);
    expect(searches.every((call) => call.init?.method === 'GET' && call.init.redirect === 'follow')).toBe(true);
    expect(new URL(searches[0]!.url).searchParams.get('sortBy')).toBe('relevance');
    expect(new URL(searches[0]!.url).searchParams.get('max_results')).toBe('25');
    expect(chatBody).toMatchObject({
      model: '~google/gemini-neon-latest',
      messages: [
        { role: 'system', content: `${RESEARCH_PROMPT}\n\n${RESEARCH_TOOLS_NOTE}` },
        {
          role: 'user',
          content:
            'SUBJECT: Quantum error correction\nDATE: 2026-12-26\n\nSOURCES:\n[arXiv 2401.12345] A finding (2024-01-02)\nAn abstract.',
        },
      ],
      usage: { include: true },
      plugins: [{ id: 'web', max_results: 8 }],
    });
    expect(chatBody).toMatchObject({
      tools: [
        { type: 'function', function: { name: 'search_papers' } },
        { type: 'function', function: { name: 'read_paper' } },
        { type: 'function', function: { name: 'read_url' } },
      ],
    });
    expect(Buffer.byteLength(RESEARCH_PROMPT)).toBe(1363);
    expect(calls.filter((call) => call.url.includes('openrouter.ai'))).toHaveLength(1);
    expect(calls.filter((call) => call.url === ALPHAXIV_URL)).toHaveLength(0);
    expect(result.text).toBe('### research::quantum-error-correction (2026-12-26)');
  });

  it('falls back to the unchanged direct research request when the agent fails', async () => {
    const openrouterBodies: Record<string, unknown>[] = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://export.arxiv.org/')) {
        return new Response(atom(entry('2401.12345', '2024-01-02', 'A paper', 'An abstract.')));
      }
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      openrouterBodies.push(body);
      if (openrouterBodies.length === 1) return new Response('', { status: 503 });
      return jsonResponse({ choices: [{ message: { content: 'Fallback report' } }] });
    }) as typeof fetch;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await expect(
        research('Neural systems', { apiKey: 'openrouter-key', model: 'planning', fetchFn }),
      ).resolves.toMatchObject({ text: 'Fallback report' });
      expect(errorSpy).toHaveBeenCalledWith('research agent failed, falling back', {
        error: 'OpenRouter 503',
      });
    } finally {
      errorSpy.mockRestore();
    }

    expect(openrouterBodies).toHaveLength(2);
    expect(openrouterBodies[0]).toHaveProperty('tools');
    expect(openrouterBodies[1]).not.toHaveProperty('tools');
    const messages = openrouterBodies[1]?.messages as { role: string; content: string }[];
    expect(messages[0]).toEqual({ role: 'system', content: RESEARCH_PROMPT });
    expect(openrouterBodies[1]).toMatchObject({ plugins: [{ id: 'web', max_results: 8 }] });
  });

  it('loads alphaXiv results concurrently and includes cleaned SSE text ahead of arXiv sources', async () => {
    const alphaText =
      '1. [ID=2610.27822] **Title** (https://www.alphaxiv.org/abs/2610.27822?utm_source=alphaxiv-mcp&utm_medium=mcp&utm_campaign=test&version=2). https://example.org/?utm_source=keep';
    const alphaPayload = {
      jsonrpc: '2.0',
      id: 1,
      result: { content: [{ type: 'text', text: alphaText }] },
    };
    const sse = [
      'event: message',
      `data: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'stale' }] } })}`,
      '',
      'event: message',
      `data: ${JSON.stringify(alphaPayload)}`,
      '',
    ].join('\n');
    let arxivStarted = false;
    let alphaxivStarted = false;
    let overlapped = false;
    let releaseRequests!: () => void;
    const requestsMayFinish = new Promise<void>((resolve) => {
      releaseRequests = resolve;
    });
    let chatBody: { messages: { role: string; content: string }[] } | undefined;
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://export.arxiv.org/')) {
        arxivStarted = true;
        if (alphaxivStarted) {
          overlapped = true;
          releaseRequests();
        }
        await requestsMayFinish;
        return new Response(atom(entry('2401.12345', '2024-01-02', 'A paper', 'An abstract.')));
      }
      if (url === ALPHAXIV_URL) {
        alphaxivStarted = true;
        if (arxivStarted) {
          overlapped = true;
          releaseRequests();
        }
        return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
      }
      chatBody = JSON.parse(String(init?.body)) as typeof chatBody;
      return jsonResponse({ choices: [{ message: { content: 'Research report' } }] });
    }) as typeof fetch;

    const report = await research('Neural systems', {
      apiKey: 'openrouter-key',
      model: 'planning-model',
      alphaxivApiKey: 'alphaxiv-key',
      fetchFn,
      now: () => new Date('2026-12-26T12:00:00.000Z'),
    }, { depth: 'quick' });

    expect(report.text).toBe('Research report');
    expect(overlapped).toBe(true);
    expect(chatBody?.messages[1]?.content).toBe(
      'SUBJECT: Neural systems\nDATE: 2026-12-26\n\nSOURCES:\n' +
        '## alphaXiv discover_papers\n' +
        '1. [ID=2610.27822] **Title** (https://www.alphaxiv.org/abs/2610.27822?version=2). https://example.org/?utm_source=keep\n\n' +
        '## arXiv\n' +
        '[arXiv 2401.12345] A paper (2024-01-02)\nAn abstract.',
    );
  });

  it('uses quick discovery only with difficulty 3', async () => {
    const tools: { name: string; args: Record<string, unknown> }[] = [];
    let userMessage = '';
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://export.arxiv.org/')) {
        return new Response(atom(entry('2401.12345', '2024-01-02', 'A paper', 'An abstract.')));
      }
      if (url === ALPHAXIV_URL) {
        const request = JSON.parse(String(init?.body)) as {
          params: { name: string; arguments: Record<string, unknown> };
        };
        tools.push({ name: request.params.name, args: request.params.arguments });
        return jsonResponse({
          jsonrpc: '2.0',
          id: 1,
          result: { content: [{ type: 'text', text: 'Quick paper discovery.' }] },
        });
      }
      const request = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] };
      userMessage = request.messages.find((message) => message.role === 'user')!.content;
      return jsonResponse({ choices: [{ message: { content: 'Research report' } }] });
    }) as typeof fetch;

    await research(
      'Neural systems',
      { apiKey: 'openrouter-key', model: 'planning-model', alphaxivApiKey: 'alphaxiv-key', fetchFn },
      { depth: 'quick' },
    );

    expect(tools.map((tool) => tool.name)).toEqual(['discover_papers']);
    expect(tools[0]?.args).toMatchObject({ keywords: ['Neural systems'], difficulty: 3, prioritize: 'recency' });
    expect(userMessage).toContain('## alphaXiv discover_papers\nQuick paper discovery.');
    expect(userMessage).not.toContain('## alphaXiv paper reports');
    expect(userMessage).not.toContain("When a paper's source lists an implementation");
  });

  it('uses deep discovery, fetches at most four paper reports and code, and caps each result', async () => {
    const ids = ['2601.00001', '2601.00002', '2601.00003', '2601.00004', '2601.00005'];
    const toolCalls: { name: string; url?: string; difficulty?: number }[] = [];
    let userMessage = '';
    const discovery = ids.map((id, index) => `${index + 1}. [ID=${id}] Paper ${index + 1}`).join('\n');
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://export.arxiv.org/')) {
        return new Response(atom(entry('2401.12345', '2024-01-02', 'A paper', 'An abstract.')));
      }
      if (url === ALPHAXIV_URL) {
        const request = JSON.parse(String(init?.body)) as {
          params: { name: string; arguments: { url?: string; difficulty?: number } };
        };
        toolCalls.push({
          name: request.params.name,
          ...(request.params.arguments.url ? { url: request.params.arguments.url } : {}),
          ...(request.params.arguments.difficulty ? { difficulty: request.params.arguments.difficulty } : {}),
        });
        const text =
          request.params.name === 'discover_papers'
            ? discovery
            : request.params.name === 'get_paper_content'
              ? 'R'.repeat(7000)
              : `github_url: https://github.com/org/repo\nopenresearch_replications: ${'C'.repeat(900)}`;
        return jsonResponse({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }] } });
      }
      const request = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] };
      userMessage = request.messages.find((message) => message.role === 'user')!.content;
      return jsonResponse({ choices: [{ message: { content: 'Research report' } }] });
    }) as typeof fetch;

    await research('Neural systems', {
      apiKey: 'openrouter-key',
      model: 'planning-model',
      alphaxivApiKey: 'alphaxiv-key',
      fetchFn,
    });

    expect(toolCalls.find((call) => call.name === 'discover_papers')?.difficulty).toBe(7);
    const paperCalls = toolCalls.filter((call) => call.name !== 'discover_papers');
    expect(paperCalls).toHaveLength(8);
    expect(new Set(paperCalls.map((call) => call.url))).toEqual(
      new Set(ids.slice(0, 4).map((id) => `https://www.alphaxiv.org/abs/${id}`)),
    );
    expect(paperCalls.map((call) => call.name).sort()).toEqual([
      'get_paper_code',
      'get_paper_code',
      'get_paper_code',
      'get_paper_code',
      'get_paper_content',
      'get_paper_content',
      'get_paper_content',
      'get_paper_content',
    ]);
    const reports = userMessage.split('## alphaXiv paper reports\n')[1]!.split('\n\n## arXiv')[0]!;
    expect((reports.match(/R/g) ?? [])).toHaveLength(24_000);
    const codeBlocks = reports
      .split('#### code\n')
      .slice(1)
      .map((block) => block.split('\n### ')[0]!.trim());
    expect(codeBlocks).toHaveLength(4);
    expect(codeBlocks.every((block) => block.length === 600)).toBe(true);
    expect(codeBlocks.every((block) => block.includes('https://github.com/org/repo'))).toBe(true);
    expect(userMessage).toContain("When a paper's source lists an implementation, add its GitHub link after that paper in Frontier papers.");
    expect(userMessage.indexOf('## alphaXiv discover_papers')).toBeLessThan(userMessage.indexOf('## alphaXiv paper reports'));
    expect(userMessage.indexOf('## alphaXiv paper reports')).toBeLessThan(userMessage.indexOf('## arXiv'));
  });

  it('keeps other reports when an individual paper call fails and omits the instruction without code text', async () => {
    let userMessage = '';
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://export.arxiv.org/')) {
        return new Response(atom(entry('2401.12345', '2024-01-02', 'A paper', 'An abstract.')));
      }
      if (url === ALPHAXIV_URL) {
        const request = JSON.parse(String(init?.body)) as {
          params: { name: string; arguments: { url?: string } };
        };
        if (request.params.name === 'discover_papers') {
          return jsonResponse({
            jsonrpc: '2.0',
            id: 1,
            result: { content: [{ type: 'text', text: '[ID=2601.00001] [ID=2601.00002]' }] },
          });
        }
        if (request.params.name === 'get_paper_content' && request.params.arguments.url?.endsWith('2601.00001')) {
          throw new Error('paper report unavailable');
        }
        if (request.params.name === 'get_paper_content') {
          return jsonResponse({
            jsonrpc: '2.0',
            id: 1,
            result: { content: [{ type: 'text', text: 'The surviving paper report.' }] },
          });
        }
        return jsonResponse({
          jsonrpc: '2.0',
          id: 1,
          result: { isError: true, content: [{ type: 'text', text: 'unavailable' }] },
        });
      }
      const request = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] };
      userMessage = request.messages.find((message) => message.role === 'user')!.content;
      return jsonResponse({ choices: [{ message: { content: 'Research report' } }] });
    }) as typeof fetch;

    await research('Neural systems', {
      apiKey: 'openrouter-key',
      model: 'planning-model',
      alphaxivApiKey: 'alphaxiv-key',
      fetchFn,
    });

    expect(userMessage).toContain('### 2601.00002\n');
    expect(userMessage).not.toContain('### 2601.00001\n');
    expect(userMessage).not.toContain("When a paper's source lists an implementation");
  });

  it('omits code blocks and the instruction when code has no GitHub URL', async () => {
    let userMessage = '';
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://export.arxiv.org/')) {
        return new Response(atom(entry('2401.12345', '2024-01-02', 'A paper', 'An abstract.')));
      }
      if (url === ALPHAXIV_URL) {
        const request = JSON.parse(String(init?.body)) as { params: { name: string } };
        const text =
          request.params.name === 'discover_papers'
            ? '[ID=2601.00001]'
            : request.params.name === 'get_paper_content'
              ? 'The paper report.'
              : 'github_url: none available\nopenresearch_replications: none available';
        return jsonResponse({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }] } });
      }
      const request = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] };
      userMessage = request.messages.find((message) => message.role === 'user')!.content;
      return jsonResponse({ choices: [{ message: { content: 'Research report' } }] });
    }) as typeof fetch;

    await research('Neural systems', {
      apiKey: 'openrouter-key',
      model: 'planning-model',
      alphaxivApiKey: 'alphaxiv-key',
      fetchFn,
    });

    expect(userMessage).toContain('### 2601.00001\nThe paper report.');
    expect(userMessage).not.toContain('#### code');
    expect(userMessage).not.toContain("When a paper's source lists an implementation");
  });

  it('omits the paper-reports header when every deep paper call fails', async () => {
    let userMessage = '';
    const failedCalls: string[] = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://export.arxiv.org/')) {
        return new Response(atom(entry('2401.12345', '2024-01-02', 'A paper', 'An abstract.')));
      }
      if (url === ALPHAXIV_URL) {
        const request = JSON.parse(String(init?.body)) as { params: { name: string } };
        if (request.params.name === 'discover_papers') {
          return jsonResponse({
            jsonrpc: '2.0',
            id: 1,
            result: { content: [{ type: 'text', text: '[ID=2601.00001] [ID=2601.00002]' }] },
          });
        }
        failedCalls.push(request.params.name);
        return new Response('unavailable', { status: 500 });
      }
      const request = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] };
      userMessage = request.messages.find((message) => message.role === 'user')!.content;
      return jsonResponse({ choices: [{ message: { content: 'Research report' } }] });
    }) as typeof fetch;

    await research('Neural systems', {
      apiKey: 'openrouter-key',
      model: 'planning-model',
      alphaxivApiKey: 'alphaxiv-key',
      fetchFn,
    });

    expect(failedCalls.sort()).toEqual([
      'get_paper_code',
      'get_paper_code',
      'get_paper_content',
      'get_paper_content',
    ]);
    expect(userMessage).toContain(
      '## alphaXiv discover_papers\n[ID=2601.00001] [ID=2601.00002]\n\n## arXiv\n',
    );
    expect(userMessage).not.toContain('## alphaXiv paper reports');
  });

  it('sends well-formed text when the alphaXiv discovery cap splits a surrogate pair', async () => {
    let openRouterBody = '';
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://export.arxiv.org/')) {
        return new Response(atom(entry('2401.12345', '2024-01-02', 'A paper', 'An abstract.')));
      }
      if (url === ALPHAXIV_URL) {
        return jsonResponse({
          jsonrpc: '2.0',
          id: 1,
          result: { content: [{ type: 'text', text: `${'x'.repeat(11_999)}𝑞` }] },
        });
      }
      openRouterBody = String(init?.body);
      return jsonResponse({ choices: [{ message: { content: 'Research report' } }] });
    }) as typeof fetch;

    await research('Neural systems', {
      apiKey: 'openrouter-key',
      model: 'planning-model',
      alphaxivApiKey: 'alphaxiv-key',
      fetchFn,
    });

    expect(/\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f])/i.test(openRouterBody)).toBe(false);
    expect(JSON.parse(openRouterBody).messages[1].content).toContain('\uFFFD');
  });

  it('falls back to the byte-identical arXiv-only sources and returns the report when alphaXiv fails', async () => {
    const failures: { name: string; fetch: () => Promise<Response> }[] = [
      {
        name: 'JSON-RPC error',
        fetch: async () => jsonResponse({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'invalid input' } }),
      },
      {
        name: 'tool error',
        fetch: async () =>
          jsonResponse({ jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text: 'bad' }] } }),
      },
      { name: 'HTTP 500', fetch: async () => new Response('failed', { status: 500 }) },
      { name: 'thrown fetch', fetch: async () => Promise.reject(new Error('network error')) },
      {
        name: 'invalid JSON',
        fetch: async () => new Response('not JSON', { headers: { 'content-type': 'application/json' } }),
      },
    ];

    for (const failure of failures) {
      const result = await runResearchWithAlphaFailure(failure.fetch);
      expect(result, failure.name).toEqual({ report: 'Research report', userMessage: fallbackUserMessage });
    }
  });

  it('does not call alphaXiv when no key is configured', async () => {
    const calls: string[] = [];
    let userMessage = '';
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push(url);
      if (url.startsWith('https://export.arxiv.org/')) {
        return new Response(atom(entry('2401.12345', '2024-01-02', 'A paper', 'An abstract.')));
      }
      const request = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] };
      userMessage = request.messages.find((message) => message.role === 'user')!.content;
      return jsonResponse({ choices: [{ message: { content: 'Research report' } }] });
    }) as typeof fetch;

    await research('Neural systems', {
      apiKey: 'openrouter-key',
      model: 'planning-model',
      fetchFn,
      now: () => new Date('2026-12-26T12:00:00.000Z'),
    });

    expect(calls).not.toContain(ALPHAXIV_URL);
    expect(userMessage).toBe(fallbackUserMessage);
  });

  it('loads ALPHAXIV_API_KEY from runtime configuration', () => {
    expect(loadRuntime({ ALPHAXIV_API_KEY: 'alphaxiv-key' }).alphaxivApiKey).toBe('alphaxiv-key');
  });

  it('loads X_BEARER_TOKEN from runtime configuration', () => {
    expect(loadRuntime({ X_BEARER_TOKEN: 'x-bearer-token' }).xBearerToken).toBe('x-bearer-token');
  });
});
