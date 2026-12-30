import {
  GitHubApiError,
  normalizeGitHubPath,
  normalizeGitHubRef,
  normalizeGitHubRepo,
  resolveGitHubNumber,
  type GitHubClient,
} from './github.js';

export type GitHubDirective =
  | { op: 'repo'; repo: string }
  | { op: 'repos'; owner?: string; limit?: number }
  | { op: 'read-file'; repo: string; path: string; ref?: string; offset?: number; limit?: number }
  | { op: 'write-file'; repo: string; path: string; content: string; message: string; branch?: string; sha?: string }
  | { op: 'delete-file'; repo: string; path: string; message: string; branch?: string; sha?: string }
  | { op: 'branches'; repo: string; limit?: number }
  | { op: 'create-branch'; repo: string; branch: string; from?: string }
  | { op: 'commits'; repo: string; ref?: string; limit?: number }
  | { op: 'issues'; repo: string; state?: 'open' | 'closed' | 'all'; labels?: string[]; limit?: number }
  | { op: 'issue'; repo: string; number: number }
  | { op: 'create-issue'; repo: string; title: string; body?: string; labels?: string[]; assignees?: string[] }
  | {
      op: 'update-issue';
      repo: string;
      number: number;
      title?: string;
      body?: string;
      state?: 'open' | 'closed';
      stateReason?: 'completed' | 'not_planned' | 'reopened';
      labels?: string[];
      assignees?: string[];
    }
  | { op: 'comment'; repo: string; number: number; body: string }
  | { op: 'prs'; repo: string; state?: 'open' | 'closed' | 'all'; limit?: number }
  | { op: 'pr'; repo: string; number: number }
  | { op: 'create-pr'; repo: string; title: string; head: string; base?: string; body?: string; draft?: boolean }
  | {
      op: 'update-pr';
      repo: string;
      number: number;
      title?: string;
      body?: string;
      state?: 'open' | 'closed';
      base?: string;
    }
  | { op: 'review-pr'; repo: string; number: number; event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'; body?: string }
  | {
      op: 'merge-pr';
      repo: string;
      number: number;
      method?: 'merge' | 'squash' | 'rebase';
      commitTitle?: string;
      commitMessage?: string;
    }
  | { op: 'mark-ready'; repo: string; number: number }
  | { op: 'apply-patch'; repo: string; ref: string; patch: string; message: string }
  | { op: 'search'; kind: 'issues' | 'code' | 'repos'; query: string; limit?: number };

export const MAX_GITHUB_DIRECTIVES = 5;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value
    .map((v) => (typeof v === 'string' ? v.trim() : ''))
    .filter((v) => v.length > 0);
  return items.length === value.length ? items : undefined;
}

function asLimit(value: unknown, max = 20): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) return undefined;
  return value;
}

function resolveRepo(raw: Record<string, unknown>): string | null {
  const candidate = raw.repo ?? raw.repository ?? raw.url ?? raw.issue ?? raw.pr;
  if (typeof candidate !== 'string') return null;
  return normalizeGitHubRepo(candidate);
}

function resolveNumber(raw: Record<string, unknown>): number | null {
  return resolveGitHubNumber(raw.number ?? raw.issue ?? raw.pr ?? raw.url);
}

function parseStateFilter(value: unknown): 'open' | 'closed' | 'all' | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') return undefined;
  const v = value.trim().toLowerCase();
  if (v === 'open' || v === 'closed' || v === 'all') return v;
  return undefined;
}

function parseOpenClosed(value: unknown): 'open' | 'closed' | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') return undefined;
  const v = value.trim().toLowerCase();
  if (v === 'open' || v === 'closed') return v;
  return undefined;
}

function parseSingleDirective(raw: unknown): GitHubDirective | null {
  if (!isRecord(raw) || typeof raw.op !== 'string') return null;
  const op = raw.op.trim().toLowerCase().replace(/_/g, '-');

  if (op === 'repo' || op === 'get-repo') {
    const repo = resolveRepo(raw);
    if (!repo) return null;
    return { op: 'repo', repo };
  }

  if (op === 'repos' || op === 'list-repos') {
    const owner = asNonEmptyString(raw.owner ?? raw.org ?? raw.user);
    const limit = asLimit(raw.limit);
    return { op: 'repos', ...(owner ? { owner } : {}), ...(limit ? { limit } : {}) };
  }

  if (op === 'read-file' || op === 'read' || op === 'get-file' || op === 'ls' || op === 'list-files') {
    const repo = resolveRepo(raw);
    if (!repo) return null;
    const rawPath = typeof raw.path === 'string' ? raw.path : '';
    const path = normalizeGitHubPath(rawPath);
    if (path === null) return null;
    const rawRef = asNonEmptyString(raw.ref ?? raw.branch);
    const ref = rawRef !== undefined ? normalizeGitHubRef(rawRef) : undefined;
    if (rawRef !== undefined && !ref) return null;
    const offset = raw.offset === undefined ? 1 : asLimit(raw.offset, Number.MAX_SAFE_INTEGER);
    const limit = raw.limit === undefined ? 250 : asLimit(raw.limit, 500);
    if (offset === undefined || limit === undefined) return null;
    return { op: 'read-file', repo, path, ...(ref ? { ref } : {}), offset, limit };
  }

  if (op === 'write-file' || op === 'write' || op === 'put-file' || op === 'update-file' || op === 'create-file') {
    const repo = resolveRepo(raw);
    const path = typeof raw.path === 'string' ? normalizeGitHubPath(raw.path) : null;
    const content = typeof raw.content === 'string' ? raw.content : undefined;
    const message = asNonEmptyString(raw.message ?? raw.commitMessage);
    if (!repo || !path || content === undefined || !message) return null;
    const rawBranch = asNonEmptyString(raw.branch ?? raw.ref);
    const branch = rawBranch !== undefined ? normalizeGitHubRef(rawBranch) : undefined;
    if (rawBranch !== undefined && !branch) return null;
    const sha = asNonEmptyString(raw.sha);
    return {
      op: 'write-file',
      repo,
      path,
      content,
      message,
      ...(branch ? { branch } : {}),
      ...(sha ? { sha } : {}),
    };
  }

  if (op === 'delete-file' || op === 'rm') {
    const repo = resolveRepo(raw);
    const path = typeof raw.path === 'string' ? normalizeGitHubPath(raw.path) : null;
    const message = asNonEmptyString(raw.message ?? raw.commitMessage);
    if (!repo || !path || !message) return null;
    const rawBranch = asNonEmptyString(raw.branch ?? raw.ref);
    const branch = rawBranch !== undefined ? normalizeGitHubRef(rawBranch) : undefined;
    if (rawBranch !== undefined && !branch) return null;
    const sha = asNonEmptyString(raw.sha);
    return {
      op: 'delete-file',
      repo,
      path,
      message,
      ...(branch ? { branch } : {}),
      ...(sha ? { sha } : {}),
    };
  }

  if (op === 'branches' || op === 'list-branches') {
    const repo = resolveRepo(raw);
    if (!repo) return null;
    const limit = asLimit(raw.limit, 30);
    return { op: 'branches', repo, ...(limit ? { limit } : {}) };
  }

  if (op === 'create-branch' || op === 'branch') {
    const repo = resolveRepo(raw);
    const rawBranch = asNonEmptyString(raw.branch ?? raw.name);
    const branch = rawBranch ? normalizeGitHubRef(rawBranch) : null;
    if (!repo || !branch) return null;
    const rawFrom = asNonEmptyString(raw.from ?? raw.base);
    const from = rawFrom !== undefined ? normalizeGitHubRef(rawFrom) : undefined;
    if (rawFrom !== undefined && !from) return null;
    return { op: 'create-branch', repo, branch, ...(from ? { from } : {}) };
  }

  if (op === 'commits' || op === 'list-commits') {
    const repo = resolveRepo(raw);
    if (!repo) return null;
    const rawRef = asNonEmptyString(raw.ref ?? raw.branch ?? raw.sha);
    const ref = rawRef !== undefined ? normalizeGitHubRef(rawRef) : undefined;
    if (rawRef !== undefined && !ref) return null;
    const limit = asLimit(raw.limit);
    return { op: 'commits', repo, ...(ref ? { ref } : {}), ...(limit ? { limit } : {}) };
  }

  if (op === 'issues' || op === 'list-issues') {
    const repo = resolveRepo(raw);
    if (!repo) return null;
    const state = parseStateFilter(raw.state);
    if (raw.state !== undefined && !state) return null;
    const labels = raw.labels !== undefined ? asStringArray(raw.labels) : undefined;
    if (raw.labels !== undefined && !labels) return null;
    const limit = asLimit(raw.limit);
    return {
      op: 'issues',
      repo,
      ...(state ? { state } : {}),
      ...(labels ? { labels } : {}),
      ...(limit ? { limit } : {}),
    };
  }

  if (op === 'issue' || op === 'get-issue' || op === 'view-issue') {
    const repo = resolveRepo(raw);
    const number = resolveNumber(raw);
    if (!repo || !number) return null;
    return { op: 'issue', repo, number };
  }

  if (op === 'create-issue' || op === 'open-issue') {
    const repo = resolveRepo(raw);
    const title = asNonEmptyString(raw.title);
    if (!repo || !title) return null;
    const body = typeof raw.body === 'string' ? raw.body : undefined;
    const labels = raw.labels !== undefined ? asStringArray(raw.labels) : undefined;
    if (raw.labels !== undefined && !labels) return null;
    const assignees = raw.assignees !== undefined ? asStringArray(raw.assignees) : undefined;
    if (raw.assignees !== undefined && !assignees) return null;
    return {
      op: 'create-issue',
      repo,
      title,
      ...(body !== undefined ? { body } : {}),
      ...(labels ? { labels } : {}),
      ...(assignees ? { assignees } : {}),
    };
  }

  if (op === 'update-issue' || op === 'close-issue' || op === 'reopen-issue') {
    const repo = resolveRepo(raw);
    const number = resolveNumber(raw);
    if (!repo || !number) return null;
    const title = raw.title !== undefined ? asNonEmptyString(raw.title) : undefined;
    if (raw.title !== undefined && !title) return null;
    const body = typeof raw.body === 'string' ? raw.body : undefined;
    const state =
      op === 'close-issue'
        ? 'closed'
        : op === 'reopen-issue'
          ? 'open'
          : parseOpenClosed(raw.state);
    if (op === 'update-issue' && raw.state !== undefined && !state) return null;
    const rawReason = asNonEmptyString(raw.stateReason ?? raw.state_reason);
    const stateReason =
      rawReason === 'completed' || rawReason === 'not_planned' || rawReason === 'reopened' ? rawReason : undefined;
    if (rawReason !== undefined && !stateReason) return null;
    const labels = raw.labels !== undefined ? asStringArray(raw.labels) : undefined;
    if (raw.labels !== undefined && !labels) return null;
    const assignees = raw.assignees !== undefined ? asStringArray(raw.assignees) : undefined;
    if (raw.assignees !== undefined && !assignees) return null;
    if (
      title === undefined &&
      body === undefined &&
      state === undefined &&
      stateReason === undefined &&
      labels === undefined &&
      assignees === undefined
    ) {
      return null;
    }
    return {
      op: 'update-issue',
      repo,
      number,
      ...(title !== undefined ? { title } : {}),
      ...(body !== undefined ? { body } : {}),
      ...(state !== undefined ? { state } : {}),
      ...(stateReason !== undefined ? { stateReason } : {}),
      ...(labels !== undefined ? { labels } : {}),
      ...(assignees !== undefined ? { assignees } : {}),
    };
  }

  if (op === 'comment' || op === 'comment-issue' || op === 'comment-pr') {
    const repo = resolveRepo(raw);
    const number = resolveNumber(raw);
    const body = asNonEmptyString(raw.body ?? raw.text);
    if (!repo || !number || !body) return null;
    return { op: 'comment', repo, number, body };
  }

  if (op === 'prs' || op === 'list-prs' || op === 'pulls') {
    const repo = resolveRepo(raw);
    if (!repo) return null;
    const state = parseStateFilter(raw.state);
    if (raw.state !== undefined && !state) return null;
    const limit = asLimit(raw.limit);
    return { op: 'prs', repo, ...(state ? { state } : {}), ...(limit ? { limit } : {}) };
  }

  if (op === 'pr' || op === 'get-pr' || op === 'view-pr') {
    const repo = resolveRepo(raw);
    const number = resolveNumber(raw);
    if (!repo || !number) return null;
    return { op: 'pr', repo, number };
  }

  if (op === 'create-pr' || op === 'open-pr') {
    const repo = resolveRepo(raw);
    const title = asNonEmptyString(raw.title);
    const head = asNonEmptyString(raw.head ?? raw.branch);
    if (!repo || !title || !head) return null;
    const rawBase = asNonEmptyString(raw.base);
    const base = rawBase !== undefined ? normalizeGitHubRef(rawBase) : undefined;
    if (rawBase !== undefined && !base) return null;
    const body = typeof raw.body === 'string' ? raw.body : undefined;
    const draft = typeof raw.draft === 'boolean' ? raw.draft : undefined;
    return {
      op: 'create-pr',
      repo,
      title,
      head,
      ...(base ? { base } : {}),
      ...(body !== undefined ? { body } : {}),
      ...(draft !== undefined ? { draft } : {}),
    };
  }

  if (op === 'update-pr' || op === 'close-pr' || op === 'reopen-pr') {
    const repo = resolveRepo(raw);
    const number = resolveNumber(raw);
    if (!repo || !number) return null;
    const title = raw.title !== undefined ? asNonEmptyString(raw.title) : undefined;
    if (raw.title !== undefined && !title) return null;
    const body = typeof raw.body === 'string' ? raw.body : undefined;
    const state =
      op === 'close-pr'
        ? 'closed'
        : op === 'reopen-pr'
          ? 'open'
          : parseOpenClosed(raw.state);
    if (op === 'update-pr' && raw.state !== undefined && !state) return null;
    const rawBase = asNonEmptyString(raw.base);
    const base = rawBase !== undefined ? normalizeGitHubRef(rawBase) : undefined;
    if (rawBase !== undefined && !base) return null;
    if (title === undefined && body === undefined && state === undefined && base === undefined) return null;
    return {
      op: 'update-pr',
      repo,
      number,
      ...(title !== undefined ? { title } : {}),
      ...(body !== undefined ? { body } : {}),
      ...(state !== undefined ? { state } : {}),
      ...(base ? { base } : {}),
    };
  }

  if (op === 'review-pr' || op === 'review') {
    const repo = resolveRepo(raw);
    const number = resolveNumber(raw);
    const rawEvent = asNonEmptyString(raw.event ?? raw.action)?.toUpperCase().replace(/-/g, '_');
    const event =
      rawEvent === 'APPROVE' || rawEvent === 'REQUEST_CHANGES' || rawEvent === 'COMMENT' ? rawEvent : null;
    if (!repo || !number || !event) return null;
    const body = asNonEmptyString(raw.body ?? raw.text);
    if ((event === 'REQUEST_CHANGES' || event === 'COMMENT') && !body) return null;
    return { op: 'review-pr', repo, number, event, ...(body ? { body } : {}) };
  }

  if (op === 'mark-ready' || op === 'ready' || op === 'ready-for-review') {
    const repo = resolveRepo(raw);
    const number = resolveNumber(raw);
    if (!repo || !number) return null;
    return { op: 'mark-ready', repo, number };
  }

  if (op === 'apply-patch' || op === 'patch') {
    const repo = resolveRepo(raw);
    const rawRef = asNonEmptyString(raw.ref ?? raw.branch);
    const ref = rawRef ? normalizeGitHubRef(rawRef) : null;
    const patch = typeof raw.patch === 'string' ? raw.patch : undefined;
    const message = asNonEmptyString(raw.message ?? raw.commitMessage);
    if (!repo || !ref || patch === undefined || !message) return null;
    return { op: 'apply-patch', repo, ref, patch, message };
  }

  if (op === 'merge-pr' || op === 'merge') {
    const repo = resolveRepo(raw);
    const number = resolveNumber(raw);
    if (!repo || !number) return null;
    const rawMethod = asNonEmptyString(raw.method ?? raw.mergeMethod ?? raw.merge_method)?.toLowerCase();
    const method =
      rawMethod === 'merge' || rawMethod === 'squash' || rawMethod === 'rebase' ? rawMethod : undefined;
    if (rawMethod !== undefined && !method) return null;
    const commitTitle = asNonEmptyString(raw.commitTitle ?? raw.commit_title);
    const commitMessage = asNonEmptyString(raw.commitMessage ?? raw.commit_message);
    return {
      op: 'merge-pr',
      repo,
      number,
      ...(method ? { method } : {}),
      ...(commitTitle ? { commitTitle } : {}),
      ...(commitMessage ? { commitMessage } : {}),
    };
  }

  if (op === 'search') {
    const query = asNonEmptyString(raw.query ?? raw.q);
    if (!query) return null;
    const rawKind = asNonEmptyString(raw.kind ?? raw.type)?.toLowerCase() ?? 'issues';
    const kind =
      rawKind === 'issues' || rawKind === 'prs' || rawKind === 'pulls'
        ? 'issues'
        : rawKind === 'code'
          ? 'code'
          : rawKind === 'repos' || rawKind === 'repositories'
            ? 'repos'
            : null;
    if (!kind) return null;
    const limit = asLimit(raw.limit);
    return { op: 'search', kind, query, ...(limit ? { limit } : {}) };
  }

  return null;
}

export function formatGitHubTurnContext(repos?: string[]): string {
  const repoNote = repos?.length ? ` Configured fleet repos: ${repos.join(', ')}.` : '';
  return [
    '# GitHub (full read-write)',
    `GitHub is connected on this fleet (full read-write: repos, files, branches, commits, issues, comments, pull requests, reviews, merges, and search) — never say you do not have GitHub read or write access.${repoNote}`,
    `When the user asks you to read or write on GitHub, end your reply with one or more fenced \`github\` JSON blocks (max ${MAX_GITHUB_DIRECTIVES} per turn) and the host will execute them on GitHub and append the live results/links:`,
    '```github',
    '{"op":"create-issue","repo":"wetwarehq/disco-","title":"Fix bug","body":"Details..."}',
    '```',
    'Supported ops:',
    '- `{"op":"repo","repo":"owner/name"}` / `{"op":"repos","owner":"optional-org-or-user","limit":10}`',
    '- `{"op":"read-file","repo":"owner/name","path":"README.md","ref":"optional-branch","offset":1,"limit":250}` (1-based `offset`, `limit` 1–500; empty `path` lists repo root)',
    '- `{"op":"write-file","repo":"owner/name","path":"path/to/file","content":"...","message":"commit msg","branch":"optional"}`',
    '- `{"op":"delete-file","repo":"owner/name","path":"path/to/file","message":"commit msg","branch":"optional"}`',
    '- `{"op":"branches","repo":"owner/name","limit":15}` / `{"op":"create-branch","repo":"owner/name","branch":"new-branch","from":"optional-base"}`',
    '- `{"op":"commits","repo":"owner/name","ref":"optional-branch","limit":10}`',
    '- `{"op":"issues","repo":"owner/name","state":"open","labels":["bug"],"limit":10}` / `{"op":"issue","repo":"owner/name","number":42}`',
    '- `{"op":"create-issue","repo":"owner/name","title":"...","body":"...","labels":["..."],"assignees":["..."]}`',
    '- `{"op":"update-issue","repo":"owner/name","number":42,"state":"closed","stateReason":"completed","title":"...","body":"...","labels":["..."]}`',
    '- `{"op":"comment","repo":"owner/name","number":42,"body":"Markdown comment"}` (works on issues and PRs)',
    '- `{"op":"prs","repo":"owner/name","state":"open","limit":10}` / `{"op":"pr","repo":"owner/name","number":106}`',
    '- `{"op":"create-pr","repo":"owner/name","title":"...","head":"branch","base":"main","body":"...","draft":false}`',
    '- `{"op":"update-pr","repo":"owner/name","number":106,"title":"...","body":"...","state":"closed","base":"main"}`',
    '- `{"op":"review-pr","repo":"owner/name","number":106,"event":"APPROVE|REQUEST_CHANGES|COMMENT","body":"..."}`',
    '- `{"op":"mark-ready","repo":"owner/name","number":106}` (draft PRs must be marked ready before `merge-pr`)',
    '- `{"op":"apply-patch","repo":"owner/name","ref":"branch","patch":"--- a/file\\n+++ b/file\\n@@ ...","message":"Update file"}` (atomic unified diff in a JSON string; use this to edit large files)',
    '- `{"op":"merge-pr","repo":"owner/name","number":106,"method":"squash|merge|rebase"}`',
    '- `{"op":"search","kind":"issues|code|repos","query":"...","limit":10}`',
  ].join('\n');
}

export function parseGitHubDirectives(text: string): {
  visible: string;
  directives: GitHubDirective[];
  malformed: number;
} {
  const directives: GitHubDirective[] = [];
  let matched = false;
  let malformed = 0;
  const lines = text.split(/\r?\n/);
  const kept: string[] = [];
  let outerFence: { char: '`' | '~'; length: number } | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (outerFence) {
      kept.push(line);
      const closeMatch = new RegExp(`^[ \\t]{0,3}${outerFence.char}{${outerFence.length},}[ \\t]*$`).exec(line);
      if (closeMatch) outerFence = null;
      continue;
    }

    const ghOpen = /^[ \t]{0,3}```github[ \t]*$/.exec(line);
    if (ghOpen) {
      let closeIdx = -1;
      for (let j = i + 1; j < lines.length; j += 1) {
        if (/^[ \t]{0,3}```[ \t]*$/.test(lines[j]!)) {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx !== -1) {
        matched = true;
        const body = lines.slice(i + 1, closeIdx).join('\n');
        try {
          const parsed: unknown = JSON.parse(body.trim());
          const items = Array.isArray(parsed)
            ? parsed
            : isRecord(parsed) && Array.isArray(parsed.ops)
              ? parsed.ops
              : [parsed];
          if (items.length === 0) {
            malformed += 1;
          } else {
            for (const item of items) {
              if (directives.length >= MAX_GITHUB_DIRECTIVES) break;
              const directive = parseSingleDirective(item);
              if (directive) {
                directives.push(directive);
              } else {
                malformed += 1;
              }
            }
          }
        } catch {
          malformed += 1;
        }
        i = closeIdx;
        continue;
      }
    }

    const fenceOpen = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceOpen) {
      const marker = fenceOpen[1]!;
      const char = marker[0] as '`' | '~';
      if (char === '~' || !line.slice(fenceOpen[0].length).includes('`')) {
        outerFence = { char, length: marker.length };
      }
    }
    kept.push(line);
  }

  if (!matched) return { visible: text, directives, malformed };
  return { visible: kept.join('\n').replace(/\n{3,}/g, '\n\n').trim(), directives, malformed };
}

export async function executeGitHubDirectives(
  client: GitHubClient,
  directives: GitHubDirective[],
  options: {
    log?: (message: string, extra: object) => void;
  } = {},
): Promise<string[]> {
  const outputs: string[] = [];
  for (const d of directives) {
    try {
      if (d.op === 'repo') {
        const r = await client.getRepo(d.repo);
        outputs.push(
          `**${r.fullName}** (${r.private ? 'private' : 'public'}, default \`${r.defaultBranch}\`, ${r.openIssues} open issues, ${r.stars}★): ${r.description || 'no description'} (<${r.url}>)`,
        );
      } else if (d.op === 'repos') {
        const list = await client.listRepos(d.owner, d.limit);
        outputs.push(
          list.length
            ? list
                .map((r) => `- **${r.fullName}** (${r.private ? 'private' : 'public'}, \`${r.defaultBranch}\`) <${r.url}>`)
                .join('\n')
            : 'No GitHub repositories found.',
        );
      } else if (d.op === 'read-file') {
        const res = await client.readFile(d.repo, d.path, d.ref);
        if (res.type === 'dir') {
          const entries = res.entries ?? [];
          const listing = entries
            .map((e) => `- \`${e.path}${e.type === 'dir' ? '/' : ''}\``)
            .join('\n');
          const remaining = res.totalEntries !== undefined ? Math.max(0, res.totalEntries - entries.length) : 0;
          const note = res.truncated
            ? `\n...(${remaining > 0 ? `${remaining} more entries` : 'truncated'})`
            : '';
          outputs.push(`**${d.repo}:${res.path}** (<${res.url}>)\n${listing || '(empty)'}${note}`);
        } else {
          const content = res.content ?? '';
          const lines = content === '' ? [] : content.split('\n');
          if (content.endsWith('\n')) lines.pop();
          const total = lines.length;
          const start = d.offset ?? 1;
          const limit = d.limit ?? 250;
          if (total > 0 && start > total) {
            outputs.push(`**${d.repo}:${res.path}** offset ${start} is past the end (${total} lines) (<${res.url}>)`);
            continue;
          }
          const available = lines.slice(start - 1, Math.min(total, start - 1 + limit));
          const selected: string[] = [];
          let selectedChars = 0;
          let cut = '';
          for (const line of available) {
            const nextChars = selectedChars + (selected.length ? 1 : 0) + line.length;
            if (nextChars > 12_000) {
              if (selected.length === 0) {
                selected.push(line.slice(0, 12_000));
                cut = ` (line ${start} cut at 12,000 chars)`;
              }
              break;
            }
            selected.push(line);
            selectedChars = nextChars;
          }
          const end = start + selected.length - 1;
          const longestBacktickRun = Math.max(
            0,
            ...Array.from(selected.join('\n').matchAll(/`+/g), (match) => match[0].length),
          );
          const fence = '`'.repeat(Math.max(3, longestBacktickRun + 1));
          const more = end < total ? `\n...(more: next offset ${end + 1})` : '';
          outputs.push(
            `**${d.repo}:${res.path}** lines ${start}–${end} of ${total}${cut} (<${res.url}>)\n${fence}\n${selected.join('\n')}\n${fence}${more}`,
          );
        }
      } else if (d.op === 'write-file') {
        const res = await client.writeFile(d.repo, d.path, {
          content: d.content,
          message: d.message,
          ...(d.branch ? { branch: d.branch } : {}),
          ...(d.sha ? { sha: d.sha } : {}),
        });
        outputs.push(`Committed \`${res.path}\` on **${d.repo}** (\`${res.commitSha.slice(0, 7)}\`): <${res.url}>`);
      } else if (d.op === 'delete-file') {
        const res = await client.deleteFile(d.repo, d.path, {
          message: d.message,
          ...(d.branch ? { branch: d.branch } : {}),
          ...(d.sha ? { sha: d.sha } : {}),
        });
        outputs.push(`Deleted \`${res.path}\` on **${d.repo}** (\`${res.commitSha.slice(0, 7)}\`): <${res.url}>`);
      } else if (d.op === 'branches') {
        const list = await client.listBranches(d.repo, d.limit);
        outputs.push(
          list.length
            ? list.map((b) => `- \`${b.name}\` (\`${b.sha}\`${b.protected ? ', protected' : ''})`).join('\n')
            : `No branches found on **${d.repo}**.`,
        );
      } else if (d.op === 'create-branch') {
        const res = await client.createBranch(d.repo, d.branch, d.from);
        outputs.push(`Created branch \`${res.branch}\` on **${d.repo}** at \`${res.sha.slice(0, 7)}\`: <${res.url}>`);
      } else if (d.op === 'commits') {
        const list = await client.listCommits(d.repo, d.ref, d.limit);
        outputs.push(
          list.length
            ? list.map((c) => `- \`${c.sha}\` ${c.message} — ${c.author} (<${c.url}>)`).join('\n')
            : `No commits found on **${d.repo}**.`,
        );
      } else if (d.op === 'issues') {
        const list = await client.listIssues(d.repo, { state: d.state, labels: d.labels, limit: d.limit });
        outputs.push(
          list.length
            ? list.map((i) => `- **#${i.number}** [${i.state}] ${i.title} (<${i.url}>)`).join('\n')
            : `No matching issues on **${d.repo}**.`,
        );
      } else if (d.op === 'issue') {
        const { issue, comments } = await client.getIssue(d.repo, d.number);
        const body = issue.body.replace(/\s+/g, ' ').slice(0, 600);
        const commentLines = comments
          .slice(-3)
          .map((c) => `- **@${c.author}**: ${c.body.replace(/\s+/g, ' ').slice(0, 200)}`)
          .join('\n');
        outputs.push(
          `**${d.repo}#${issue.number}** [${issue.state}] ${issue.title} by @${issue.author} (<${issue.url}>)${body ? `\n${body}` : ''}${commentLines ? `\n${commentLines}` : ''}`,
        );
      } else if (d.op === 'create-issue') {
        const issue = await client.createIssue(d.repo, {
          title: d.title,
          ...(d.body !== undefined ? { body: d.body } : {}),
          ...(d.labels ? { labels: d.labels } : {}),
          ...(d.assignees ? { assignees: d.assignees } : {}),
        });
        outputs.push(`Created **${d.repo}#${issue.number}**: ${issue.title} (<${issue.url}>)`);
      } else if (d.op === 'update-issue') {
        const issue = await client.updateIssue(d.repo, d.number, {
          ...(d.title !== undefined ? { title: d.title } : {}),
          ...(d.body !== undefined ? { body: d.body } : {}),
          ...(d.state !== undefined ? { state: d.state } : {}),
          ...(d.stateReason !== undefined ? { stateReason: d.stateReason } : {}),
          ...(d.labels !== undefined ? { labels: d.labels } : {}),
          ...(d.assignees !== undefined ? { assignees: d.assignees } : {}),
        });
        outputs.push(`Updated **${d.repo}#${issue.number}** [${issue.state}]: ${issue.title} (<${issue.url}>)`);
      } else if (d.op === 'comment') {
        const c = await client.comment(d.repo, d.number, d.body);
        outputs.push(`Commented on **${d.repo}#${d.number}**: <${c.url}>`);
      } else if (d.op === 'prs') {
        const list = await client.listPrs(d.repo, { state: d.state, limit: d.limit });
        outputs.push(
          list.length
            ? list
                .map((p) => `- **#${p.number}** [${p.merged ? 'merged' : p.draft ? 'draft' : p.state}] ${p.title} (\`${p.head}\` → \`${p.base}\`) <${p.url}>`)
                .join('\n')
            : `No matching PRs on **${d.repo}**.`,
        );
      } else if (d.op === 'pr') {
        const p = await client.getPr(d.repo, d.number);
        const status = p.merged ? 'merged' : p.draft ? 'draft' : p.state;
        const stats =
          p.changedFiles !== undefined
            ? ` (+${p.additions ?? 0}/-${p.deletions ?? 0}, ${p.changedFiles} files)`
            : '';
        const body = p.body.replace(/\s+/g, ' ').slice(0, 600);
        outputs.push(
          `**${d.repo}#${p.number}** [${status}] ${p.title} (\`${p.head}\` → \`${p.base}\`)${stats} by @${p.author} (<${p.url}>)${body ? `\n${body}` : ''}`,
        );
      } else if (d.op === 'create-pr') {
        const p = await client.createPr(d.repo, {
          title: d.title,
          head: d.head,
          ...(d.base ? { base: d.base } : {}),
          ...(d.body !== undefined ? { body: d.body } : {}),
          ...(d.draft !== undefined ? { draft: d.draft } : {}),
        });
        outputs.push(`Opened PR **${d.repo}#${p.number}**: ${p.title} (<${p.url}>)`);
      } else if (d.op === 'update-pr') {
        const p = await client.updatePr(d.repo, d.number, {
          ...(d.title !== undefined ? { title: d.title } : {}),
          ...(d.body !== undefined ? { body: d.body } : {}),
          ...(d.state !== undefined ? { state: d.state } : {}),
          ...(d.base !== undefined ? { base: d.base } : {}),
        });
        outputs.push(`Updated PR **${d.repo}#${p.number}** [${p.state}]: ${p.title} (<${p.url}>)`);
      } else if (d.op === 'review-pr') {
        const r = await client.reviewPr(d.repo, d.number, {
          event: d.event,
          ...(d.body ? { body: d.body } : {}),
        });
        outputs.push(`Submitted review (${r.state}) on **${d.repo}#${d.number}**: <${r.url}>`);
      } else if (d.op === 'mark-ready') {
        const previous = await client.getPr(d.repo, d.number);
        const p = await client.markReady(d.repo, d.number);
        outputs.push(
          previous.draft
            ? `Marked PR #${p.number} ready for review: ${p.url}`
            : `PR #${p.number} is already ready for review: ${p.url}`,
        );
      } else if (d.op === 'apply-patch') {
        const result = await client.applyPatch(d.repo, d.ref, d.patch, d.message);
        const kinds: Record<'modify' | 'add' | 'delete', string> = { modify: 'M', add: 'A', delete: 'D' };
        const files = result.files.map((file) => `${kinds[file.kind]} ${file.path}`).join(', ');
        outputs.push(`Committed ${result.sha.slice(0, 7)} to ${d.ref} (${files}): ${result.url}`);
      } else if (d.op === 'merge-pr') {
        const m = await client.mergePr(d.repo, d.number, {
          ...(d.method ? { method: d.method } : {}),
          ...(d.commitTitle ? { commitTitle: d.commitTitle } : {}),
          ...(d.commitMessage ? { commitMessage: d.commitMessage } : {}),
        });
        outputs.push(
          m.merged
            ? `Merged PR **${d.repo}#${d.number}**${m.sha ? ` (\`${m.sha.slice(0, 7)}\`)` : ''}.`
            : `Did not merge PR **${d.repo}#${d.number}**: ${m.message}`,
        );
      } else {
        const list = await client.search(d.kind, d.query, d.limit);
        outputs.push(
          list.length
            ? list
                .map((item) => `- **${item.title}**${item.subtitle ? ` (${item.subtitle})` : ''} <${item.url}>`)
                .join('\n')
            : `No GitHub ${d.kind} results for \`${d.query}\`.`,
        );
      }
    } catch (error) {
      if (error instanceof GitHubApiError) {
        outputs.push(`GitHub error: ${error.message}`);
      } else {
        options.log?.('github directive failed', {
          op: d.op,
          error: error instanceof Error ? error.message : String(error),
        });
        outputs.push('GitHub error: request failed.');
      }
    }
  }
  return outputs;
}
