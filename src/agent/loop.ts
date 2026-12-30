import type { Pin } from '../lattice/core.js';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const FINAL_INSTRUCTION = 'Stop calling tools. Write your final answer now in the required format.';

export interface LoopTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute(args: Record<string, unknown>): Promise<string>;
}

export interface AgentLoop {
  apiKey: string;
  model: string;
  instructions: string;
  input: string;
  tools: LoopTool[];
  maxSteps: number;
  maxCostUsd: number;
  timeoutMs: number;
  plugins?: unknown[];
  enableCompaction?: boolean;
  /** Human/system pins checked before executing any tool call. */
  pins?: Pin<{ tool: string; args: Record<string, unknown> }>[];
  fetchFn?: typeof fetch;
}

export interface AgentLoopResult {
  text: string;
  steps: number;
  toolCalls: number;
  costUsd: number;
}

interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function toolCalls(value: unknown): ToolCall[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord).map((call) => {
    const fn = isRecord(call.function) ? call.function : {};
    return {
      id: typeof call.id === 'string' ? call.id : '',
      name: typeof fn.name === 'string' ? fn.name : '',
      arguments: typeof fn.arguments === 'string' ? fn.arguments : '',
    };
  });
}

function costFrom(value: unknown): number {
  if (!isRecord(value) || !isRecord(value.usage)) return 0;
  const cost = value.usage.cost;
  return typeof cost === 'number' && Number.isFinite(cost) ? cost : 0;
}

export function untrusted(text: string, cap: number): string {
  const limit = Math.max(0, Math.floor(cap));
  const truncated = text.length > limit;
  const value = `${text.slice(0, limit).toWellFormed()}${truncated ? '[truncated]' : ''}`;
  return value.replace(/<(\/?)turn-context/gi, '&lt;$1turn-context');
}

const COMPACT_KEEP_RECENT_GROUPS = 2;
const COMPACT_SUMMARY_CHARS = 240;

function compactTurnMessages(messages: Record<string, unknown>[]): void {
  // Layout: [system, initial user, ...turn groups]. Each turn group starts at an assistant message.
  // Compact older tool results in-place so untrusted output stays in role='tool' and assistant
  // tool_calls keep their file paths / URLs paired by tool_call_id.
  const groupStarts: number[] = [];
  for (let i = 2; i < messages.length; i += 1) {
    if (messages[i]?.role === 'assistant') groupStarts.push(i);
  }
  if (groupStarts.length <= COMPACT_KEEP_RECENT_GROUPS) return;
  const cutIndex = groupStarts[groupStarts.length - COMPACT_KEEP_RECENT_GROUPS]!;
  for (let i = 2; i < cutIndex; i += 1) {
    const msg = messages[i];
    if (msg?.role === 'tool' && typeof msg.content === 'string' && msg.content.length > COMPACT_SUMMARY_CHARS) {
      const snippet = msg.content.replace(/\s+/g, ' ').trim().slice(0, COMPACT_SUMMARY_CHARS);
      msg.content = `[compacted] ${snippet}…`;
    }
  }
}

export async function runAgentLoop(loop: AgentLoop): Promise<AgentLoopResult> {
  const fetchFn = loop.fetchFn ?? fetch;
  const signal = AbortSignal.timeout(loop.timeoutMs);
  const tools = loop.tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
  const toolByName = new Map(loop.tools.map((tool) => [tool.name, tool]));
  const messages: Record<string, unknown>[] = [
    { role: 'system', content: loop.instructions.toWellFormed() },
    { role: 'user', content: loop.input.toWellFormed() },
  ];
  let steps = 0;
  let totalToolCalls = 0;
  let costUsd = 0;
  let finalOnly = loop.maxSteps <= 0 || loop.maxCostUsd <= 0;
  if (finalOnly) messages.push({ role: 'user', content: FINAL_INSTRUCTION });

  while (true) {
    const body = {
      model: loop.model.replace(/^openrouter\//, ''),
      messages,
      tools,
      ...(loop.plugins ? { plugins: loop.plugins } : {}),
      usage: { include: true },
      ...(finalOnly ? { tool_choice: 'none' } : {}),
    };
    let response: Response;
    try {
      response = await fetchFn(OPENROUTER_URL, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${loop.apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch {
      throw new Error(signal.aborted ? 'OpenRouter request timed out' : 'OpenRouter request failed');
    }
    if (!response.ok) throw new Error(`OpenRouter ${response.status}`);

    let data: unknown;
    try {
      data = await response.json();
    } catch {
      if (signal.aborted) throw new Error('OpenRouter request timed out');
      throw new Error('OpenRouter returned invalid JSON');
    }
    if (!isRecord(data)) throw new Error('OpenRouter returned invalid JSON');
    costUsd += costFrom(data);
    steps += 1;

    const firstChoice = Array.isArray(data.choices) ? data.choices[0] : undefined;
    const message =
      isRecord(firstChoice) && isRecord(firstChoice.message) ? firstChoice.message : {};
    const calls = toolCalls(message.tool_calls);
    const content = typeof message.content === 'string' ? message.content : '';

    if (finalOnly || calls.length === 0) {
      if (!content.trim()) throw new Error('empty OpenRouter response');
      return { text: content.trim(), steps, toolCalls: totalToolCalls, costUsd };
    }

    messages.push({
      role: 'assistant',
      content: typeof message.content === 'string' ? message.content : null,
      tool_calls: message.tool_calls,
    });
    for (const call of calls) {
      if (signal.aborted) throw new Error('OpenRouter request timed out');
      totalToolCalls += 1;
      let args: unknown;
      try {
        args = JSON.parse(call.arguments) as unknown;
      } catch {
        args = null;
      }

      let result: string;
      if (!isRecord(args)) {
        result = 'invalid arguments';
      } else {
        const tool = toolByName.get(call.name);
        if (!tool) {
          result = 'unknown tool';
        } else {
          let blockedPin: string | null = null;
          for (const pin of loop.pins ?? []) {
            try {
              if (!pin.check({ tool: call.name, args })) {
                blockedPin = pin.id;
                break;
              }
            } catch {
              blockedPin = pin.id;
              break;
            }
          }
          if (blockedPin) {
            result = `blocked by pin: ${blockedPin}`;
          } else {
            try {
              result = await tool.execute(args);
            } catch {
              result = 'tool execution failed';
            }
          }
        }
      }
      if (signal.aborted) throw new Error('OpenRouter request timed out');
      messages.push({ role: 'tool', tool_call_id: call.id, content: result });
    }
    if (loop.enableCompaction) compactTurnMessages(messages);

    if (steps >= loop.maxSteps || costUsd >= loop.maxCostUsd) {
      messages.push({ role: 'user', content: FINAL_INSTRUCTION });
      finalOnly = true;
    }
  }
}
