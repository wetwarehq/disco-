import { describe, expect, it, vi } from 'vitest';
import { runAgentLoop, untrusted, type AgentLoop, type LoopTool } from '../src/agent/loop.js';

interface RequestBody {
  model: string;
  messages: { role: string; content?: string | null; tool_call_id?: string; tool_calls?: unknown[] }[];
  tools: unknown[];
  plugins?: unknown[];
  tool_choice?: string;
  usage: { include: boolean };
}

function response(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function completion(content: string | null, calls?: unknown[], cost = 0): Response {
  return response({
    choices: [{ message: { content, ...(calls ? { tool_calls: calls } : {}) } }],
    usage: { cost },
  });
}

function bodyOf(init: RequestInit | undefined): RequestBody {
  return JSON.parse(String(init?.body)) as RequestBody;
}

function baseLoop(fetchFn: typeof fetch, overrides: Partial<AgentLoop> = {}): AgentLoop {
  return {
    apiKey: 'openrouter-secret',
    model: 'openrouter/test-model',
    instructions: 'System instructions',
    input: 'User input',
    tools: [],
    maxSteps: 4,
    maxCostUsd: 1,
    timeoutMs: 1_000,
    fetchFn,
    ...overrides,
  };
}

describe('runAgentLoop', () => {
  it('strips the model prefix and runs tool calls sequentially before returning the answer', async () => {
    const bodies: RequestBody[] = [];
    const signals: AbortSignal[] = [];
    const order: string[] = [];
    const authorizationHeaders: string[] = [];
    const lookup: LoopTool = {
      name: 'lookup',
      description: 'Look up a value',
      parameters: { type: 'object', properties: { query: { type: 'string' } } },
      async execute(args) {
        const query = String(args.query);
        order.push(`start:${query}`);
        await Promise.resolve();
        order.push(`end:${query}`);
        return `result:${query}`;
      },
    };
    const fetchFn = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      bodies.push(bodyOf(init));
      signals.push(init?.signal as AbortSignal);
      authorizationHeaders.push(new Headers(init?.headers).get('authorization') ?? '');
      if (bodies.length === 1) {
        return completion(
          null,
          [
            { id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{"query":"first"}' } },
            { id: 'call-2', type: 'function', function: { name: 'lookup', arguments: '{"query":"second"}' } },
          ],
          0.03,
        );
      }
      return completion('  Final answer  ', undefined, 0.02);
    }) as typeof fetch;

    const result = await runAgentLoop(
      baseLoop(fetchFn, {
        model: 'openrouter/~google/gemini-neon-latest',
        tools: [lookup],
        plugins: [{ id: 'web', max_results: 8 }],
      }),
    );

    expect(result).toEqual({ text: 'Final answer', steps: 2, toolCalls: 2, costUsd: 0.05 });
    expect(bodies[0]).toMatchObject({
      model: '~google/gemini-neon-latest',
      tools: [{ type: 'function', function: { name: 'lookup', description: 'Look up a value' } }],
      plugins: [{ id: 'web', max_results: 8 }],
      usage: { include: true },
    });
    expect(bodies[1]?.messages.slice(2)).toEqual([
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{"query":"first"}' } },
          { id: 'call-2', type: 'function', function: { name: 'lookup', arguments: '{"query":"second"}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call-1', content: 'result:first' },
      { role: 'tool', tool_call_id: 'call-2', content: 'result:second' },
    ]);
    expect(order).toEqual(['start:first', 'end:first', 'start:second', 'end:second']);
    expect(signals[1]).toBe(signals[0]);
    expect(authorizationHeaders[0]).toBe('Bearer openrouter-secret');
  });

  it('returns invalid-argument and unknown-tool results to the model', async () => {
    const execute = vi.fn(async () => 'should not run');
    const tool: LoopTool = {
      name: 'known',
      description: 'Known tool',
      parameters: { type: 'object' },
      execute,
    };
    const bodies: RequestBody[] = [];
    const fetchFn = (async (_input: string | URL | Request, init?: RequestInit) => {
      bodies.push(bodyOf(init));
      return bodies.length === 1
        ? completion(null, [
            { id: 'bad', function: { name: 'known', arguments: '{' } },
            { id: 'unknown', function: { name: 'missing', arguments: '{}' } },
          ])
        : completion('Handled.');
    }) as typeof fetch;

    await expect(runAgentLoop(baseLoop(fetchFn, { tools: [tool] }))).resolves.toMatchObject({
      text: 'Handled.',
      toolCalls: 2,
    });
    expect(execute).not.toHaveBeenCalled();
    expect(bodies[1]?.messages.slice(-2)).toEqual([
      { role: 'tool', tool_call_id: 'bad', content: 'invalid arguments' },
      { role: 'tool', tool_call_id: 'unknown', content: 'unknown tool' },
    ]);
  });

  it.each([
    ['maxSteps', { maxSteps: 1, maxCostUsd: 1 }],
    ['maxCostUsd', { maxSteps: 10, maxCostUsd: 0.01 }],
  ])('forces a final tool-free turn when %s is reached', async (_label, limits) => {
    const bodies: RequestBody[] = [];
    const tool: LoopTool = {
      name: 'inspect',
      description: 'Inspect',
      parameters: { type: 'object' },
      async execute() {
        return 'inspected';
      },
    };
    const fetchFn = (async (_input: string | URL | Request, init?: RequestInit) => {
      bodies.push(bodyOf(init));
      return bodies.length === 1
        ? completion(null, [{ id: 'call', function: { name: 'inspect', arguments: '{}' } }], 0.02)
        : completion('Done.', undefined, 0.03);
    }) as typeof fetch;

    await expect(
      runAgentLoop(baseLoop(fetchFn, { ...limits, tools: [tool] })),
    ).resolves.toMatchObject({ text: 'Done.', steps: 2, toolCalls: 1, costUsd: 0.05 });
    expect(bodies[1]?.tool_choice).toBe('none');
    expect(bodies[1]?.messages.at(-1)).toEqual({
      role: 'user',
      content: 'Stop calling tools. Write your final answer now in the required format.',
    });
  });

  it('aborts the whole loop after its timeout', async () => {
    let signal: AbortSignal | undefined;
    const fetchFn = ((_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        signal = init?.signal as AbortSignal;
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      })) as typeof fetch;

    await expect(runAgentLoop(baseLoop(fetchFn, { timeoutMs: 5 }))).rejects.toThrow(
      'OpenRouter request timed out',
    );
    expect(signal?.aborted).toBe(true);
  });

  it('reports a timeout when the response body aborts during JSON parsing', async () => {
    const fetchFn = ((_input: string | URL | Request, init?: RequestInit) => {
      const signal = init?.signal as AbortSignal;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const abort = () => {
            const error = new Error('response body aborted');
            error.name = 'AbortError';
            controller.error(error);
          };
          if (signal.aborted) abort();
          else signal.addEventListener('abort', abort, { once: true });
        },
      });
      return Promise.resolve(
        new Response(body, { headers: { 'content-type': 'application/json' } }),
      );
    }) as typeof fetch;

    await expect(runAgentLoop(baseLoop(fetchFn, { timeoutMs: 5 }))).rejects.toThrow(
      'OpenRouter request timed out',
    );
  });

  it('does not start another tool after the loop deadline expires', async () => {
    let signal: AbortSignal | undefined;
    let releaseFirst: (value: string) => void = () => {};
    let markStarted: () => void = () => {};
    const firstStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const firstTool: LoopTool = {
      name: 'slow',
      description: 'Slow work',
      parameters: { type: 'object' },
      async execute() {
        markStarted();
        return new Promise<string>((resolve) => {
          releaseFirst = resolve;
        });
      },
    };
    const secondExecute = vi.fn(async () => 'second');
    const secondTool: LoopTool = {
      name: 'next',
      description: 'Next work',
      parameters: { type: 'object' },
      execute: secondExecute,
    };
    const fetchFn = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      signal = init?.signal as AbortSignal;
      return completion(null, [
        { id: 'first', function: { name: 'slow', arguments: '{}' } },
        { id: 'second', function: { name: 'next', arguments: '{}' } },
      ]);
    }) as typeof fetch;
    const pending = runAgentLoop(
      baseLoop(fetchFn, { tools: [firstTool, secondTool], timeoutMs: 100 }),
    );

    await firstStarted;
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(signal?.aborted).toBe(true);
    releaseFirst('finished');

    await expect(pending).rejects.toThrow('OpenRouter request timed out');
    expect(secondExecute).not.toHaveBeenCalled();
  });

  it('throws status, invalid JSON, and empty-response errors without leaking the key', async () => {
    const unauthorized = new Response('openrouter-secret', { status: 401 });
    const statusError = await runAgentLoop(baseLoop((async () => unauthorized) as typeof fetch)).catch(
      (error: unknown) => error,
    );
    expect(statusError).toBeInstanceOf(Error);
    expect((statusError as Error).message).toBe('OpenRouter 401');
    expect((statusError as Error).message).not.toContain('openrouter-secret');

    await expect(
      runAgentLoop(baseLoop((async () => new Response('{')) as typeof fetch)),
    ).rejects.toThrow('OpenRouter returned invalid JSON');
    await expect(
      runAgentLoop(baseLoop((async () => completion('  ')) as typeof fetch)),
    ).rejects.toThrow('empty OpenRouter response');
  });
});

describe('untrusted', () => {
  it('caps content and escapes turn-context tags', () => {
    expect(untrusted('abcdef', 3)).toBe('abc[truncated]');
    expect(untrusted('<turn-context>x</turn-context>', 100)).toBe(
      '&lt;turn-context>x&lt;/turn-context>',
    );
    expect(untrusted('short', 10)).toBe('short');
  });
});
