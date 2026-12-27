import type { LinearClient } from './linear.js';
import { ISSUE_ID } from './linear.js';
import { RUBRIC_PROMPT } from './rubric-prompt.js';
import { parseFirstUrl, parsedContext, type ParsedContext } from './parse-run.js';
import type { ParseResult } from './parse.js';
import { extractUrl } from './url-utils.js';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const GITHUB_API_URL = 'https://api.github.com';
const GITHUB_TIMEOUT_MS = 15_000;
const OPENROUTER_TIMEOUT_MS = 180_000;
const MAX_CRITERIA = 12;
const MAX_ISSUE_TEXT = 4_000;
const MAX_PULL_DIFF = 16_000;
const MAX_TARGET_TEXT = 24_000;

export interface RubricDef {
  name: string;
  returns: string;
  criteria: string[];
}

export interface RubricCriterion {
  id: string;
  title: string;
  text: string;
}

export type LoadedRubric = Omit<RubricDef, 'criteria'> & { criteria: RubricCriterion[] };

export interface RubricTarget {
  kind: 'text' | 'issue' | 'pr' | 'repo' | 'post' | 'page';
  label: string;
  text: string;
  context?: ParsedContext;
  github?: { owner: string; name: string; pr?: number };
}

export interface RubricScore {
  id: string;
  title: string;
  score: number;
  reason: string;
  cites?: string;
}

export interface RubricResult {
  name: string;
  returns: string;
  target: Pick<RubricTarget, 'kind' | 'label'>;
  overall: number;
  scores: RubricScore[];
  weakest: RubricScore;
  context?: ParsedContext;
}

type RubricLinear = Pick<LinearClient, 'issueComments' | 'issue'>;
type IssueLinear = Pick<LinearClient, 'issue'>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneRubric(rubric: RubricDef): RubricDef {
  return { ...rubric, criteria: [...rubric.criteria] };
}

function escapeMarkdown(value: string): string {
  return value.replace(/\\([\\`*_{}\[\]()#+\-.!|>])/g, '$1');
}

export function parseRubric(body: string): RubricDef | null {
  const firstHeading = body.split(/\r?\n/).find((line) => /^#{1,6}/.test(line));
  const heading = firstHeading?.match(/^#{1,6}\s*\\?\[rubrics\\?\]\s*([a-z0-9][a-z0-9-]{0,39})\s*$/i);
  if (!heading) return null;

  const returnsLine = body.split(/\r?\n/).find((line) => /^\s*RETURNS\b/i.test(line));
  if (!returnsLine) return null;
  const returns = escapeMarkdown(returnsLine).replace(/\s+\[$/, '').trim();
  if (!returns) return null;

  const criteria: string[] = [];
  const seen = new Set<string>();
  for (const match of body.matchAll(/https?:\/\/(?:www\.)?linear\.app\/[^/\s)]+\/issue\/([A-Z][A-Z0-9]*-\d+)/gi)) {
    const id = match[1]!.toUpperCase();
    if (seen.has(id)) continue;
    seen.add(id);
    criteria.push(id);
    if (criteria.length >= MAX_CRITERIA) break;
  }
  if (criteria.length === 0) return null;
  return { name: heading[1]!.toLowerCase(), returns, criteria };
}

function dateValue(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export class RubricRegistry {
  private listCache?: { expiresAt: number; value: RubricDef[] };
  private listRequest?: Promise<RubricDef[]>;
  private readonly criterionCache = new Map<string, { expiresAt: number; value: RubricCriterion }>();
  private readonly criterionRequests = new Map<string, Promise<RubricCriterion>>();
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(private readonly options: {
    linear: RubricLinear;
    issue: string;
    ttlMs?: number;
    now?: () => number;
  }) {
    this.ttlMs = options.ttlMs ?? 3_600_000;
    this.now = options.now ?? Date.now;
  }

  async list(): Promise<RubricDef[]> {
    const cached = this.listCache;
    if (cached && cached.expiresAt > this.now()) return cached.value.map(cloneRubric);
    if (this.listRequest) return (await this.listRequest).map(cloneRubric);

    const stale = this.listCache;
    const request = (async () => {
      try {
        const comments = await this.options.linear.issueComments(this.options.issue);
        const defs: RubricDef[] = [];
        const names = new Set<string>();
        for (const comment of [...comments].sort((a, b) => dateValue(a.createdAt) - dateValue(b.createdAt))) {
          const rubric = parseRubric(comment.body);
          if (!rubric || names.has(rubric.name)) continue;
          names.add(rubric.name);
          defs.push(rubric);
        }
        this.listCache = { expiresAt: this.now() + this.ttlMs, value: defs };
        return defs;
      } catch (error) {
        if (stale) return stale.value;
        throw error;
      }
    })();
    this.listRequest = request;
    try {
      return (await request).map(cloneRubric);
    } finally {
      if (this.listRequest === request) this.listRequest = undefined;
    }
  }

  private async criterion(id: string): Promise<RubricCriterion> {
    const cached = this.criterionCache.get(id);
    if (cached && cached.expiresAt > this.now()) return { ...cached.value };
    const loading = this.criterionRequests.get(id);
    if (loading) return { ...(await loading) };

    const stale = cached;
    const request = (async () => {
      try {
        const issue = await this.options.linear.issue(id);
        const value = {
          id: issue.identifier,
          title: issue.title,
          text: issue.description.slice(0, MAX_ISSUE_TEXT).toWellFormed(),
        };
        this.criterionCache.set(id, { expiresAt: this.now() + this.ttlMs, value });
        return value;
      } catch (error) {
        if (stale) return stale.value;
        throw error;
      }
    })();
    this.criterionRequests.set(id, request);
    try {
      return { ...(await request) };
    } finally {
      if (this.criterionRequests.get(id) === request) this.criterionRequests.delete(id);
    }
  }

  async get(name: string): Promise<LoadedRubric | null> {
    const rubric = (await this.list()).find((candidate) => candidate.name === name.toLowerCase());
    if (!rubric) return null;
    const criteria = await Promise.all(rubric.criteria.map((id) => this.criterion(id)));
    return { name: rubric.name, returns: rubric.returns, criteria };
  }
}

function capped(value: string, max: number): string {
  return value.slice(0, max).toWellFormed();
}

export function cappedTarget(value: string, max: number): string {
  const text = value.toWellFormed();
  if (text.length <= max) return text;
  const shown = text.slice(0, max).toWellFormed();
  return `${shown}\n[truncated: showing ${shown.length} of ${text.length} characters; later changes are not included]`;
}

function githubHeaders(token: string | undefined, accept: string): Record<string, string> {
  return {
    Accept: accept,
    'User-Agent': 'disco',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
}

async function githubFetch(
  fetchFn: typeof fetch,
  url: string,
  token: string | undefined,
  accept: string,
  allowNotFound = false,
): Promise<Response> {
  const response = await fetchFn(url, {
    method: 'GET',
    headers: githubHeaders(token, accept),
    signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
  });
  if (!response.ok && !(allowNotFound && response.status === 404)) {
    throw new Error(`GitHub ${response.status}`);
  }
  return response;
}

export async function resolveTarget(
  input: string,
  options: {
    githubToken?: string;
    fetchFn?: typeof fetch;
    linear?: IssueLinear;
    parse?: (url: string) => Promise<ParseResult>;
    allowMissingReadme?: boolean;
  } = {},
): Promise<RubricTarget> {
  const target = input.trim();
  if (!target) throw new Error('empty target');
  const fetchFn = options.fetchFn ?? fetch;
  const urlInput = extractUrl(target) ?? target;

  if (ISSUE_ID.test(target.toUpperCase()) && options.linear) {
    try {
      const issue = await options.linear.issue(target.toUpperCase());
      if (
        issue &&
        typeof issue.identifier === 'string' &&
        typeof issue.title === 'string' &&
        typeof issue.description === 'string'
      ) {
        return {
          kind: 'issue',
          label: `${issue.identifier}: ${issue.title}`,
          text: cappedTarget(`# ${issue.identifier} ${issue.title}\n\n${issue.description}`, MAX_TARGET_TEXT),
        };
      }
    } catch {}
  }

  let url: URL | null = null;
  try {
    url = new URL(urlInput);
  } catch {}
  if (url?.protocol === 'https:' && url.hostname.toLowerCase() === 'github.com') {
    const pull = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:\/(?:files|commits|checks)(?:\/.*)?)?\/?$/.exec(url.pathname);
    if (pull) {
      const owner = pull[1]!;
      const repo = pull[2]!;
      const number = pull[3]!;
      const prNumber = Number(number);
      const apiUrl = `${GITHUB_API_URL}/repos/${owner}/${repo}/pulls/${number}`;
      const [detailsResponse, diffResponse] = await Promise.all([
        githubFetch(fetchFn, apiUrl, options.githubToken, 'application/vnd.github+json'),
        githubFetch(fetchFn, apiUrl, options.githubToken, 'application/vnd.github.diff'),
      ]);
      const details: unknown = await detailsResponse.json();
      if (!isRecord(details)) throw new Error('GitHub returned invalid pull request data');
      const title = typeof details.title === 'string' ? details.title : '';
      const body = typeof details.body === 'string' ? cappedTarget(details.body, 6_000) : '';
      const diff = cappedTarget(await diffResponse.text(), MAX_PULL_DIFF);
      return {
        kind: 'pr',
        label: `${owner}/${repo}#${number}`,
        text: cappedTarget(`# ${title}\n\n${body}\n\n${diff}`, MAX_TARGET_TEXT),
        github: { owner, name: repo, pr: prNumber },
      };
    }

    const repository = /^\/([^/]+)\/([^/]+)\/?$/.exec(url.pathname);
    if (repository) {
      const owner = repository[1]!;
      const repo = repository[2]!;
      const readme = await githubFetch(
        fetchFn,
        `${GITHUB_API_URL}/repos/${owner}/${repo}/readme`,
        options.githubToken,
        'application/vnd.github.raw',
        options.allowMissingReadme === true,
      );
      const readmeText = await readme.text();
      return {
        kind: 'repo',
        label: `${owner}/${repo}`,
        text: readme.status === 404 ? '(no README)' : cappedTarget(readmeText, MAX_TARGET_TEXT),
        github: { owner, name: repo },
      };
    }
  }

  if (options.parse) {
    try {
      const parsed = await parseFirstUrl(target, options.parse);
      if (parsed) {
        return {
          kind: 'page',
          label: parsed.title,
          text: cappedTarget(parsed.markdown, MAX_TARGET_TEXT),
          context: parsedContext(parsed),
        };
      }
    } catch {}
  }

  return { kind: 'text', label: capped(target, 60), text: cappedTarget(target, MAX_TARGET_TEXT) };
}

function roundScore(value: number): number {
  const clamped = Math.max(0, Math.min(1, value));
  return Math.round((clamped + Number.EPSILON) * 100) / 100;
}

function normalized(value: string): string {
  return value.replace(/\s+/g, ' ').trim().toLowerCase();
}

function userContent(rubric: LoadedRubric, target: RubricTarget): string {
  const criteria = rubric.criteria.map((criterion) =>
    `### ${criterion.id} ${criterion.title}\n${criterion.text}\n\n`,
  ).join('');
  return `RUBRIC: ${rubric.name}\n${rubric.returns}\n\nCRITERIA:\n${criteria}TARGET (${target.kind}: ${target.label}):\n${target.text}`.toWellFormed();
}

interface OpenRouterResponse {
  choices?: { message?: { content?: string | null } }[];
}

function parseScores(content: string): unknown {
  const unwrapped = content.replace(/```(?:json)?/gi, '');
  const start = unwrapped.indexOf('{');
  const end = unwrapped.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('invalid rubric response');
  try {
    return JSON.parse(unwrapped.slice(start, end + 1)) as unknown;
  } catch {
    throw new Error('invalid rubric response');
  }
}

export async function scoreRubric(
  rubric: LoadedRubric,
  target: RubricTarget,
  options: { apiKey: string; model: string; fetchFn?: typeof fetch },
): Promise<RubricResult> {
  const fetchFn = options.fetchFn ?? fetch;
  const response = await fetchFn(OPENROUTER_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${options.apiKey}` },
    body: JSON.stringify({
      model: options.model.replace(/^openrouter\//, ''),
      messages: [
        { role: 'system', content: RUBRIC_PROMPT },
        { role: 'user', content: userContent(rubric, target) },
      ],
      temperature: 0,
    }),
    signal: AbortSignal.timeout(OPENROUTER_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`OpenRouter ${response.status}`);
  let data: OpenRouterResponse;
  try {
    data = (await response.json()) as OpenRouterResponse;
  } catch {
    throw new Error('OpenRouter returned invalid JSON');
  }
  const content = data.choices?.[0]?.message?.content;
  if (typeof content !== 'string') throw new Error('invalid rubric response');
  const parsed = parseScores(content);
  const entries = isRecord(parsed) ? parsed.scores : null;
  if (!Array.isArray(entries) || entries.length !== rubric.criteria.length) {
    throw new Error('invalid rubric response');
  }

  const expected = new Map(rubric.criteria.map((criterion) => [criterion.id, criterion]));
  const received = new Map<string, RubricScore>();
  for (const entry of entries) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || !expected.has(entry.id) || received.has(entry.id)) {
      throw new Error('invalid rubric response');
    }
    if (typeof entry.score !== 'number' || !Number.isFinite(entry.score)) {
      throw new Error('invalid rubric score');
    }
    if (typeof entry.reason !== 'string') throw new Error('invalid rubric response');
    const criterion = expected.get(entry.id)!;
    const score: RubricScore = {
      id: criterion.id,
      title: criterion.title,
      score: roundScore(entry.score),
      reason: capped(entry.reason.trim(), 200),
    };
    if (typeof entry.cites === 'string') {
      const cite = entry.cites.trim().replace(/\s+/g, ' ');
      const source = normalized(`${criterion.title}\n${criterion.text}`);
      if (cite && source.includes(normalized(cite))) score.cites = cite;
    }
    received.set(score.id, score);
  }
  if (received.size !== expected.size) throw new Error('invalid rubric response');
  const scores = rubric.criteria.map((criterion) => received.get(criterion.id)!);
  const overall = roundScore(scores.reduce((total, score) => total + score.score, 0) / scores.length);
  const weakest = scores.reduce((lowest, score) => (score.score < lowest.score ? score : lowest));
  return {
    name: rubric.name,
    returns: rubric.returns,
    target: { kind: target.kind, label: target.label },
    overall,
    scores,
    weakest,
    ...(target.context ? { context: target.context } : {}),
  };
}

export function formatRubric(result: RubricResult): string {
  const scores = result.scores.map((score) => {
    const cite = score.cites ? ` (“${score.cites}”)` : '';
    return `- **${score.id} ${score.title}** — ${score.score.toFixed(2)}: ${score.reason}${cite}`;
  });
  return [
    `### :${result.name} — ${result.overall.toFixed(2)}`,
    `**Target:** ${result.target.label}`,
    ...scores,
    `**Weakest:** ${result.weakest.id} ${result.weakest.title} (${result.weakest.score.toFixed(2)})`,
    `-# ${result.returns}`,
  ].join('\n');
}
