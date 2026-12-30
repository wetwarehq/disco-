import type { Fetch } from '../context/github.js';
import { applyFilePatch, parseUnifiedDiff } from './unified-diff.js';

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

export interface GitHubApplyPatchResult {
  sha: string;
  url: string;
  files: { path: string; kind: 'modify' | 'add' | 'delete' }[];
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
  if (/[\s~^:?*[\]\\]/.test(trimmed) || trimmed.includes('..') || trimmed.includes('@{')) return null;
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
      const m = /^\/[^/]+\/[^/]+\/(?:issues|pull)\/([1-9]\d*)(?:\/|$)/.exec(url.pathname);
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
    options: { keepBom?: boolean } = {},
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
    if (options.keepBom) {
      return new TextDecoder('utf-8', { ignoreBOM: true }).decode(await res.arrayBuffer());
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
      url: res.commit?.html_url ?? `https://github.com/${full}`,
    };
  }

  async markReady(repo: string, number: number): Promise<GitHubPrSummary> {
    const full = this.requireRepo(repo);
    const pull = await this.request<Record<string, unknown>>('GET', `/repos/${full}/pulls/${number}`);
    if (!pull.draft) return this.getPr(full, number);
    const nodeId = typeof pull.node_id === 'string' ? pull.node_id : '';
    if (!nodeId) throw new GitHubApiError(422, `Pull request #${number} has no node_id`);
    const response = await this.request<{ errors?: { message?: string }[] }>('POST', '/graphql', {
      body: {
        query:
          'mutation($id: ID!) { markPullRequestReadyForReview(input: {pullRequestId: $id}) { pullRequest { number isDraft } } }',
        variables: { id: nodeId },
      },
    });
    if (Array.isArray(response?.errors) && response.errors.length > 0) {
      const messages = response.errors
        .map((error) => (typeof error?.message === 'string' ? error.message : 'Unknown GraphQL error'))
        .join('; ');
      throw new GitHubApiError(422, messages);
    }
    return this.getPr(full, number);
  }

  async applyPatch(
    repo: string,
    branch: string,
    patch: string,
    message: string,
  ): Promise<GitHubApplyPatchResult> {
    const full = this.requireRepo(repo);
    const cleanBranch = normalizeGitHubRef(branch);
    if (!cleanBranch || /^[a-f\d]{40}$/i.test(cleanBranch)) {
      throw new GitHubApiError(400, 'Invalid branch: expected a branch name, not a commit SHA');
    }
    if (typeof message !== 'string' || !message.trim()) {
      throw new GitHubApiError(400, 'Commit message is required');
    }
    if (patch.length > 1_000_000) throw new GitHubApiError(400, 'Patch exceeds 1,000,000 characters');

    let filePatches: ReturnType<typeof parseUnifiedDiff>;
    try {
      filePatches = parseUnifiedDiff(patch);
    } catch (error) {
      throw new GitHubApiError(422, error instanceof Error ? error.message : 'Invalid unified diff');
    }
    if (filePatches.length > 20) throw new GitHubApiError(400, 'Patch may contain at most 20 files');
    for (const filePatch of filePatches) {
      const normalized = normalizeGitHubPath(filePatch.path);
      if (!normalized) throw new GitHubApiError(400, `Invalid file path: ${filePatch.path}`);
      filePatch.path = normalized;
    }

    const refData = await this.request<{ object?: { sha?: string } }>(
      'GET',
      `/repos/${full}/git/ref/heads/${encodePathSegments(cleanBranch)}`,
    );
    const head = refData.object?.sha;
    if (!head) throw new GitHubApiError(404, `Branch not found: ${cleanBranch}`);
    const commit = await this.request<{ tree?: { sha?: string } }>(
      'GET',
      `/repos/${full}/git/commits/${encodeURIComponent(head)}`,
    );
    const baseTree = commit.tree?.sha;
    if (!baseTree) throw new GitHubApiError(422, 'Branch head has no tree');

    const prepared: {
      path: string;
      kind: 'modify' | 'add' | 'delete';
      mode: '100644' | '100755';
      content: string | null;
    }[] = [];
    for (const filePatch of filePatches) {
      const existing = await this.findTreeEntry(full, baseTree, filePatch.path);
      if (filePatch.kind === 'add' && existing) {
        throw new GitHubApiError(422, `file already exists: ${filePatch.path}`);
      }
      if (filePatch.kind !== 'add' && !existing) {
        throw new GitHubApiError(404, `File not found: ${filePatch.path}`);
      }
      if (existing?.mode === '120000') {
        throw new GitHubApiError(422, `symlinks are not supported: ${filePatch.path}`);
      }
      if (existing?.mode === '160000' || existing?.type === 'commit') {
        throw new GitHubApiError(422, `submodules are not supported: ${filePatch.path}`);
      }
      let original: string | null = null;
      if (filePatch.kind !== 'add') {
        try {
          original = await this.requestRawText(
          `/repos/${full}/contents/${encodePathSegments(filePatch.path)}`,
          { ref: head },
          { keepBom: true },
        );
        } catch (error) {
          if (error instanceof GitHubApiError && error.status === 404) {
            throw new GitHubApiError(404, `File not found: ${filePatch.path}`);
          }
          throw error;
        }
      }
      let content: string | null;
      try {
        content = applyFilePatch(original, filePatch);
      } catch (error) {
        throw new GitHubApiError(422, error instanceof Error ? error.message : `Patch does not apply: ${filePatch.path}`);
      }
      prepared.push({
        path: filePatch.path,
        kind: filePatch.kind,
        mode: filePatch.newMode ?? (existing?.mode === '100755' ? '100755' : '100644'),
        content,
      });
    }

    const entries = [];
    for (const file of prepared) {
      if (file.kind === 'delete') {
        entries.push({ path: file.path, mode: file.mode, type: 'blob', sha: null });
      } else {
        const blob = await this.request<{ sha?: string }>('POST', `/repos/${full}/git/blobs`, {
          body: { content: file.content ?? '', encoding: 'utf-8' },
        });
        if (!blob.sha) throw new GitHubApiError(422, `GitHub did not return a blob SHA for ${file.path}`);
        entries.push({ path: file.path, mode: file.mode, type: 'blob', sha: blob.sha });
      }
    }
    const tree = await this.request<{ sha?: string }>('POST', `/repos/${full}/git/trees`, {
      body: { base_tree: baseTree, tree: entries },
    });
    if (!tree.sha) throw new GitHubApiError(422, 'GitHub did not return a tree SHA');
    const newCommit = await this.request<{ sha?: string; html_url?: string }>('POST', `/repos/${full}/git/commits`, {
      body: { message: message.trim(), tree: tree.sha, parents: [head] },
    });
    if (!newCommit.sha) throw new GitHubApiError(422, 'GitHub did not return a commit SHA');
    await this.request('PATCH', `/repos/${full}/git/refs/heads/${encodePathSegments(cleanBranch)}`, {
      body: { sha: newCommit.sha, force: false },
    });
    return {
      sha: newCommit.sha,
      url: newCommit.html_url ?? `https://github.com/${full}/commit/${newCommit.sha}`,
      files: prepared.map(({ path, kind }) => ({ path, kind })),
    };
  }

  private async findTreeEntry(
    repo: string,
    rootTree: string,
    path: string,
  ): Promise<{ mode: string; type: string } | null> {
    const segments = path.split('/');
    let treeSha = rootTree;
    for (let index = 0; index < segments.length; index += 1) {
      const tree = await this.request<{ tree?: { path?: string; mode?: string; type?: string; sha?: string }[] }>(
        'GET',
        `/repos/${repo}/git/trees/${encodeURIComponent(treeSha)}`,
      );
      const entry = tree.tree?.find((item) => item.path === segments[index]);
      if (!entry) return null;
      if (index === segments.length - 1) {
        return { mode: entry.mode ?? '', type: entry.type ?? '' };
      }
      if (entry.type !== 'tree' || !entry.sha) return null;
      treeSha = entry.sha;
    }
    return null;
  }

  async listBranches(repo: string, limit = 15): Promise<GitHubBranchSummary[]> {
    const full = this.requireRepo(repo);
    const perPage = Math.max(1, Math.min(30, Math.floor(limit)));
    const items = await this.request<Record<string, unknown>[]>('GET', `/repos/${full}/branches`, {
      query: { per_page: perPage },
    });
    return items.slice(0, perPage).map((b) => ({
      name: String(b.name ?? ''),
      sha: String((b.commit as { sha?: string } | undefined)?.sha ?? '').slice(0, 7),
      protected: Boolean(b.protected),
    }));
  }

  async createBranch(repo: string, branch: string, from?: string): Promise<{ branch: string; sha: string; url: string }> {
    const full = this.requireRepo(repo);
    const cleanBranch = normalizeGitHubRef(branch);
    if (!cleanBranch) throw new GitHubApiError(400, `Invalid branch name: ${branch}`);
    let baseRef = from !== undefined ? normalizeGitHubRef(from) : null;
    if (from !== undefined && !baseRef) throw new GitHubApiError(400, `Invalid base branch: ${from}`);
    if (!baseRef) {
      const repoInfo = await this.getRepo(full);
      baseRef = repoInfo.defaultBranch;
    }
    const refData = await this.request<{ object?: { sha?: string } }>(
      'GET',
      `/repos/${full}/git/ref/heads/${encodePathSegments(baseRef)}`,
    );
    const sha = refData.object?.sha;
    if (!sha) throw new GitHubApiError(404, `Base branch not found: ${baseRef}`);
    await this.request('POST', `/repos/${full}/git/refs`, {
      body: { ref: `refs/heads/${cleanBranch}`, sha },
    });
    return {
      branch: cleanBranch,
      sha,
      url: `https://github.com/${full}/tree/${encodeURIComponent(cleanBranch)}`,
    };
  }

  async listCommits(repo: string, ref?: string, limit = 10): Promise<GitHubCommitSummary[]> {
    const full = this.requireRepo(repo);
    const cleanRef = ref !== undefined ? normalizeGitHubRef(ref) : undefined;
    if (ref !== undefined && !cleanRef) throw new GitHubApiError(400, `Invalid git ref: ${ref}`);
    const perPage = Math.max(1, Math.min(20, Math.floor(limit)));
    const items = await this.request<Record<string, unknown>[]>('GET', `/repos/${full}/commits`, {
      query: { ...(cleanRef ? { sha: cleanRef } : {}), per_page: perPage },
    });
    return items.slice(0, perPage).map((c) => {
      const commit = (c.commit ?? {}) as { message?: string; author?: { name?: string; date?: string } };
      const author = (c.author as { login?: string } | null)?.login ?? commit.author?.name ?? 'unknown';
      return {
        sha: String(c.sha ?? '').slice(0, 7),
        message: (commit.message ?? '').split('\n')[0] ?? '',
        author,
        date: commit.author?.date,
        url: String(c.html_url ?? ''),
      };
    });
  }

  async listIssues(
    repo: string,
    options: { state?: 'open' | 'closed' | 'all'; labels?: string[]; limit?: number } = {},
  ): Promise<GitHubIssueSummary[]> {
    const full = this.requireRepo(repo);
    const limit = Math.max(1, Math.min(20, Math.floor(options.limit ?? 10)));
    const perPage = 100;
    const maxPages = 5;
    const issues: GitHubIssueSummary[] = [];
    for (let page = 1; page <= maxPages && issues.length < limit; page += 1) {
      const items = await this.request<Record<string, unknown>[]>('GET', `/repos/${full}/issues`, {
        query: {
          state: options.state ?? 'open',
          ...(options.labels?.length ? { labels: options.labels.join(',') } : {}),
          per_page: perPage,
          page,
        },
      });
      for (const item of items) {
        if (item.pull_request) continue;
        issues.push(this.mapIssue(item));
        if (issues.length >= limit) break;
      }
      if (items.length < perPage) break;
    }
    return issues;
  }

  async getIssue(
    repo: string,
    number: number,
  ): Promise<{ issue: GitHubIssueSummary; comments: GitHubCommentSummary[] }> {
    const full = this.requireRepo(repo);
    const raw = await this.request<Record<string, unknown>>('GET', `/repos/${full}/issues/${number}`);
    const issue = this.mapIssue(raw);
    let rawComments: Record<string, unknown>[] = [];
    if (issue.comments > 0) {
      const perPage = 30;
      const lastPage = Math.max(1, Math.ceil(issue.comments / perPage));
      const latest = await this.request<Record<string, unknown>[]>('GET', `/repos/${full}/issues/${number}/comments`, {
        query: { per_page: perPage, page: lastPage },
      });
      if (lastPage > 1 && latest.length < 10) {
        const prev = await this.request<Record<string, unknown>[]>('GET', `/repos/${full}/issues/${number}/comments`, {
          query: { per_page: perPage, page: lastPage - 1 },
        });
        rawComments = [...prev, ...latest].slice(-10);
      } else {
        rawComments = latest.slice(-10);
      }
    }
    return {
      issue,
      comments: rawComments.map((c) => ({
        id: Number(c.id ?? 0),
        author: String((c.user as { login?: string } | null)?.login ?? 'unknown'),
        body: typeof c.body === 'string' ? c.body : '',
        createdAt: typeof c.created_at === 'string' ? c.created_at : undefined,
        url: String(c.html_url ?? ''),
      })),
    };
  }

  async createIssue(
    repo: string,
    input: { title: string; body?: string; labels?: string[]; assignees?: string[] },
  ): Promise<GitHubIssueSummary> {
    const full = this.requireRepo(repo);
    const raw = await this.request<Record<string, unknown>>('POST', `/repos/${full}/issues`, {
      body: {
        title: input.title,
        ...(input.body !== undefined ? { body: input.body } : {}),
        ...(input.labels?.length ? { labels: input.labels } : {}),
        ...(input.assignees?.length ? { assignees: input.assignees } : {}),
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
