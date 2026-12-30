import type { Fetch } from '../context/github.js';
import { applyHunks, parseUnifiedDiff, PatchError, type FileEdit } from './git-patch.js';

const GITHUB_API_BASE = 'https://api.github.com';
const USER_AGENT = 'wetware-disco';
const API_VERSION = '2022-11-28';
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_READ_CHARS = 8_000;

export class GitHubApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'GitHubApiError';
    this.status = status;
  }
}

export interface GitHubRepoSummary {
  fullName: string;
  description: string;
  defaultBranch: string;
  private: boolean;
  openIssues: number;
  stars: number;
  url: string;
}

export interface GitHubFileResult {
  type: 'file' | 'dir';
  path: string;
  sha?: string;
  size?: number;
  content?: string;
  truncated?: boolean;
  entries?: { name: string; path: string; type: string }[];
  totalEntries?: number;
  url: string;
}

export interface GitHubBranchSummary {
  name: string;
  sha: string;
  protected: boolean;
}

export interface GitHubCommitSummary {
  sha: string;
  message: string;
  author: string;
  date?: string;
  url: string;
}

export interface GitHubIssueSummary {
  number: number;
  title: string;
  state: string;
  author: string;
  labels: string[];
  assignees: string[];
  body: string;
  comments: number;
  url: string;
  isPullRequest?: boolean;
}

export interface GitHubCommentSummary {
  id: number;
  author: string;
  body: string;
  createdAt?: string;
  url: string;
}

export interface GitHubPrSummary {
  number: number;
  title: string;
  state: string;
  draft: boolean;
  merged: boolean;
  author: string;
  head: string;
  base: string;
  body: string;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  mergeable?: boolean | null;
  url: string;
}

export interface GitHubWriteFileResult {
  path: string;
  sha: string;
  commitSha: string;
  url: string;
}

export interface GitHubMergeResult {
  merged: boolean;
  sha?: string;
  message: string;
}

export interface GitHubSearchResult {
  title: string;
  url: string;
  subtitle?: string;
}

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;

export function normalizeGitHubRepo(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  let candidate = trimmed;
  if (/^https?:\/\//i.test(candidate)) {
    let url: URL;
    try {
      url = new URL(candidate);
    } catch {
      return null;
    }
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return null;
    const host = url.hostname.toLowerCase();
    if (host !== 'github.com' && host !== 'www.github.com') return null;
    const segments = url.pathname.split('/').filter(Boolean);
    if (segments.length < 2) return null;
    candidate = `${segments[0]}/${segments[1]}`;
  }
  candidate = candidate.replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
  const parts = candidate.split('/');
  if (parts.length !== 2) return null;
  const [owner, name] = parts;
  if (!owner || !name || name === '.' || name === '..') return null;
  if (!OWNER_RE.test(owner) || !REPO_RE.test(name)) return null;
  return `${owner}/${name}`;
}

export function normalizeGitHubPath(input: string): string | null {
  const cleaned = input.replace(/^\/+|\/+$/g, '');
  if (/[\x00-\x1f\x7f]/.test(cleaned) || cleaned.includes('\\')) return null;
  if (!cleaned) return '';
  const segments = cleaned.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return null;
  }
  return segments.join('/');
}

export function normalizeGitHubRef(input: string): string | null {
  const trimmed = input.trim().replace(/^refs\/heads\//, '');
  if (!trimmed || trimmed.length > 250) return null;
  if (/[\s~^:?*\[\]\\]/.test(trimmed) || trimmed.includes('..') || trimmed.includes('@{')) return null;
  if (trimmed.startsWith('/') || trimmed.endsWith('/') || trimmed.endsWith('.') || trimmed.endsWith('.lock')) {
    return null;
  }
  return trimmed;
}

export function resolveGitHubNumber(input: unknown): number | null {
  if (typeof input === 'number') {
    return Number.isSafeInteger(input) && input >= 1 ? input : null;
  }
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  const direct = /^#?([1-9]\d*)$/.exec(trimmed);
  if (direct) return Number(direct[1]);
  try {
    const url = new URL(trimmed);
    const host = url.hostname.toLowerCase();
    if (url.protocol === 'https:' && (host === 'github.com' || host === 'www.github.com')) {
      const m = /^\/[^\/]+\/[^\/]+\/(?:issues|pull)\/([1-9]\d*)(?:\/|$)/.exec(url.pathname);
      if (m) return Number(m[1]);
    }
  } catch {
    return null;
  }
  return null;
}

function encodePathSegments(path: string): string {
  return path
    .split('/')
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function extractErrorMessage(body: unknown, status: number): string {
  if (body && typeof body === 'object') {
    const record = body as Record<string, unknown>;
    const base = typeof record.message === 'string' && record.message.trim() ? record.message.trim() : null;
    if (Array.isArray(record.errors) && record.errors.length > 0) {
      const details = record.errors
        .map((err) => {
          if (typeof err === 'string') return err;
          if (err && typeof err === 'object') {
            const e = err as Record<string, unknown>;
            if (typeof e.message === 'string') return e.message;
            if (typeof e.field === 'string' && typeof e.code === 'string') return `${e.field} ${e.code}`;
          }
          return null;
        })
        .filter((s): s is string => Boolean(s));
      if (details.length > 0) return base ? `${base}: ${details.join('; ')}` : details.join('; ');
    }
    if (base) return base;
  }
  return `GitHub API returned ${status}`;
}

export class GitHubClient {
  private readonly token: string;
  private readonly fetchFn: Fetch;
  constructor(token: string, fetchFn: Fetch = fetch) {
    this.token = token;
    this.fetchFn = fetchFn;
  }
  private async request<T>(
    method: string,
    path: string,
    options: {
      body?: unknown;
      query?: Record<string, string | number | undefined>;
      allow404?: boolean;
    } = {},
  ): Promise<T> {
    const url = new URL(`${GITHUB_API_BASE}${path}`);
    if (options.query) {
      for (const [k, v] of Object.entries(options.query)) {
        if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
      }
    }
    const headers: Record<string, string> = {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${this.token}`,
      'user-agent': USER_AGENT,
      'x-github-api-version': API_VERSION,
    };
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json';
    }
    const res = await this.fetchFn(url.toString(), {
      method,
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      redirect: 'error',
    });
    if (options.allow404 && res.status === 404) {
      return null as T;
    }
    if (res.status === 204) {
      return undefined as T;
    }
    let parsed: unknown = null;
    try {
      parsed = await res.json();
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      throw new GitHubApiError(res.status, extractErrorMessage(parsed, res.status));
    }
    return parsed as T;
  }
  private async requestRawText(
    path: string,
    query?: Record<string, string | number | undefined>,
  ): Promise<string> {
    const url = new URL(`${GITHUB_API_BASE}${path}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
      }
    }
    const res = await this.fetchFn(url.toString(), {
      method: 'GET',
      headers: {
        accept: 'application/vnd.github.raw+json',
        authorization: `Bearer ${this.token}`,
        'user-agent': USER_AGENT,
        'x-github-api-version': API_VERSION,
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      redirect: 'error',
    });
    if (!res.ok) {
      throw new GitHubApiError(res.status, `GitHub API returned ${res.status}`);
    }
    return await res.text();
  }
  private requireRepo(repo: string): string {
    const normalized = normalizeGitHubRepo(repo);
    if (!normalized) throw new GitHubApiError(400, `Invalid GitHub repo: ${repo}`);
    return normalized;
  }
  async getRepo(repo: string): Promise<GitHubRepoSummary> {
    const full = this.requireRepo(repo);
    const data = await this.request<Record<string, unknown>>('GET', `/repos/${full}`);
    return {
      fullName: String(data.full_name ?? full),
      description: typeof data.description === 'string' ? data.description : '',
      defaultBranch: typeof data.default_branch === 'string' ? data.default_branch : 'main',
      private: Boolean(data.private),
      openIssues: typeof data.open_issues_count === 'number' ? data.open_issues_count : 0,
      stars: typeof data.stargazers_count === 'number' ? data.stargazers_count : 0,
      url: String(data.html_url ?? `https://github.com/${full}`),
    };
  }
  async listRepos(owner?: string, limit = 10): Promise<GitHubRepoSummary[]> {
    const perPage = Math.max(1, Math.min(20, Math.floor(limit)));
    let items: Record<string, unknown>[];
    if (owner) {
      const clean = owner.trim().replace(/^@/, '');
      if (!OWNER_RE.test(clean)) throw new GitHubApiError(400, `Invalid GitHub owner: ${owner}`);
      try {
        items = await this.request<Record<string, unknown>[]>('GET', `/orgs/${encodeURIComponent(clean)}/repos`, {
          query: { sort: 'updated', per_page: perPage },
        });
      } catch (err) {
        if (err instanceof GitHubApiError && err.status === 404) {
          items = await this.request<Record<string, unknown>[]>('GET', `/users/${encodeURIComponent(clean)}/repos`, {
            query: { sort: 'updated', per_page: perPage },
          });
        } else {
          throw err;
        }
      }
    } else {
      items = await this.request<Record<string, unknown>[]>('GET', '/user/repos', {
        query: { sort: 'updated', per_page: perPage },
      });
    }
    return items.slice(0, perPage).map((data) => ({
      fullName: String(data.full_name ?? ''),
      description: typeof data.description === 'string' ? data.description : '',
      defaultBranch: typeof data.default_branch === 'string' ? data.default_branch : 'main',
      private: Boolean(data.private),
      openIssues: typeof data.open_issues_count === 'number' ? data.open_issues_count : 0,
      stars: typeof data.stargazers_count === 'number' ? data.stargazers_count : 0,
      url: String(data.html_url ?? ''),
    }));
  }
  async readFile(repo: string, path: string, ref?: string): Promise<GitHubFileResult> {
    const full = this.requireRepo(repo);
    const cleanPath = normalizeGitHubPath(path);
    if (cleanPath === null) throw new GitHubApiError(400, `Invalid repository path: ${path}`);
    const cleanRef = ref !== undefined ? normalizeGitHubRef(ref) : undefined;
    if (ref !== undefined && !cleanRef) throw new GitHubApiError(400, `Invalid git ref: ${ref}`);
    const apiPath = cleanPath ? `/repos/${full}/contents/${encodePathSegments(cleanPath)}` : `/repos/${full}/contents`;
    const data = await this.request<Record<string, unknown> | Record<string, unknown>[]>('GET', apiPath, {
      query: cleanRef ? { ref: cleanRef } : undefined,
    });
    if (Array.isArray(data)) {
      const entries = data.slice(0, 50).map((entry) => ({
        name: String(entry.name ?? ''),
        path: String(entry.path ?? ''),
        type: String(entry.type ?? 'file'),
      }));
      return {
        type: 'dir',
        path: cleanPath || '.',
        entries,
        totalEntries: data.length,
        truncated: data.length > entries.length,
        url: `https://github.com/${full}/tree/${encodeURIComponent(cleanRef ?? 'HEAD')}/${cleanPath}`.replace(/\/$/, ''),
      };
    }
    const encoding = typeof data.encoding === 'string' ? data.encoding : '';
    const size = typeof data.size === 'number' ? data.size : undefined;
    let content = '';
    if (encoding === 'base64' && typeof data.content === 'string') {
      content = Buffer.from(data.content.replace(/\n/g, ''), 'base64').toString('utf8');
    } else if (encoding === 'none' && size !== undefined && size > 0) {
      content = await this.requestRawText(apiPath, cleanRef ? { ref: cleanRef } : undefined);
    } else if (typeof data.content === 'string') {
      content = data.content;
    }
    const truncated = content.length > MAX_READ_CHARS;
    return {
      type: 'file',
      path: String(data.path ?? cleanPath),
      sha: typeof data.sha === 'string' ? data.sha : undefined,
      size,
      content: truncated ? content.slice(0, MAX_READ_CHARS) : content,
      truncated,
      url: String(data.html_url ?? `https://github.com/${full}/blob/${encodeURIComponent(cleanRef ?? 'HEAD')}/${cleanPath}`),
    };
  }
  async writeFile(
    repo: string,
    path: string,
    options: { content: string; message: string; branch?: string; sha?: string },
  ): Promise<GitHubWriteFileResult> {
    const full = this.requireRepo(repo);
    const cleanPath = normalizeGitHubPath(path);
    if (!cleanPath) throw new GitHubApiError(400, `Invalid file path: ${path}`);
    const cleanBranch = options.branch !== undefined ? normalizeGitHubRef(options.branch) : undefined;
    if (options.branch !== undefined && !cleanBranch) {
      throw new GitHubApiError(400, `Invalid branch: ${options.branch}`);
    }
    let sha = options.sha;
    if (!sha) {
      const existing = await this.request<Record<string, unknown> | Record<string, unknown>[] | null>(
        'GET',
        `/repos/${full}/contents/${encodePathSegments(cleanPath)}`,
        { query: cleanBranch ? { ref: cleanBranch } : undefined, allow404: true },
      );
      if (existing && !Array.isArray(existing) && typeof existing.sha === 'string') {
        sha = existing.sha;
      }
    }
    const res = await this.request<{
      content?: { path?: string; sha?: string; html_url?: string };
      commit?: { sha?: string; html_url?: string };
    }>('PUT', `/repos/${full}/contents/${encodePathSegments(cleanPath)}`, {
      body: {
        message: options.message,
        content: Buffer.from(options.content, 'utf8').toString('base64'),
        ...(cleanBranch ? { branch: cleanBranch } : {}),
        ...(sha ? { sha } : {}),
      },
    });
    return {
      path: res.content?.path ?? cleanPath,
      sha: res.content?.sha ?? '',
      commitSha: res.commit?.sha ?? '',
      url: res.content?.html_url ?? res.commit?.html_url ?? `https://github.com/${full}/blob/${cleanBranch ?? 'HEAD'}/${cleanPath}`,
    };
  }
  async deleteFile(
    repo: string,
    path: string,
    options: { message: string; branch?: string; sha?: string },
  ): Promise<{ path: string; commitSha: string; url: string }> {
    const full = this.requireRepo(repo);
    const cleanPath = normalizeGitHubPath(path);
    if (!cleanPath) throw new GitHubApiError(400, `Invalid file path: ${path}`);
    const cleanBranch = options.branch !== undefined ? normalizeGitHubRef(options.branch) : undefined;
    if (options.branch !== undefined && !cleanBranch) {
      throw new GitHubApiError(400, `Invalid branch: ${options.branch}`);
    }
    let sha = options.sha;
    if (!sha) {
      const existing = await this.request<Record<string, unknown> | Record<string, unknown>[] | null>(
        'GET',
        `/repos/${full}/contents/${encodePathSegments(cleanPath)}`,
        { query: cleanBranch ? { ref: cleanBranch } : undefined, allow404: true },
      );
      if (!existing || Array.isArray(existing) || typeof existing.sha !== 'string') {
        throw new GitHubApiError(404, `File not found: ${cleanPath}`);
      }
      sha = existing.sha;
    }
    const res = await this.request<{ commit?: { sha?: string; html_url?: string } }>(
      'DELETE',
      `/repos/${full}/contents/${encodePathSegments(cleanPath)}`,
      {
        body: {
          message: options.message,
          sha,
          ...(cleanBranch ? { branch: cleanBranch } : {}),
        },
      },
    );
    return {
      path: cleanPath,
      commitSha: res.commit?.sha ?? '',
      url: `https://github.com/${full}/commit/${res.commit?.sha ?? ''}`,
    };
  }
  async listBranches(repo: string, limit = 30): Promise<GitHubBranchSummary[]> {
    const full = this.requireRepo(repo);
    const perPage = Math.max(1, Math.min(100, Math.floor(limit)));
    const items = await this.request<Record<string, unknown>[]>('GET', `/repos/${full}/branches`, {
      query: { per_page: perPage },
    });
    return items.slice(0, perPage).map((b) => ({
      name: String(b.name ?? ''),
      sha: String((b.commit as { sha?: string } | null)?.sha ?? ''),
      protected: Boolean(b.protected),
    }));
  }
  async createBranch(repo: string, branch: string, from?: string): Promise<{ branch: string; sha: string; url: string }> {
    const full = this.requireRepo(repo);
    const cleanBranch = normalizeGitHubRef(branch);
    if (!cleanBranch) throw new GitHubApiError(400, `Invalid branch name: ${branch}`);
    let baseSha: string;
    if (from) {
      const cleanFrom = normalizeGitHubRef(from);
      if (!cleanFrom) throw new GitHubApiError(400, `Invalid base ref: ${from}`);
      const refPath = `heads/${cleanFrom.split('/').map((part) => encodeURIComponent(part)).join('/')}`;
      const ref = await this.request<{ object?: { sha?: string } }>('GET', `/repos/${full}/git/refs/${refPath}`);
      baseSha = ref.object?.sha ?? '';
      if (!baseSha) throw new GitHubApiError(404, `Base ref not found: ${from}`);
    } else {
      const info = await this.getRepo(full);
      const refPath = `heads/${info.defaultBranch.split('/').map((part) => encodeURIComponent(part)).join('/')}`;
      const ref = await this.request<{ object?: { sha?: string } }>('GET', `/repos/${full}/git/refs/${refPath}`);
      baseSha = ref.object?.sha ?? '';
      if (!baseSha) throw new GitHubApiError(404, `Default branch not found: ${info.defaultBranch}`);
    }
    const created = await this.request<{ object?: { sha?: string } }>('POST', `/repos/${full}/git/refs`, {
      body: { ref: `refs/heads/${cleanBranch}`, sha: baseSha },
    });
    return {
      branch: cleanBranch,
      sha: created.object?.sha ?? baseSha,
      url: `https://github.com/${full}/tree/${cleanBranch}`,
    };
  }
  async listCommits(repo: string, ref?: string, limit = 10): Promise<GitHubCommitSummary[]> {
    const full = this.requireRepo(repo);
    const perPage = Math.max(1, Math.min(100, Math.floor(limit)));
    const cleanRef = ref !== undefined ? normalizeGitHubRef(ref) : undefined;
    if (ref !== undefined && !cleanRef) throw new GitHubApiError(400, `Invalid ref: ${ref}`);
    const items = await this.request<Record<string, unknown>[]>('GET', `/repos/${full}/commits`, {
      query: { sha: cleanRef, per_page: perPage },
    });
    return items.slice(0, perPage).map((c) => ({
      sha: String(c.sha ?? ''),
      message: String((c.commit as { message?: string } | null)?.message ?? ''),
      author: String(((c.commit as { author?: { name?: string } } | null)?.author?.name) ?? ''),
      date: typeof (c.commit as { author?: { date?: string } } | null)?.author?.date === 'string' ? (c.commit as { author?: { date?: string } } | null)?.author?.date : undefined,
      url: String(c.html_url ?? `https://github.com/${full}/commit/${c.sha}`),
    }));
  }
  async listIssues(repo: string, options: { state?: 'open' | 'closed' | 'all'; labels?: string[]; limit?: number } = {}): Promise<GitHubIssueSummary[]> {
    const full = this.requireRepo(repo);
    const perPage = Math.max(1, Math.min(100, Math.floor(options.limit ?? 30)));
    const query: Record<string, string> = { per_page: String(perPage) };
    if (options.state) query.state = options.state;
    if (options.labels && options.labels.length > 0) query.labels = options.labels.join(',');
    const items = await this.request<Record<string, unknown>[]>('GET', `/repos/${full}/issues`, { query });
    return items.slice(0, perPage).map((i) => this.mapIssue(i));
  }
  async getIssue(repo: string, number: number): Promise<{ issue: GitHubIssueSummary; comments: GitHubCommentSummary[] }> {
    const full = this.requireRepo(repo);
    const issue = await this.request<Record<string, unknown>>('GET', `/repos/${full}/issues/${number}`);
    const comments = await this.request<Record<string, unknown>[]>('GET', `/repos/${full}/issues/${number}/comments`, {
      query: { per_page: '10' },
    });
    return {
      issue: this.mapIssue(issue),
      comments: comments.map((c) => ({
        id: Number(c.id ?? 0),
        author: String((c.user as { login?: string } | null)?.login ?? 'unknown'),
        body: typeof c.body === 'string' ? c.body : '',
        createdAt: typeof c.created_at === 'string' ? c.created_at : undefined,
        url: String(c.html_url ?? `https://github.com/${full}/issues/${number}#issuecomment-${c.id}`),
      })),
    };
  }
  async createIssue(repo: string, input: { title: string; body?: string; labels?: string[]; assignees?: string[] }): Promise<GitHubIssueSummary> {
    const full = this.requireRepo(repo);
    const raw = await this.request<Record<string, unknown>>('POST', `/repos/${full}/issues`, {
      body: {
        title: input.title,
        ...(input.body !== undefined ? { body: input.body } : {}),
        ...(input.labels ? { labels: input.labels } : {}),
        ...(input.assignees ? { assignees: input.assignees } : {}),
      },
    });
    return this.mapIssue(raw);
  }
  async updateIssue(
    repo: string,
    number: number,
    changes: {
      title?: string;
      body?: string;
      state?: 'open' | 'closed';
      stateReason?: 'completed' | 'not_planned' | 'reopened';
      labels?: string[];
      assignees?: string[];
    },
  ): Promise<GitHubIssueSummary> {
    const full = this.requireRepo(repo);
    const payload: Record<string, unknown> = {};
    if (changes.title !== undefined) payload.title = changes.title;
    if (changes.body !== undefined) payload.body = changes.body;
    if (changes.state !== undefined) payload.state = changes.state;
    if (changes.stateReason !== undefined) payload.state_reason = changes.stateReason;
    if (changes.labels !== undefined) payload.labels = changes.labels;
    if (changes.assignees !== undefined) payload.assignees = changes.assignees;
    const raw = await this.request<Record<string, unknown>>('PATCH', `/repos/${full}/issues/${number}`, {
      body: payload,
    });
    return this.mapIssue(raw);
  }
  async comment(repo: string, number: number, body: string): Promise<GitHubCommentSummary> {
    const full = this.requireRepo(repo);
    const raw = await this.request<Record<string, unknown>>('POST', `/repos/${full}/issues/${number}/comments`, {
      body: { body },
    });
    return {
      id: Number(raw.id ?? 0),
      author: String((raw.user as { login?: string } | null)?.login ?? 'unknown'),
      body: typeof raw.body === 'string' ? raw.body : body,
      createdAt: typeof raw.created_at === 'string' ? raw.created_at : undefined,
      url: String(raw.html_url ?? `https://github.com/${full}/issues/${number}`),
    };
  }
  async listPrs(
    repo: string,
    options: { state?: 'open' | 'closed' | 'all'; limit?: number } = {},
  ): Promise<GitHubPrSummary[]> {
    const full = this.requireRepo(repo);
    const limit = Math.max(1, Math.min(20, Math.floor(options.limit ?? 10)));
    const items = await this.request<Record<string, unknown>[]>('GET', `/repos/${full}/pulls`, {
      query: { state: options.state ?? 'open', per_page: limit },
    });
    return items.slice(0, limit).map((item) => this.mapPr(item));
  }
  async getPr(repo: string, number: number): Promise<GitHubPrSummary> {
    const full = this.requireRepo(repo);
    const raw = await this.request<Record<string, unknown>>('GET', `/repos/${full}/pulls/${number}`);
    return this.mapPr(raw);
  }
  async createPr(
    repo: string,
    input: { title: string; head: string; base?: string; body?: string; draft?: boolean },
  ): Promise<GitHubPrSummary> {
    const full = this.requireRepo(repo);
    let base = input.base;
    if (!base) {
      const info = await this.getRepo(full);
      base = info.defaultBranch;
    }
    const raw = await this.request<Record<string, unknown>>('POST', `/repos/${full}/pulls`, {
      body: {
        title: input.title,
        head: input.head,
        base,
        ...(input.body !== undefined ? { body: input.body } : {}),
        ...(input.draft !== undefined ? { draft: input.draft } : {}),
      },
    });
    return this.mapPr(raw);
  }
  async updatePr(
    repo: string,
    number: number,
    changes: { title?: string; body?: string; state?: 'open' | 'closed'; base?: string },
  ): Promise<GitHubPrSummary> {
    const full = this.requireRepo(repo);
    const payload: Record<string, unknown> = {};
    if (changes.title !== undefined) payload.title = changes.title;
    if (changes.body !== undefined) payload.body = changes.body;
    if (changes.state !== undefined) payload.state = changes.state;
    if (changes.base !== undefined) payload.base = changes.base;
    const raw = await this.request<Record<string, unknown>>('PATCH', `/repos/${full}/pulls/${number}`, {
      body: payload,
    });
    return this.mapPr(raw);
  }
  async reviewPr(
    repo: string,
    number: number,
    input: { event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'; body?: string },
  ): Promise<{ id: number; state: string; url: string }> {
    const full = this.requireRepo(repo);
    const raw = await this.request<Record<string, unknown>>('POST', `/repos/${full}/pulls/${number}/reviews`, {
      body: {
        event: input.event,
        ...(input.body !== undefined ? { body: input.body } : {}),
      },
    });
    return {
      id: Number(raw.id ?? 0),
      state: String(raw.state ?? input.event),
      url: String(raw.html_url ?? `https://github.com/${full}/pull/${number}`),
    };
  }
  async markReady(repo: string, number: number): Promise<GitHubPrSummary> {
    const full = this.requireRepo(repo);
    if (!Number.isSafeInteger(number) || number < 1) {
      throw new GitHubApiError(400, `Invalid pull request number: ${number}`);
    }
    const raw = await this.request<Record<string, unknown>>(
      'POST',
      `/repos/${full}/pulls/${number}/ready_for_review`,
      { body: {} },
    );
    return this.mapPr(raw);
  }
  async applyPatch(
    repo: string,
    patch: string,
    options: { message: string; ref?: string },
  ): Promise<{ commitSha: string; url: string; files: string[]; branch: string }> {
    const full = this.requireRepo(repo);
    const message = options.message.trim();
    if (!message) throw new GitHubApiError(400, 'Commit message is required');
    let edits: FileEdit[];
    try {
      edits = parseUnifiedDiff(patch);
    } catch (error) {
      if (error instanceof PatchError) throw new GitHubApiError(422, error.message);
      throw error;
    }
    const branch = await this.resolveBranch(full, options.ref);
    const parent = await this.branchHead(full, branch);
    const parentCommit = await this.request<{ tree?: { sha?: string } }>('GET', `/repos/${full}/git/commits/${parent}`);
    const baseTree = parentCommit.tree?.sha;
    if (!baseTree) throw new GitHubApiError(422, 'Base commit has no tree');
    const tree: { path: string; mode?: string; type?: string; sha: string | null }[] = [];
    const files: string[] = [];
    for (const edit of edits) {
      const sourcePath = edit.kind === 'add' ? null : (edit.oldPath ?? edit.path);
      let source = '';
      if (sourcePath) {
        const existing = await this.readTextAtRef(full, sourcePath, branch);
        if (existing === null) throw new GitHubApiError(404, `File not found: ${sourcePath}`);
        source = existing;
      }
      if (edit.kind === 'delete') {
        tree.push({ path: sourcePath ?? edit.path, sha: null });
        files.push(sourcePath ?? edit.path);
        continue;
      }
      let next = source;
      try {
        next = applyHunks(source, edit.hunks);
      } catch (error) {
        if (error instanceof PatchError) throw new GitHubApiError(422, `${edit.path}: ${error.message}`);
        throw error;
      }
      if (next.includes('\0')) throw new GitHubApiError(422, `${edit.path}: binary patch is not supported`);
      if (next.length > 1_000_000) throw new GitHubApiError(422, `${edit.path}: result exceeds 1000000 characters`);
      const blob = await this.request<{ sha?: string }>('POST', `/repos/${full}/git/blobs`, {
        body: { content: next, encoding: 'utf-8' },
      });
      if (!blob.sha) throw new GitHubApiError(422, `GitHub did not return a blob sha for ${edit.path}`);
      if (edit.kind === 'rename' && sourcePath && sourcePath !== edit.path) {
        tree.push({ path: sourcePath, sha: null });
      }
      tree.push({ path: edit.path, mode: edit.mode, type: 'blob', sha: blob.sha });
      files.push(edit.path);
    }
    if (tree.length === 0) throw new GitHubApiError(422, 'patch produced no changes');
    const createdTree = await this.request<{ sha?: string }>('POST', `/repos/${full}/git/trees`, {
      body: { base_tree: baseTree, tree },
    });
    if (!createdTree.sha) throw new GitHubApiError(422, 'GitHub did not return a tree sha');
    const commit = await this.request<{ sha?: string }>('POST', `/repos/${full}/git/commits`, {
      body: { message, tree: createdTree.sha, parents: [parent] },
    });
    if (!commit.sha) throw new GitHubApiError(422, 'GitHub did not return a commit sha');
    const refPath = `heads/${branch.split('/').map((part) => encodeURIComponent(part)).join('/')}`;
    await this.request('PATCH', `/repos/${full}/git/refs/${refPath}`, { body: { sha: commit.sha } });
    return {
      commitSha: commit.sha,
      url: `https://github.com/${full}/commit/${commit.sha}`,
      files,
      branch,
    };
  }
  private async resolveBranch(full: string, ref?: string): Promise<string> {
    if (ref !== undefined) {
      const clean = normalizeGitHubRef(ref);
      if (!clean) throw new GitHubApiError(400, `Invalid git ref: ${ref}`);
      return clean;
    }
    return (await this.getRepo(full)).defaultBranch;
  }
  private async branchHead(full: string, branch: string): Promise<string> {
    const refPath = `heads/${branch.split('/').map((part) => encodeURIComponent(part)).join('/')}`;
    const ref = await this.request<{ object?: { sha?: string } }>('GET', `/repos/${full}/git/refs/${refPath}`);
    const sha = ref.object?.sha;
    if (!sha) throw new GitHubApiError(404, `Branch not found: ${branch}`);
    return sha;
  }
  private async readTextAtRef(full: string, path: string, ref: string): Promise<string | null> {
    const data = await this.request<Record<string, unknown> | null>(
      'GET',
      `/repos/${full}/contents/${encodePathSegments(path)}`,
      { query: { ref }, allow404: true },
    );
    if (!data) return null;
    if (data.type === 'dir') throw new GitHubApiError(400, `Not a file: ${path}`);
    const encoding = typeof data.encoding === 'string' ? data.encoding : '';
    if (encoding === 'base64' && typeof data.content === 'string') {
      return Buffer.from(data.content.replace(/\n/g, ''), 'base64').toString('utf8');
    }
    if (encoding === 'none') {
      return this.requestRawText(`/repos/${full}/contents/${encodePathSegments(path)}`, { ref });
    }
    if (typeof data.content === 'string' && data.content.length > 0) return data.content;
    if (data.sha && typeof data.sha === 'string') {
      const blob = await this.request<{ content?: string; encoding?: string }>('GET', `/repos/${full}/git/blobs/${data.sha}`);
      if (blob.encoding === 'base64' && typeof blob.content === 'string') {
        return Buffer.from(blob.content.replace(/\n/g, ''), 'base64').toString('utf8');
      }
    }
    return '';
  }
  async mergePr(
    repo: string,
    number: number,
    options: { method?: 'merge' | 'squash' | 'rebase'; commitTitle?: string; commitMessage?: string } = {},
  ): Promise<GitHubMergeResult> {
    const full = this.requireRepo(repo);
    const raw = await this.request<Record<string, unknown>>('PUT', `/repos/${full}/pulls/${number}/merge`, {
      body: {
        merge_method: options.method ?? 'squash',
        ...(options.commitTitle ? { commit_title: options.commitTitle } : {}),
        ...(options.commitMessage ? { commit_message: options.commitMessage } : {}),
      },
    });
    return {
      merged: Boolean(raw.merged),
      sha: typeof raw.sha === 'string' ? raw.sha : undefined,
      message: typeof raw.message === 'string' ? raw.message : 'Merged',
    };
  }
  async search(
    kind: 'issues' | 'code' | 'repos',
    query: string,
    limit = 10,
  ): Promise<GitHubSearchResult[]> {
    const perPage = Math.max(1, Math.min(20, Math.floor(limit)));
    const endpoint =
      kind === 'issues' ? '/search/issues' : kind === 'code' ? '/search/code' : '/search/repositories';
    const res = await this.request<{ items?: Record<string, unknown>[] }>('GET', endpoint, {
      query: { q: query, per_page: perPage },
    });
    const items = res.items ?? [];
    return items.slice(0, perPage).map((item) => {
      if (kind === 'issues') {
        const repoUrl = typeof item.repository_url === 'string' ? item.repository_url : '';
        const repoName = repoUrl.split('/repos/')[1] ?? '';
        return {
          title: `${repoName}#${String(item.number ?? '')} ${String(item.title ?? '')}`.trim(),
          url: String(item.html_url ?? ''),
          subtitle: String(item.state ?? ''),
        };
      }
      if (kind === 'code') {
        const repoObj = item.repository as { full_name?: string } | undefined;
        return {
          title: `${repoObj?.full_name ?? ''}:${String(item.path ?? '')}`,
          url: String(item.html_url ?? ''),
        };
      }
      return {
        title: String(item.full_name ?? ''),
        url: String(item.html_url ?? ''),
        subtitle: typeof item.description === 'string' ? item.description : undefined,
      };
    });
  }
  private mapIssue(raw: Record<string, unknown>): GitHubIssueSummary {
    const labels = Array.isArray(raw.labels)
      ? raw.labels
          .map((l) => (typeof l === 'string' ? l : (l as { name?: string })?.name))
          .filter((s): s is string => typeof s === 'string')
      : [];
    const assignees = Array.isArray(raw.assignees)
      ? raw.assignees
          .map((a) => (a as { login?: string })?.login)
          .filter((s): s is string => typeof s === 'string')
      : [];
    return {
      number: Number(raw.number ?? 0),
      title: String(raw.title ?? ''),
      state: String(raw.state ?? ''),
      author: String((raw.user as { login?: string } | null)?.login ?? 'unknown'),
      labels,
      assignees,
      body: typeof raw.body === 'string' ? raw.body : '',
      comments: typeof raw.comments === 'number' ? raw.comments : 0,
      url: String(raw.html_url ?? ''),
      ...(raw.pull_request ? { isPullRequest: true } : {}),
    };
  }
  private mapPr(raw: Record<string, unknown>): GitHubPrSummary {
    const head = raw.head as { ref?: string; label?: string } | undefined;
    const base = raw.base as { ref?: string } | undefined;
    return {
      number: Number(raw.number ?? 0),
      title: String(raw.title ?? ''),
      state: String(raw.state ?? ''),
      draft: Boolean(raw.draft),
      merged: Boolean(raw.merged || raw.merged_at),
      author: String((raw.user as { login?: string } | null)?.login ?? 'unknown'),
      head: head?.label ?? head?.ref ?? '',
      base: base?.ref ?? '',
      body: typeof raw.body === 'string' ? raw.body : '',
      additions: typeof raw.additions === 'number' ? raw.additions : undefined,
      deletions: typeof raw.deletions === 'number' ? raw.deletions : undefined,
      changedFiles: typeof raw.changed_files === 'number' ? raw.changed_files : undefined,
      mergeable: typeof raw.mergeable === 'boolean' || raw.mergeable === null ? raw.mergeable : undefined,
      url: String(raw.html_url ?? ''),
    };
  }
}
