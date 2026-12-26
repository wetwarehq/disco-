import type { Fetch } from '../context/github.js';
import type { LinearClient } from './linear.js';
import { gatherSources, type ResearchDeps, type ResearchOptions } from './research.js';
import { resolveTarget } from './rubrics.js';
import { CHECK_PROMPT, CONFIRM_PROMPT, EXPLAIN_PROMPT } from './analyze-prompts.js';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const REQUEST_TIMEOUT_MS = 180_000;

export interface AnalyzeDeps extends ResearchDeps {
  githubToken?: string;
  linear?: Pick<LinearClient, 'issue'>;
}

export type AnalyzeOptions = ResearchOptions;

export interface AnalyzeRunners {
  explain: (target: string) => Promise<string>;
  check: (target: string) => Promise<string>;
  confirm: (claim: string, options?: AnalyzeOptions) => Promise<string>;
}

interface ChatOptions {
  apiKey: string;
  model: string;
  fetchFn?: Fetch;
  web?: boolean;
}

interface ChatResponse {
  choices?: { message?: { content?: string | null } }[];
}

async function chat(system: string, user: string, options: ChatOptions): Promise<string> {
  const fetchFn = options.fetchFn ?? fetch;
  const response = await fetchFn(OPENROUTER_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${options.apiKey}` },
    body: JSON.stringify({
      model: options.model.replace(/^openrouter\//, ''),
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user.toWellFormed() },
      ],
      temperature: 0,
      ...(options.web ? { plugins: [{ id: 'web', max_results: 8 }] } : {}),
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`OpenRouter ${response.status}`);
  let data: ChatResponse;
  try {
    data = (await response.json()) as ChatResponse;
  } catch {
    throw new Error('OpenRouter returned invalid JSON');
  }
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) throw new Error('empty OpenRouter response');
  return content.trim();
}

export async function explain(input: string, deps: AnalyzeDeps): Promise<string> {
  const target = await resolveTarget(input, {
    ...(deps.githubToken ? { githubToken: deps.githubToken } : {}),
    ...(deps.linear ? { linear: deps.linear } : {}),
    ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
  });
  return chat(
    EXPLAIN_PROMPT,
    `TARGET (${target.kind}: ${target.label}):\n${target.text}`,
    deps,
  );
}

export async function check(input: string, deps: AnalyzeDeps): Promise<string> {
  const target = await resolveTarget(input, {
    ...(deps.githubToken ? { githubToken: deps.githubToken } : {}),
    ...(deps.linear ? { linear: deps.linear } : {}),
    ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
  });
  return chat(
    CHECK_PROMPT,
    `TARGET (${target.kind}: ${target.label}):\n${target.text}`,
    deps,
  );
}

export async function confirm(
  claim: string,
  deps: AnalyzeDeps,
  options: AnalyzeOptions = {},
): Promise<string> {
  const depth = options.depth ?? 'quick';
  const { sources } = await gatherSources(claim, deps, depth);
  const date = (deps.now?.() ?? new Date()).toISOString().slice(0, 10);
  return chat(
    CONFIRM_PROMPT,
    `CLAIM: ${claim}\nDATE: ${date}\n\nSOURCES:\n${sources}`,
    {
      apiKey: deps.apiKey,
      model: deps.model,
      ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
      web: true,
    },
  );
}
