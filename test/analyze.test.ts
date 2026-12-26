import { describe, expect, it } from 'vitest';
import { CHECK_PROMPT, CONFIRM_PROMPT, EXPLAIN_PROMPT } from '../src/tools/analyze-prompts.js';
import { check, confirm, explain } from '../src/tools/analyze.js';

function chatResponse(content: string): Response {
  return Response.json({ choices: [{ message: { content } }] });
}

function atomEntry(id: string, title: string, summary: string): string {
  return `<entry><id>https://arxiv.org/abs/${id}</id><title>${title}</title><published>2024-01-02T00:00:00Z</published><summary>${summary}</summary></entry>`;
}

describe('analyze tools', () => {
  it('resolves a pull request and explains it with the conversation model', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    let chatBody: Record<string, unknown> | undefined;
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url === 'https://api.github.com/repos/acme/project/pulls/12') {
        return new Headers(init?.headers).get('accept') === 'application/vnd.github.diff'
          ? new Response('diff content')
          : Response.json({ title: 'Improve routing', body: 'Explain the router change.' });
      }
      chatBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return chatResponse('A plain-language explanation.');
    }) as typeof fetch;

    await expect(
      explain('https://github.com/acme/project/pull/12', {
        apiKey: 'openrouter-key',
        model: 'openrouter/conversation-model',
        githubToken: 'github-token',
        fetchFn,
      }),
    ).resolves.toBe('A plain-language explanation.');

    const messages = chatBody?.messages as { role: string; content: string }[];
    expect(chatBody).toMatchObject({ model: 'conversation-model', temperature: 0 });
    expect(messages[0]).toEqual({ role: 'system', content: EXPLAIN_PROMPT });
    expect(messages[1]?.content).toContain('TARGET (pr: acme/project#12):');
    expect(messages[1]?.content).toContain('Improve routing');
    expect(messages[1]?.content).toContain('Explain the router change.');
    expect(messages[1]?.content).toContain('diff content');
    expect(chatBody).not.toHaveProperty('plugins');
    expect(calls.map((call) => call.url)).toEqual([
      'https://api.github.com/repos/acme/project/pulls/12',
      'https://api.github.com/repos/acme/project/pulls/12',
      'https://openrouter.ai/api/v1/chat/completions',
    ]);
    expect(new Headers(calls[0]?.init?.headers).get('authorization')).toBe('Bearer github-token');
  });

  it('checks Linear issues with the engineering model and CHECK_PROMPT', async () => {
    let chatBody: Record<string, unknown> | undefined;
    const linear = {
      issue: async () => ({
        identifier: 'WET-189',
        title: 'Core work',
        description: 'The issue design.',
      }),
    };
    const fetchFn = (async (_input: string | URL | Request, init?: RequestInit) => {
      chatBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return chatResponse('### check: no issues found');
    }) as typeof fetch;

    await expect(
      check('WET-189', {
        apiKey: 'openrouter-key',
        model: 'openrouter/engineering-model',
        linear,
        fetchFn,
      }),
    ).resolves.toBe('### check: no issues found');

    const messages = chatBody?.messages as { role: string; content: string }[];
    expect(chatBody).toMatchObject({ model: 'engineering-model', temperature: 0 });
    expect(messages[0]).toEqual({ role: 'system', content: CHECK_PROMPT });
    expect(messages[1]?.content).toContain('TARGET (issue: WET-189: Core work):');
    expect(messages[1]?.content).toContain('The issue design.');
    expect(chatBody).not.toHaveProperty('plugins');
  });

  it('confirms a claim with gathered sources, the planning model and web search', async () => {
    let chatBody: Record<string, unknown> | undefined;
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://export.arxiv.org/')) {
        return new Response(`<feed>${atomEntry('2401.12345', 'A relevant paper', 'Evidence from arXiv.')}</feed>`);
      }
      chatBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return chatResponse('### confirm: Confirmed');
    }) as typeof fetch;

    await expect(
      confirm(
        'Neural systems improve planning',
        {
          apiKey: 'openrouter-key',
          model: 'openrouter/planning-model',
          fetchFn,
          now: () => new Date('2025-10-02T12:00:00.000Z'),
        },
      ),
    ).resolves.toBe('### confirm: Confirmed');

    const messages = chatBody?.messages as { role: string; content: string }[];
    expect(chatBody).toMatchObject({
      model: 'planning-model',
      temperature: 0,
      plugins: [{ id: 'web', max_results: 8 }],
    });
    expect(messages[0]).toEqual({ role: 'system', content: CONFIRM_PROMPT });
    expect(messages[1]?.content).toContain('CLAIM: Neural systems improve planning\nDATE: 2025-10-02\n\nSOURCES:');
    expect(messages[1]?.content).toContain('[arXiv 2401.12345] A relevant paper');
  });

  it.each([
    ['HTTP error', new Response('', { status: 503 }), 'OpenRouter 503'],
    ['invalid JSON', new Response('not JSON'), 'OpenRouter returned invalid JSON'],
    ['empty content', Response.json({ choices: [{ message: { content: '  ' } }] }), 'empty OpenRouter response'],
  ])('propagates %s errors', async (_label, response, message) => {
    const fetchFn = (async () => response) as typeof fetch;
    await expect(
      check('plain text', { apiKey: 'openrouter-key', model: 'engineering-model', fetchFn }),
    ).rejects.toThrow(message);
  });
});
