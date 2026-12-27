import type { Fetch } from '../context/github.js';
import type { LinearClient } from './linear.js';
import { ISSUE_ID } from './linear.js';
import { gatherSources, type ResearchDeps, type ResearchOptions } from './research.js';
import { cappedTarget, resolveTarget, type RubricTarget } from './rubrics.js';
import { fetchPublicText } from './fetch-url.js';
import { fetchXPost, parseXStatusUrl } from './x.js';
import { CHECK_PROMPT, CONFIRM_PROMPT, EXPLAIN_PROMPT } from './analyze-prompts.js';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const REQUEST_TIMEOUT_MS = 180_000;
const MAX_EXPLAIN_TARGET_TEXT = 24_000;
const EXPLAIN_FETCH_FALLBACK = 'The linked page could not be fetched directly; use web results for it.';

export interface AnalyzeDeps extends ResearchDeps {
  githubToken?: string;
  xBearerToken?: string;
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

interface ExplainTarget {
  target: RubricTarget;
  resolverCapped: boolean;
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

export function extractUrl(input: string): string | null {
  const match = /https?:\/\/\S+/i.exec(input);
  if (!match) return null;
  let url = match[0];
  let openingParentheses = 0;
  let closingParentheses = 0;
  for (const character of url) {
    if (character === '(') openingParentheses += 1;
    if (character === ')') closingParentheses += 1;
  }
  while (url) {
    const last = url[url.length - 1]!;
    if (/[.,;!?'">]/.test(last)) {
      url = url.slice(0, -1);
      continue;
    }
    if (last === ')' && closingParentheses > openingParentheses) {
      closingParentheses -= 1;
      url = url.slice(0, -1);
      continue;
    }
    break;
  }
  return url || null;
}

function isGitHubTargetUrl(url: URL): boolean {
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com') return false;
  const path = url.pathname;
  return (
    /^\/[^/]+\/[^/]+\/?$/.test(path) ||
    /^\/[^/]+\/[^/]+\/pull\/\d+(?:\/(?:files|commits|checks)(?:\/.*)?)?\/?$/.test(path)
  );
}

function githubBlobRawUrl(input: string): string | null {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com') return null;
  const blob = /^\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/.exec(url.pathname);
  if (!blob) return null;
  return `https://raw.githubusercontent.com/${blob[1]}/${blob[2]}/${blob[3]}/${blob[4]}`;
}

function errorMessage(error: unknown, bearer?: string): string {
  const message = error instanceof Error ? error.message : String(error);
  return bearer ? message.replaceAll(bearer, '[REDACTED]') : message;
}

async function resolveExplainUrl(url: string, deps: AnalyzeDeps): Promise<ExplainTarget> {
  const xStatus = parseXStatusUrl(url);
  if (xStatus && deps.xBearerToken) {
    return { target: await fetchXPost(url, deps.xBearerToken, deps.fetchFn), resolverCapped: false };
  }
  let parsed: URL | null = null;
  try {
    parsed = new URL(url);
  } catch {}
  if (parsed && isGitHubTargetUrl(parsed)) {
    const target = await resolveTarget(url, {
      ...(deps.githubToken ? { githubToken: deps.githubToken } : {}),
      ...(deps.linear ? { linear: deps.linear } : {}),
      ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
    });
    return {
      target,
      resolverCapped: ['pr', 'repo', 'issue', 'text'].includes(target.kind),
    };
  }
  const rawUrl = githubBlobRawUrl(url) ?? url;
  const page = await fetchPublicText(rawUrl, deps.fetchFn ? { fetchImpl: deps.fetchFn } : {});
  return { target: { kind: 'page', label: page.label, text: page.text }, resolverCapped: false };
}

async function resolveExplainIssue(input: string, deps: AnalyzeDeps): Promise<RubricTarget | null> {
  const trimmed = input.trim();
  const issueId = ISSUE_ID.test(trimmed) ? trimmed : /\b[A-Z]{2,10}-\d+\b/.exec(input)?.[0];
  if (!issueId || !deps.linear) return null;
  try {
    const issue = await deps.linear.issue(issueId);
    if (
      issue &&
      typeof issue.identifier === 'string' &&
      typeof issue.title === 'string' &&
      typeof issue.description === 'string'
    ) {
      return {
        kind: 'issue',
        label: `${issue.identifier}: ${issue.title}`,
        text: `# ${issue.identifier} ${issue.title}\n\n${issue.description}`,
      };
    }
  } catch {}
  return null;
}

export async function explain(input: string, deps: AnalyzeDeps): Promise<string> {
  const url = extractUrl(input);
  let target: RubricTarget | null = null;
  let resolverCapped = false;
  let failedUrl = false;
  if (url) {
    try {
      const resolved = await resolveExplainUrl(url, deps);
      target = resolved.target;
      resolverCapped = resolved.resolverCapped;
    } catch (error) {
      failedUrl = true;
      console.error(errorMessage(error, deps.xBearerToken));
    }
  } else {
    target = await resolveExplainIssue(input, deps);
  }
  const resolverTargetAlreadyCapped =
    resolverCapped && ['pr', 'repo', 'issue', 'text'].includes(target?.kind ?? '');
  const user = target
    ? `REQUEST: ${input}\n\nTARGET (${target.kind}: ${target.label}):\n${
        resolverTargetAlreadyCapped ? target.text : cappedTarget(target.text, MAX_EXPLAIN_TARGET_TEXT)
      }`
    : `REQUEST: ${input}${failedUrl ? `\n\n${EXPLAIN_FETCH_FALLBACK}` : ''}`;
  return chat(EXPLAIN_PROMPT, user, { ...deps, web: !target });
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
