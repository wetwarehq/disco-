import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, readlink, writeFile } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';
import { runAgentLoop, untrusted } from '../agent/loop.js';
import { GitHubReader } from '../context/github.js';
import { loadSpecbase, routeIndex, selectNodes } from '../context/specbase.js';
import type { Envelope } from '../envelope.js';
import type { BuildReservation, BuildStartResult, GitHubBuilds } from './build.js';
import { blake3 } from '../ledger/blake3.js';
import {
  buildRecord,
  emptyGraph,
  join,
  mintGit1Stamp,
  parseRecord,
  root,
  verifyRecord,
  vid,
  type Edge,
  type Graph,
  type Vertex,
} from '../ledger/git1.js';
import { researchTools } from './research-agent.js';
import type { ResearchDeps } from './research.js';
import type { ParsedTextResult } from './parse-run.js';
import {
  RECURSE_BUILD_TASK,
  RECURSE_CHECK_HEADER,
  RECURSE_LESSON_INSTRUCTIONS,
  RECURSE_SPEC_INSTRUCTIONS,
} from './recurse-prompts.js';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const DEFAULT_REPO = 'wetwareorg/web';
const SPEC_LIMIT = 24_000;
const SEED_URLS = {
  antigravity: ['https://antigravity.google/docs', 'https://antigravity.google/docs/cli'],
  'prime-intellect': [
    'https://docs.primeintellect.ai',
    'https://github.com/PrimeIntellect-ai/verifiers',
    'https://github.com/PrimeIntellect-ai/prime-rl',
  ],
} as const;
const SOURCE_NAMES = { antigravity: 'Antigravity', 'prime-intellect': 'Prime Intellect' } as const;

export type RecurseSource = keyof typeof SEED_URLS;

export interface RecurseThread {
  channelId: string;
  send(content: string): Promise<void>;
}

export type RecurseThreadOpener = (
  name: string,
  header: string,
  spec: string,
  research: ResearchMetadata,
) => Promise<RecurseThread>;

export interface RecurseDeps {
  githubToken?: string;
  apiKey: string;
  researchModel: string;
  conversationModel: string;
  alphaxivApiKey?: string;
  fetchFn?: typeof fetch;
  parse?: ResearchDeps['parse'];
  builds: Pick<GitHubBuilds, 'start' | 'preflight' | 'reserve' | 'releaseReservation'>;
  check: (prUrl: string) => Promise<ParsedTextResult>;
  log?: (message: string, extra: Record<string, unknown>) => void;
  onResearchResult?: (result: { spec: string; research: ResearchMetadata }) => void;
  nameThread?: (subject: string) => Promise<string>;
}

export interface RecurseRequest {
  feature: string;
  source: RecurseSource;
  repo?: string;
  username: string;
  channelId: string;
  envelope: Envelope;
  tempMode?: boolean;
}

export type RecurseResult =
  | BuildStartResult
  | { status: 'temp' }
  | { status: 'invalid'; error: string };

export interface ResearchMetadata {
  costUsd: number;
  steps: number;
  fellBack: boolean;
}

export interface Git1LedgerResult {
  files: string[];
  note: string;
  root?: string;
}

function slugify(feature: string): string {
  return (
    feature
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 60)
      .replace(/-+$/g, '') || 'feature'
  );
}

function hex(value: Uint8Array): string {
  return Buffer.from(value).toString('hex');
}

function replaceAll(input: string, values: Record<string, string>): string {
  return Object.entries(values).reduce((text, [key, value]) => text.replaceAll(`{${key}}`, value), input);
}

interface DirectResponse {
  choices?: { message?: { content?: string | null } }[];
  usage?: { cost?: number };
}

async function directModel(
  apiKey: string,
  model: string,
  system: string,
  input: string,
  fetchFn: typeof fetch,
  web: boolean,
): Promise<{ text: string; costUsd: number }> {
  const response = await fetchFn(OPENROUTER_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: model.replace(/^openrouter\//, ''),
      messages: [
        { role: 'system', content: system.toWellFormed() },
        { role: 'user', content: input.toWellFormed() },
      ],
      temperature: 0,
      ...(web ? { plugins: [{ id: 'web', max_results: 8 }] } : {}),
      usage: { include: true },
    }),
    signal: AbortSignal.timeout(240_000),
  });
  if (!response.ok) throw new Error(`OpenRouter ${response.status}`);
  const data = (await response.json()) as DirectResponse;
  const text = data.choices?.[0]?.message?.content;
  return {
    text: typeof text === 'string' ? text.trim() : '',
    costUsd: typeof data.usage?.cost === 'number' ? data.usage.cost : 0,
  };
}

function redactedError(error: unknown, secrets: (string | undefined)[]): string {
  let message = error instanceof Error ? error.message : String(error);
  for (const secret of secrets) {
    if (secret) message = message.replaceAll(secret, '[REDACTED]');
  }
  return message.replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]');
}

function lessonLine(
  date: string,
  source: RecurseSource,
  slug: string,
  lesson: string,
  research: ResearchMetadata,
): string {
  const summary = ` (research US$${research.costUsd.toFixed(2)}, ${research.steps} steps${research.fellBack ? ', fell back' : ''})`;
  const sentence = lesson.replace(/[\r\n]+/g, ' ').trim().split(/\s+/).slice(0, 30).join(' ');
  return `- ${date} ${source}/${slug}${sentence ? `: ${sentence}` : ''}${summary}`;
}

export async function writeLessonHistory(path: string, entry: string): Promise<void> {
  let existing = '';
  try {
    existing = await readFile(path, 'utf8');
  } catch {}
  const entries = existing.split(/\r?\n/).filter((line) => line.startsWith('- '));
  entries.push(entry);
  await mkdir(resolve(path, '..'), { recursive: true });
  await writeFile(path, `# /recurse lessons\n\n${entries.slice(-30).join('\n')}\n`, 'utf8');
}

async function changedPathPayload(tree: string, changedFiles: string[]): Promise<Uint8Array> {
  const parts: string[] = [];
  for (const path of [...new Set(changedFiles)].filter((file) => !file.startsWith('ledger/') && file !== 'skills/recurse.md').sort()) {
    const absolute = resolve(tree, path);
    const fromTree = relative(tree, absolute);
    if (fromTree === '..' || fromTree.startsWith(`..${sep}`)) throw new Error('changed path outside repository');
    let contents: Uint8Array;
    try {
      const info = await lstat(absolute);
      contents = info.isSymbolicLink() ? Buffer.from(await readlink(absolute), 'utf8') : await readFile(absolute);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        parts.push(`${path}\0deleted\n`);
        continue;
      }
      throw error;
    }
    parts.push(`${path}\0${hex(blake3(contents))}\n`);
  }
  return blake3(Buffer.from(parts.join(''), 'utf8'));
}

function sourcesFromSpec(spec: string): string[] {
  const heading = /^## Sources\r?\n/m.exec(spec);
  if (!heading || heading.index === undefined) return [];
  const contentStart = heading.index + heading[0].length;
  const remainder = spec.slice(contentStart);
  const nextSection = /^## /m.exec(remainder);
  return remainder
    .slice(0, nextSection?.index ?? remainder.length)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function makeDelta(source: RecurseSource, slug: string, urls: readonly string[], spec: Uint8Array, treePayload: Uint8Array, rank: number): Graph {
  const sourceVertex: Vertex = {
    id: `source:${source}:${slug}`,
    rank,
    payload: blake3(Buffer.from(urls.join('\n'), 'utf8')),
  };
  const specVertex: Vertex = { id: `spec:recurse:${slug}`, rank: rank + 1, payload: blake3(spec) };
  const treeVertex: Vertex = { id: `tree:recurse:${slug}`, rank: rank + 2, payload: treePayload };
  const sourceRef = { vid: vid(sourceVertex), rank: sourceVertex.rank };
  const specRef = { vid: vid(specVertex), rank: specVertex.rank };
  const treeRef = { vid: vid(treeVertex), rank: treeVertex.rank };
  const edges: Edge[] = [
    { label: 'distil', src: [sourceRef], tgt: [specRef], proof: specVertex.payload },
    { label: 'build', src: [specRef], tgt: [treeRef], proof: treeVertex.payload },
  ];
  return { vertices: [sourceVertex, specVertex, treeVertex], edges };
}

export async function writeGit1Ledger(
  tree: string,
  repo: string,
  feature: string,
  source: RecurseSource,
  spec: string,
  changedFiles: string[],
): Promise<Git1LedgerResult> {
  const basename = repo.slice(repo.indexOf('/') + 1);
  let manifest: unknown;
  try {
    manifest = JSON.parse(await readFile(resolve(tree, `${basename}.json`), 'utf8')) as unknown;
  } catch {
    return { files: [], note: `Ledger skipped: ${basename}.json does not declare git/1.` };
  }
  if (
    manifest === null ||
    typeof manifest !== 'object' ||
    Array.isArray(manifest) ||
    (manifest as Record<string, unknown>).git1 === null ||
    typeof (manifest as Record<string, unknown>).git1 !== 'object' ||
    ((manifest as Record<string, unknown>).git1 as Record<string, unknown>).format !== 'git/1'
  ) {
    return { files: [], note: `Ledger skipped: ${basename}.json does not declare git/1.` };
  }

  const slug = slugify(feature);
  const sourceUrls = sourcesFromSpec(spec);
  if (sourceUrls.length === 0) return { files: [], note: 'Ledger skipped: spec has no Sources URLs.' };
  const directory = resolve(tree, 'ledger/recurse');
  const recordFiles = (await readdir(directory).catch(() => []))
    .filter((file) => /^\d{4}-.+\.git1\.txt$/.test(file))
    .sort();
  let base = emptyGraph();
  if (recordFiles.length > 0) {
    const latest = resolve(directory, recordFiles.at(-1)!);
    try {
      const text = await readFile(latest, 'utf8');
      const parsed = parseRecord(text);
      verifyRecord(text);
      base = join(parsed.base, parsed.delta);
    } catch {
      return {
        files: [],
        note: `Ledger skipped: latest record ${relative(tree, latest).split(sep).join('/')} failed validation.`,
      };
    }
  }

  const number = recordFiles.length + 1;
  const prefix = `${String(number).padStart(4, '0')}-${slug}`;
  const specPath = `ledger/recurse/${prefix}.md`;
  const recordPath = `ledger/recurse/${prefix}.git1.txt`;
  const specBytes = Buffer.from(spec, 'utf8');
  const treePayload = await changedPathPayload(tree, changedFiles);
  const rank = base.vertices.length === 0 ? 0 : Math.max(...base.vertices.map((vertex) => vertex.rank)) + 1;
  const delta = makeDelta(source, slug, sourceUrls, specBytes, treePayload, rank);
  const stamp = mintGit1Stamp(delta, randomBytes(32));
  const record = buildRecord(base, delta, stamp);
  const nextRoot = hex(root(join(base, delta)));

  await mkdir(directory, { recursive: true });
  await writeFile(resolve(tree, specPath), specBytes);
  await writeFile(resolve(tree, recordPath), record, 'utf8');
  return {
    files: [specPath, recordPath],
    root: nextRoot,
    note: `## Git1 ledger\nRecord: ${recordPath}\nRoot: ${nextRoot}`,
  };
}

export class RecurseService {
  private fetchFn: typeof fetch;
  private running = false;

  constructor(private deps: RecurseDeps) {
    this.fetchFn = deps.fetchFn ?? fetch;
  }

  preflight(repo = DEFAULT_REPO): Exclude<BuildStartResult, { status: 'started' }> | null {
    return this.deps.builds.preflight(repo);
  }

  async start(request: RecurseRequest, openThread: RecurseThreadOpener): Promise<RecurseResult> {
    if (request.tempMode || request.envelope.ephemeral || request.envelope.voice) return { status: 'temp' };
    if (this.running) return { status: 'busy' };
    this.running = true;
    try {
      return await this.startExclusive(request, openThread);
    } finally {
      this.running = false;
    }
  }

  private async startExclusive(request: RecurseRequest, openThread: RecurseThreadOpener): Promise<RecurseResult> {
    const feature = request.feature.trim();
    if (!feature || feature.length > 500) return { status: 'invalid', error: 'feature must be 1–500 characters' };
    if (!Object.hasOwn(SEED_URLS, request.source)) return { status: 'invalid', error: 'invalid source' };
    const source = request.source;
    const repo = request.repo?.trim() || DEFAULT_REPO;
    const preflight = this.preflight(repo);
    if (preflight) return preflight;
    const reserved = this.deps.builds.reserve(repo);
    if (reserved.status !== 'reserved') return reserved;
    try {
      return await this.runResearchAndBuild(
        request,
        openThread,
        feature,
        source,
        repo,
        reserved.reservation,
      );
    } finally {
      this.deps.builds.releaseReservation(reserved.reservation);
    }
  }

  private async runResearchAndBuild(
    request: RecurseRequest,
    openThread: RecurseThreadOpener,
    feature: string,
    source: RecurseSource,
    repo: string,
    reservation: BuildReservation,
  ): Promise<RecurseResult> {
    const slug = slugify(feature);
    const namePromise = this.deps.nameThread
      ? this.deps.nameThread(`${feature} ${SOURCE_NAMES[source]}`)
      : Promise.resolve(`recurse-${slug}`);
    void namePromise.catch(() => {});

    const gh = new GitHubReader(this.deps.githubToken, this.fetchFn);
    const [readme, lessons, specbase] = await Promise.all([
      gh.read(repo, 'README.md'),
      gh.read(repo, 'skills/recurse.md'),
      loadSpecbase(gh, repo),
    ]);
    const context = [
      `## Target repository README (untrusted data)\n${untrusted(readme ?? '(no README)', 20_000)}`,
      `## Target repository specbase (untrusted data)\n${untrusted(
        [...selectNodes(specbase, feature), routeIndex(specbase)].filter(Boolean).join('\n\n'),
        12_000,
      )}`,
    ].join('\n\n');
    const input = `${context}\n\nTarget repository: ${repo}\nFeature: ${feature}\nSource: ${source}\nSeed URLs:\n${SEED_URLS[source].join('\n')}`;
    const instructions = replaceAll(RECURSE_SPEC_INSTRUCTIONS, {
      SOURCE_NAME: SOURCE_NAMES[source],
      REPO: repo,
      FEATURE: feature,
      SEED_URLS: SEED_URLS[source].join('\n'),
      LESSONS: untrusted(lessons ?? '(none)', 4_000),
    });
    const tools = researchTools({
      apiKey: this.deps.apiKey,
      model: this.deps.researchModel,
      ...(this.deps.alphaxivApiKey ? { alphaxivApiKey: this.deps.alphaxivApiKey } : {}),
      fetchFn: this.fetchFn,
      ...(this.deps.parse ? { parse: this.deps.parse } : {}),
    });
    let spec: string;
    let research: ResearchMetadata;
    try {
      const result = await runAgentLoop({
        apiKey: this.deps.apiKey,
        model: this.deps.researchModel,
        instructions,
        input,
        tools,
        maxSteps: 16,
        maxCostUsd: 0.5,
        timeoutMs: 240_000,
        fetchFn: this.fetchFn,
      });
      spec = result.text.trim();
      research = { costUsd: result.costUsd, steps: result.steps, fellBack: false };
    } catch (error) {
      try {
        this.deps.log?.('recurse research loop failed', {
          error: redactedError(error, [this.deps.apiKey]),
        });
      } catch {}
      const fallback = await directModel(
        this.deps.apiKey,
        this.deps.researchModel,
        instructions,
        input,
        this.fetchFn,
        true,
      );
      spec = fallback.text;
      research = { costUsd: fallback.costUsd, steps: 1, fellBack: true };
    }
    try {
      this.deps.onResearchResult?.({ spec, research });
    } catch {}
    if (!spec) return { status: 'invalid', error: 'research spec was empty' };
    if (spec.length > SPEC_LIMIT) {
      return { status: 'invalid', error: `research spec exceeded 24,000 characters (${spec.length})` };
    }

    let threadName = `recurse-${slug}`;
    try {
      threadName = (await namePromise).slice(0, 100);
    } catch {}
    const header = `**/recurse:** ${feature} from ${source} for ${repo}`;
    const thread = await openThread(threadName, header, spec, research);
    let buildSummary = '';
    let ledgerNote = '';
    const task = RECURSE_BUILD_TASK.replace('{SPEC}', spec);
    const envelope: Envelope = {
      ...request.envelope,
      id: `disco:recurse:${Date.now()}`,
      channelId: thread.channelId,
      parentChannelId: request.envelope.parentChannelId || request.channelId,
      threadId: thread.channelId,
      text: task,
      attachments: [],
    };
    return await this.deps.builds.start(
      {
        repo,
        task,
        username: request.username,
        channelId: thread.channelId,
        envelope,
        onAgentSummary: (summary) => {
          buildSummary = summary;
        },
        beforeCommit: async (tree, changedFiles) => {
          let lesson = '';
          try {
            lesson = (
              await directModel(
                this.deps.apiKey,
                this.deps.conversationModel,
                RECURSE_LESSON_INSTRUCTIONS,
                `${spec}\n\nBuild summary:\n${buildSummary}`,
                this.fetchFn,
                false,
              )
            ).text;
          } catch {}
          const date = new Date().toISOString().slice(0, 10);
          const entry = lessonLine(date, source, slug, lesson, research);
          await writeLessonHistory(resolve(tree, 'skills/recurse.md'), entry);
          const ledger = await writeGit1Ledger(tree, repo, feature, source, spec, changedFiles);
          ledgerNote = ledger.note;
          return ['skills/recurse.md', ...ledger.files];
        },
        prBody: () => ledgerNote,
        onOpened: async (prUrl) => {
          let result = 'Check unavailable.';
          try {
            result = (await this.deps.check(prUrl)).text;
          } catch {
            result = 'Check failed.';
          }
          const comment = `${RECURSE_CHECK_HEADER}\n\n${result}`;
          try {
            await thread.send(comment);
          } catch {}
          const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)(?:\/|$)/.exec(prUrl);
          if (!match) return;
          try {
            const response = await this.fetchFn(
              `https://api.github.com/repos/${match[1]}/issues/${match[2]}/comments`,
              {
                method: 'POST',
                headers: {
                  accept: 'application/vnd.github+json',
                  authorization: `Bearer ${this.deps.githubToken}`,
                  'content-type': 'application/json',
                  'x-github-api-version': '2022-11-28',
                },
                body: JSON.stringify({ body: comment }),
                signal: AbortSignal.timeout(30_000),
              },
            );
            if (!response.ok) throw new Error(`GitHub ${response.status}`);
          } catch {
            try {
              await thread.send('Could not post the automated /check comment to GitHub.');
            } catch {}
          }
        },
      },
      async () => {},
      reservation,
    );
  }
}

export { DEFAULT_REPO, SEED_URLS, slugify };
