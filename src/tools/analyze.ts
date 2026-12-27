import type { Fetch } from '../context/github.js';
import { runAgentLoop } from '../agent/loop.js';
import type { LinearClient } from './linear.js';
import { ISSUE_ID } from './linear.js';
import { gatherSources, type ResearchDeps, type ResearchOptions } from './research.js';
import { cappedTarget, resolveTarget, type RubricTarget } from './rubrics.js';
import { fetchPublicText } from './fetch-url.js';
import { fetchXPost, parseXStatusUrl } from './x.js';
import { CHECK_PROMPT, CHECK_TOOLS_NOTE, CONFIRM_PROMPT, EXPLAIN_PROMPT } from './analyze-prompts.js';
import { citedPageBlock, hasDedicatedReader, parseFirstUrl, parsedContext, type ParsedContext, type ParsedTextResult } from './parse-run.js';
import type { ParseResult } from './parse.js';
import { extractUrl, githubBlobRawUrl, isGitHubTargetUrl } from './url-utils.js';
import { researchTools, RESEARCH_TOOLS_NOTE } from './research-agent.js';
import { repoTools, withRepoCheckout } from './repo-tools.js';

export { extractUrl } from './url-utils.js';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const REQUEST_TIMEOUT_MS = 180_000;
const MAX_EXPLAIN_TARGET_TEXT = 24_000;
const EXPLAIN_FETCH_FALLBACK = 'The linked page could not be fetched directly; use web results for it.';

export interface AnalyzeDeps extends ResearchDeps {
  githubToken?: string;
  xBearerToken?: string;
  linear?: Pick<LinearClient, 'issue'>;
  workDir?: string;
}

export type AnalyzeOptions = ResearchOptions;

export interface AnalyzeRunners {
  explain: (target: string) => Promise<ParsedTextResult>;
  check: (target: string) => Promise<ParsedTextResult>;
  confirm: (claim: string, options?: AnalyzeOptions) => Promise<ParsedTextResult>;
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
  context?: ParsedContext;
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

function errorMessage(error: unknown, bearer?: string): string {
  const message = error instanceof Error ? error.message : String(error);
  return bearer ? message.replaceAll(bearer, '[REDACTED]') : message;
}

function redactedError(error: unknown, secrets: (string | undefined)[]): string {
  let message = error instanceof Error ? error.message : String(error);
  for (const secret of secrets) {
    if (secret) message = message.replaceAll(secret, '[REDACTED]');
  }
  return message;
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
  if (deps.parse && !hasDedicatedReader(url)) {
    try {
      const result = await deps.parse(url);
      return {
        target: { kind: 'page', label: result.title, text: result.markdown },
        resolverCapped: false,
        context: parsedContext(result),
      };
    } catch (error) {
      console.error(errorMessage(error, deps.xBearerToken));
    }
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

export async function explain(input: string, deps: AnalyzeDeps): Promise<ParsedTextResult> {
  const url = extractUrl(input);
  let target: RubricTarget | null = null;
  let resolverCapped = false;
  let context: ParsedContext | undefined;
  let failedUrl = false;
  if (url) {
    try {
      const resolved = await resolveExplainUrl(url, deps);
      target = resolved.target;
      resolverCapped = resolved.resolverCapped;
      context = resolved.context;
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
  const text = await chat(EXPLAIN_PROMPT, user, { ...deps, web: !target });
  return { text, ...(context ? { context } : {}) };
}

export async function check(input: string, deps: AnalyzeDeps): Promise<ParsedTextResult> {
  const target = await resolveTarget(input, {
    ...(deps.githubToken ? { githubToken: deps.githubToken } : {}),
    ...(deps.linear ? { linear: deps.linear } : {}),
    ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
    ...(deps.parse ? { parse: deps.parse } : {}),
    allowMissingReadme: true,
  });
  const user = `TARGET (${target.kind}: ${target.label}):\n${target.text}`;
  if (
    deps.workDir &&
    target.github &&
    (target.kind === 'pr' || target.kind === 'repo')
  ) {
    try {
      const result = await withRepoCheckout(
        {
          owner: target.github.owner,
          name: target.github.name,
          ...(target.github.pr !== undefined ? { pr: target.github.pr } : {}),
        },
        {
          workDir: deps.workDir,
          ...(deps.githubToken ? { token: deps.githubToken } : {}),
        },
        (root, gitContext) =>
          runAgentLoop({
            apiKey: deps.apiKey,
            model: deps.model,
            instructions: `${CHECK_PROMPT}\n\n${CHECK_TOOLS_NOTE}`,
            input: user,
            tools: repoTools(root, gitContext),
            maxSteps: 16,
            maxCostUsd: 0.5,
            timeoutMs: 240_000,
            ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
          }),
      );
      return { text: result.text, ...(target.context ? { context: target.context } : {}) };
    } catch (error) {
      console.error('engineering agent failed, falling back', {
        error: redactedError(error, [deps.apiKey, deps.githubToken]),
      });
    }
  }
  const text = await chat(CHECK_PROMPT, user, deps);
  return { text, ...(target.context ? { context: target.context } : {}) };
}

export async function confirm(
  claim: string,
  deps: AnalyzeDeps,
  options: AnalyzeOptions = {},
): Promise<ParsedTextResult> {
  const depth = options.depth ?? 'quick';
  const [gathered, parsed] = await Promise.all([
    gatherSources(claim, deps, depth),
    deps.parse ? parseFirstUrl(claim, deps.parse).catch(() => null) : Promise.resolve(null),
  ]);
  const sources = [parsed ? citedPageBlock(parsed) : '', gathered.sources].filter(Boolean).join('\n\n');
  const date = (deps.now?.() ?? new Date()).toISOString().slice(0, 10);
  const user = `CLAIM: ${claim}\nDATE: ${date}\n\nSOURCES:\n${sources}`;
  let text: string;
  try {
    const result = await runAgentLoop({
      apiKey: deps.apiKey,
      model: deps.model,
      instructions: `${CONFIRM_PROMPT}\n\n${RESEARCH_TOOLS_NOTE}`,
      input: user,
      tools: researchTools(deps),
      plugins: [{ id: 'web', max_results: 8 }],
      maxSteps: 12,
      maxCostUsd: 0.5,
      timeoutMs: 240_000,
      ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
    });
    text = result.text;
  } catch (error) {
    console.error('research agent failed, falling back', {
      error: redactedError(error, [deps.apiKey, deps.alphaxivApiKey]),
    });
    text = await chat(CONFIRM_PROMPT, user, {
      apiKey: deps.apiKey,
      model: deps.model,
      ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
      web: true,
    });
  }
  return { text, ...(parsed ? { context: parsedContext(parsed) } : {}) };
}
