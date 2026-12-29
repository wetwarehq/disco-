import { createPublicKey, randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';
import { runAgentLoop, untrusted, type AgentLoop } from '../agent/loop.js';
import { GitHubReader } from '../context/github.js';
import { loadSpecbase, routeIndex, selectNodes } from '../context/specbase.js';
import { chunk } from '../discord/chunk.js';
import { isProtectedSteeringPath } from '../lattice/core.js';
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
import { fingerprint, publicKeyDer, publicKeyPem, signRecord, verifySignature } from '../ledger/sign.js';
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
  agora: ['https://github.com/PrimeIntellect-ai/verifiers'],
} as const;
const SOURCE_NAMES = {
  antigravity: 'Antigravity',
  'prime-intellect': 'Prime Intellect',
  agora: 'Agora (PrimeIntellect/verifiers)',
} as const;

export type RecurseSource = keyof typeof SEED_URLS;

export function isRecurseSource(source: string): source is RecurseSource {
  return Object.hasOwn(SEED_URLS, source);
}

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
  ledgerSigningKey?: string;
  researchModel: string;
  pins?: AgentLoop['pins'];
  engineeringModel?: string;
  conversationModel: string;
  alphaxivApiKey?: string;
  fetchFn?: typeof fetch;
  parse?: ResearchDeps['parse'];
  builds: Pick<GitHubBuilds, 'start' | 'preflight' | 'reserve' | 'releaseReservation'>;
  check: (prUrl: string) => Promise<ParsedTextResult>;
  notifyLinear?: (title: string, body: string) => Promise<void>;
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
  onPrOpened?: (prUrl: string) => void;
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

export type StagedFileReader = (path: string) => Promise<Buffer | null>;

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

class UnsafeTreePath extends Error {
  constructor(
    readonly path: string,
    readonly reason: 'symlink' | 'unsafe',
  ) {
    super(reason === 'symlink' ? `symlink in ${path}` : `unsafe path ${path}`);
  }
}

interface TreePathInfo {
  absolute: string;
  exists: boolean;
  isDirectory: boolean;
  isFile: boolean;
}

function treePathParts(path: string): string[] {
  const parts = path.split('/');
  if (!path || path.startsWith('/') || path.includes('\\') || parts.some((part) => !part || part === '.' || part === '..')) {
    throw new UnsafeTreePath(path, 'unsafe');
  }
  return parts;
}

function isWithin(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`));
}

async function treeRoot(tree: string): Promise<{ absolute: string; real: string }> {
  const absolute = resolve(tree);
  const stat = await lstat(absolute);
  if (stat.isSymbolicLink()) throw new UnsafeTreePath('.', 'symlink');
  if (!stat.isDirectory()) throw new UnsafeTreePath('.', 'unsafe');
  return { absolute, real: await realpath(absolute) };
}

async function inspectTreePath(tree: string, path: string): Promise<TreePathInfo> {
  const parts = treePathParts(path);
  const root = await treeRoot(tree);
  let absolute = root.absolute;
  let missing = false;
  let targetStat;
  for (const [index, part] of parts.entries()) {
    absolute = resolve(absolute, part);
    if (missing) continue;
    try {
      targetStat = await lstat(absolute);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        missing = true;
        targetStat = undefined;
        continue;
      }
      throw error;
    }
    if (targetStat.isSymbolicLink()) {
      throw new UnsafeTreePath(parts.slice(0, index + 1).join('/'), 'symlink');
    }
    if (index < parts.length - 1 && !targetStat.isDirectory()) {
      throw new UnsafeTreePath(parts.slice(0, index + 1).join('/'), 'unsafe');
    }
  }
  if (!missing && targetStat) {
    const realParent = await realpath(resolve(absolute, '..'));
    if (!isWithin(root.real, realParent)) throw new UnsafeTreePath(path, 'unsafe');
  } else if (!missing) {
    const realParent = await realpath(root.absolute);
    if (!isWithin(root.real, realParent)) throw new UnsafeTreePath(path, 'unsafe');
  }
  return {
    absolute,
    exists: !missing && targetStat !== undefined,
    isDirectory: !missing && targetStat?.isDirectory() === true,
    isFile: !missing && targetStat?.isFile() === true,
  };
}

async function ensureTreeDirectory(tree: string, path: string): Promise<string> {
  const parts = path ? treePathParts(path) : [];
  const root = await treeRoot(tree);
  let current = root.absolute;
  for (const [index, part] of parts.entries()) {
    const next = resolve(current, part);
    const relativePath = parts.slice(0, index + 1).join('/');
    let info = await inspectTreePath(tree, relativePath);
    if (!info.exists) {
      const realParent = await realpath(current);
      if (!isWithin(root.real, realParent)) throw new UnsafeTreePath(relativePath, 'unsafe');
      try {
        await mkdir(next);
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
      }
      info = await inspectTreePath(tree, relativePath);
    }
    if (!info.isDirectory) throw new UnsafeTreePath(relativePath, 'unsafe');
    const realDirectory = await realpath(next);
    if (!isWithin(root.real, realDirectory)) throw new UnsafeTreePath(relativePath, 'unsafe');
    current = next;
  }
  return current;
}

async function readTreeFile(tree: string, path: string): Promise<Buffer | null> {
  const info = await inspectTreePath(tree, path);
  if (!info.exists) return null;
  if (!info.isFile) throw new UnsafeTreePath(path, 'unsafe');
  const file = await open(info.absolute, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    return await file.readFile();
  } finally {
    await file.close();
  }
}

async function writeTreeFile(tree: string, path: string, contents: string | Uint8Array, createOnly = false): Promise<void> {
  const parts = treePathParts(path);
  const info = await inspectTreePath(tree, path);
  if (info.exists && !info.isFile) throw new UnsafeTreePath(path, 'unsafe');
  await ensureTreeDirectory(tree, parts.slice(0, -1).join('/'));
  const checked = await inspectTreePath(tree, path);
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_NOFOLLOW |
    (createOnly || !checked.exists ? fsConstants.O_EXCL : fsConstants.O_TRUNC);
  const file = await open(checked.absolute, flags, 0o644);
  try {
    await file.writeFile(contents);
  } finally {
    await file.close();
  }
}

async function safeReaddir(tree: string, path: string): Promise<string[]> {
  const info = await inspectTreePath(tree, path);
  if (!info.exists) return [];
  if (!info.isDirectory) throw new UnsafeTreePath(path, 'unsafe');
  return readdir(info.absolute);
}

async function assertRecursePathsSafe(tree: string, repo: string): Promise<void> {
  const basename = repo.slice(repo.indexOf('/') + 1);
  await inspectTreePath(tree, 'skills/recurse.md');
  await inspectTreePath(tree, `${basename}.json`);
  for (const path of ['ledger', 'ledger/recurse', 'ledger/recurse/keys']) {
    await inspectTreePath(tree, path);
  }
  for (const entry of await safeReaddir(tree, 'ledger/recurse')) {
    await inspectTreePath(tree, `ledger/recurse/${entry}`);
  }
  for (const entry of await safeReaddir(tree, 'ledger/recurse/keys')) {
    await inspectTreePath(tree, `ledger/recurse/keys/${entry}`);
  }
}

function ledgerPathNote(error: UnsafeTreePath): string {
  return error.reason === 'symlink'
    ? `Ledger skipped: symlink in ${error.path}`
    : `Ledger skipped: unsafe path ${error.path}`;
}

function hex(value: Uint8Array): string {
  return Buffer.from(value).toString('hex');
}

function replaceAll(input: string, values: Record<string, string>): string {
  return Object.entries(values).reduce((text, [key, value]) => text.replaceAll(`{${key}}`, () => value), input);
}

export function recentLessonText(lessons: string, limit = 4_000): string {
  if (lessons.length <= limit) return lessons;
  let start = lessons.length - limit;
  if (start > 0 && lessons[start - 1] !== '\n') {
    const boundary = lessons.indexOf('\n', start);
    if (boundary === -1) return '';
    start = boundary + 1;
  }
  return lessons.slice(start);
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

export async function writeLessonHistory(path: string, entry: string, tree?: string): Promise<void> {
  let existing = '';
  if (tree) {
    const relativePath = relative(tree, path).split(sep).join('/');
    existing = (await readTreeFile(tree, relativePath))?.toString('utf8') ?? '';
  } else {
    try {
      const stat = await lstat(path);
      if (stat.isSymbolicLink()) throw new UnsafeTreePath('skills/recurse.md', 'symlink');
      if (!stat.isFile()) throw new UnsafeTreePath('skills/recurse.md', 'unsafe');
      existing = await readFile(path, 'utf8');
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
  }
  const entries = existing.split(/\r?\n/).filter((line) => line.startsWith('- '));
  entries.push(entry);
  const contents = `# /recurse lessons\n\n${entries.slice(-30).join('\n')}\n`;
  if (tree) {
    await writeTreeFile(tree, relative(tree, path).split(sep).join('/'), contents);
  } else {
    await mkdir(resolve(path, '..'), { recursive: true });
    await writeFile(path, contents, 'utf8');
  }
}

async function changedPathPayload(changedFiles: string[], readStaged: StagedFileReader): Promise<Uint8Array> {
  const parts: string[] = [];
  for (const path of [...new Set(changedFiles)].filter((file) => !file.startsWith('ledger/') && file !== 'skills/recurse.md').sort()) {
    const contents = await readStaged(path);
    if (contents === null) {
      parts.push(`${path}\0deleted\n`);
      continue;
    }
    parts.push(`${path}\0${hex(blake3(contents))}\n`);
  }
  return blake3(Buffer.from(parts.join(''), 'utf8'));
}

function signatureFingerprint(sigText: string): string | null {
  try {
    const value = JSON.parse(sigText) as { key?: unknown };
    return typeof value.key === 'string' && /^[0-9a-f]{64}$/.test(value.key) ? value.key : null;
  } catch {
    return null;
  }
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
  readStaged: StagedFileReader = (path) => readTreeFile(tree, path),
  signingKey?: string,
): Promise<Git1LedgerResult> {
  const basename = repo.slice(repo.indexOf('/') + 1);
  try {
    await assertRecursePathsSafe(tree, repo);
  } catch (error) {
    if (error instanceof UnsafeTreePath) return { files: [], note: ledgerPathNote(error) };
    throw error;
  }
  let manifest: unknown;
  try {
    const text = await readTreeFile(tree, `${basename}.json`);
    if (text === null) return { files: [], note: `Ledger skipped: ${basename}.json does not declare git/1.` };
    manifest = JSON.parse(text.toString('utf8')) as unknown;
  } catch (error) {
    if (error instanceof UnsafeTreePath) return { files: [], note: ledgerPathNote(error) };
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

  let signer: { fingerprint: string; publicPem: string } | null = null;
  if (signingKey) {
    try {
      signer = {
        fingerprint: fingerprint(publicKeyDer(signingKey)),
        publicPem: publicKeyPem(signingKey),
      };
    } catch {}
  }
  if (!signer) return { files: [], note: 'Ledger skipped: no ML-DSA signing key' };

  const slug = slugify(feature);
  const sourceUrls = sourcesFromSpec(spec);
  if (sourceUrls.length === 0) return { files: [], note: 'Ledger skipped: spec has no Sources URLs.' };
  const recordFiles = (await safeReaddir(tree, 'ledger/recurse'))
    .map((file) => {
      const match = /^(\d{4,})-.+\.git1\.txt$/.exec(file);
      return match ? { file, number: Number(match[1]) } : null;
    })
    .filter((entry): entry is { file: string; number: number } => entry !== null)
    .sort((left, right) => left.number - right.number || left.file.localeCompare(right.file));
  let base = emptyGraph();
  for (const recordFile of recordFiles) {
    const path = `ledger/recurse/${recordFile.file}`;
    let recordBytes: Buffer | null = null;
    let parsed: ReturnType<typeof parseRecord> | null = null;
    try {
      recordBytes = await readTreeFile(tree, path);
      if (recordBytes === null) throw new Error('record disappeared');
      const text = recordBytes.toString('utf8');
      parsed = parseRecord(text);
      verifyRecord(text);
    } catch (error) {
      if (error instanceof UnsafeTreePath) return { files: [], note: ledgerPathNote(error) };
      return {
        files: [],
        note: `Ledger skipped: existing record ${path} failed validation.`,
      };
    }
    const signaturePath = path.replace(/\.git1\.txt$/, '.git1.sig');
    const signatureNote = `Ledger skipped: existing record ${path} has an invalid signature.`;
    try {
      const signatureBytes = await readTreeFile(tree, signaturePath);
      const sigText = signatureBytes?.toString('utf8') ?? '';
      const keyId = signatureFingerprint(sigText);
      if (!signatureBytes || !keyId) return { files: [], note: signatureNote };
      const publicPem = await readTreeFile(tree, `ledger/recurse/keys/${keyId}.pem`);
      if (!publicPem || !verifySignature(recordBytes!, sigText, publicPem.toString('utf8'))) {
        return { files: [], note: signatureNote };
      }
    } catch (error) {
      if (error instanceof UnsafeTreePath) return { files: [], note: ledgerPathNote(error) };
      return { files: [], note: signatureNote };
    }
    if (parsed && recordBytes) base = join(base, join(parsed.base, parsed.delta));
  }

  const number = (recordFiles.at(-1)?.number ?? 0) + 1;
  const prefix = `${String(number).padStart(4, '0')}-${slug}`;
  const specPath = `ledger/recurse/${prefix}.md`;
  const recordPath = `ledger/recurse/${prefix}.git1.txt`;
  const specBytes = Buffer.from(spec, 'utf8');
  const treePayload = await changedPathPayload(changedFiles, readStaged);
  const rank = base.vertices.length === 0 ? 0 : Math.max(...base.vertices.map((vertex) => vertex.rank)) + 1;
  const delta = makeDelta(source, slug, sourceUrls, specBytes, treePayload, rank);
  const stamp = mintGit1Stamp(delta, randomBytes(32));
  const record = buildRecord(base, delta, stamp);
  const nextRoot = hex(root(join(base, delta)));
  const signaturePath = recordPath.replace(/\.git1\.txt$/, '.git1.sig');
  const keyPath = `ledger/recurse/keys/${signer.fingerprint}.pem`;
  const signature = signRecord(Buffer.from(record, 'utf8'), signingKey!);
  const existingKey = await readTreeFile(tree, keyPath);
  if (existingKey) {
    try {
      const publicKey = createPublicKey(existingKey.toString('utf8'));
      const existingFingerprint = fingerprint(
        Buffer.from(publicKey.export({ format: 'der', type: 'spki' })),
      );
      if (publicKey.asymmetricKeyType !== 'ml-dsa-87' || existingFingerprint !== signer.fingerprint) {
        return { files: [], note: `Ledger skipped: public key ${keyPath} does not match the signing key.` };
      }
    } catch (error) {
      if (error instanceof UnsafeTreePath) return { files: [], note: ledgerPathNote(error) };
      return { files: [], note: `Ledger skipped: public key ${keyPath} is invalid.` };
    }
  }

  for (const path of [specPath, recordPath, signaturePath]) {
    if ((await inspectTreePath(tree, path)).exists) {
      return { files: [], note: `Ledger skipped: ${path} already exists.` };
    }
  }
  await ensureTreeDirectory(tree, 'ledger/recurse');
  if (!existingKey) {
    await ensureTreeDirectory(tree, 'ledger/recurse/keys');
    await writeTreeFile(tree, keyPath, signer.publicPem, true);
  }
  await writeTreeFile(tree, specPath, specBytes, true);
  await writeTreeFile(tree, recordPath, record, true);
  await writeTreeFile(tree, signaturePath, signature, true);
  const files = [specPath, recordPath, signaturePath];
  if (!existingKey) files.push(keyPath);
  return {
    files,
    root: nextRoot,
    note: `## Git1 ledger\nRecord: ${recordPath}\nRoot: ${nextRoot}\nKey fingerprint: ${signer.fingerprint}`,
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
    if (!isRecurseSource(request.source)) return { status: 'invalid', error: 'invalid source' };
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
      LESSONS: untrusted(lessons ? recentLessonText(lessons) || '(none)' : '(none)', 4_000),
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
        pins: this.deps.pins,
        instructions,
        input,
        tools,
        maxSteps: 16,
        maxCostUsd: 0.5,
        timeoutMs: 240_000,
        enableCompaction: true,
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
    const task = RECURSE_BUILD_TASK.replace('{SPEC}', () => spec);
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
        ...(this.deps.engineeringModel ? { model: this.deps.engineeringModel } : {}),
        onAgentSummary: (summary) => {
          buildSummary = summary;
        },
        beforeCommit: async (tree, changedFiles, readStaged) => {
          const protectedTouched = changedFiles.filter(isProtectedSteeringPath);
          if (protectedTouched.length > 0) {
            throw new Error(
              `steering guardrail blocked RSI commit touching protected path(s): ${protectedTouched.join(', ')}`,
            );
          }
          try {
            await assertRecursePathsSafe(tree, repo);
          } catch (error) {
            if (error instanceof UnsafeTreePath) {
              ledgerNote = ledgerPathNote(error);
              return [];
            }
            throw error;
          }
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
          try {
            await writeLessonHistory(resolve(tree, 'skills/recurse.md'), entry, tree);
          } catch (error) {
            if (error instanceof UnsafeTreePath) {
              ledgerNote = ledgerPathNote(error);
              return [];
            }
            throw error;
          }
          let ledger: Git1LedgerResult;
          try {
            ledger = await writeGit1Ledger(
              tree,
              repo,
              feature,
              source,
              spec,
              changedFiles,
              readStaged,
              this.deps.ledgerSigningKey,
            );
          } catch (error) {
            if (error instanceof UnsafeTreePath) {
              ledgerNote = ledgerPathNote(error);
              return [];
            }
            throw error;
          }
          ledgerNote = ledger.note;
          return ['skills/recurse.md', ...ledger.files];
        },
        prBody: () => ledgerNote,
        onOpened: async (prUrl) => {
          request.onPrOpened?.(prUrl);
          if (this.deps.notifyLinear) {
            try {
              await this.deps.notifyLinear(
                `[RSI/recurse] ${feature.slice(0, 100)} (${repo})`,
                `PR: ${prUrl}\n\n${ledgerNote || feature}`,
              );
            } catch {}
          }
          let result = 'Check unavailable.';
          try {
            result = (await this.deps.check(prUrl)).text;
          } catch {
            result = 'Check failed.';
          }
          const comment = `${RECURSE_CHECK_HEADER}\n\n${result}`;
          for (const part of chunk(comment)) {
            try {
              await thread.send(part);
            } catch {}
          }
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
export { runLatticeRsi } from '../rsi/index.js';
