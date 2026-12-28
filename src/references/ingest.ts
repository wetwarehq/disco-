import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';

export type AnchorRole = 'object' | 'environment' | 'character' | 'style';

export interface ReferenceInput {
  url?: string;
  dataUrl?: string;
  path?: string;
  text?: string;
  name?: string;
  role?: AnchorRole;
  contentType?: string;
  weight?: number;
}

export interface ReferenceAsset {
  id: string;
  kind: 'image' | 'text';
  role: AnchorRole;
  name: string;
  url?: string;
  dataUrl?: string;
  text?: string;
  contentType?: string;
  weight: number;
}

export interface IngestOptions {
  allowDirectoryInputs?: boolean;
  allowedRoots?: readonly string[];
  maxAssets?: number;
  maxImageBytes?: number;
  maxTextBytes?: number;
  maxDepth?: number;
}

const DEFAULT_MAX_ASSETS = 8;
const DEFAULT_MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_TEXT_BYTES = 64 * 1024;
const DEFAULT_MAX_DEPTH = 4;
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const TEXT_EXTENSIONS = new Set(['.md', '.txt']);
const ROLES = new Set<AnchorRole>(['object', 'environment', 'character', 'style']);

function imageType(type: string | undefined): boolean {
  return type?.toLowerCase().startsWith('image/') ?? false;
}

function urlPathExtension(url: string): string {
  try {
    return extname(new URL(url).pathname).toLowerCase();
  } catch {
    return extname(url).toLowerCase();
  }
}

function hash(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

export function inferRole(name: string, explicit?: AnchorRole): AnchorRole {
  if (explicit !== undefined) {
    if (!ROLES.has(explicit)) throw new Error('invalid reference role');
    return explicit;
  }
  const segments = name.toLowerCase().split(/[\\/._\s-]+/);
  const has = (words: readonly string[]) => segments.some((segment) => words.includes(segment));
  if (has(['environment', 'env', 'background', 'bg', 'scene', 'location', 'setting', 'place', 'world'])) {
    return 'environment';
  }
  if (has(['character', 'char', 'person', 'face', 'cast', 'actor', 'hero'])) return 'character';
  if (has(['style', 'palette', 'mood', 'look', 'lut', 'grade'])) return 'style';
  return 'object';
}

function boundedWeight(weight: number | undefined): number {
  if (weight === undefined) return 1;
  if (!Number.isFinite(weight) || weight < 0 || weight > 1) throw new Error('reference weight must be between 0 and 1');
  return weight;
}

function parseDataUrl(dataUrl: string, maxBytes: number): { contentType: string; bytes: Buffer } {
  const match = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]*={0,2})$/i.exec(dataUrl);
  if (!match || match[2]!.length % 4 !== 0) throw new Error('invalid image data URL');
  const bytes = Buffer.from(match[2]!, 'base64');
  if (bytes.length > maxBytes) throw new Error('reference image exceeds size limit');
  if (bytes.toString('base64') !== match[2]) throw new Error('invalid image data URL');
  return { contentType: `image/${match[1]!.toLowerCase()}`, bytes };
}

function ensureHttps(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('reference URL must be https');
  }
  if (parsed.protocol !== 'https:') throw new Error('reference URL must be https');
}

function isContained(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

async function canonicalRoots(roots: readonly string[] | undefined): Promise<string[]> {
  if (!roots?.length) return [];
  return Promise.all(roots.map((root) => realpath(resolve(root))));
}

async function authorizedPath(path: string, roots: readonly string[]): Promise<string> {
  if (!roots.length) throw new Error('path references require allowedRoots');
  if (path.split(/[\\/]+/).includes('..')) throw new Error('reference path cannot contain ..');
  const canonicalPath = await realpath(resolve(path));
  if (!roots.some((root) => isContained(canonicalPath, root))) throw new Error('reference path is outside allowedRoots');
  return canonicalPath;
}

function validateInput(input: ReferenceInput): void {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('invalid reference input');
  if (input.role !== undefined && !ROLES.has(input.role)) throw new Error('invalid reference role');
  const sources = ['url', 'dataUrl', 'path', 'text'].filter((key) => input[key as keyof ReferenceInput] !== undefined);
  if (sources.length !== 1) throw new Error('reference must contain exactly one source');
}

function namedInput(
  name: string,
  role: AnchorRole | undefined,
  weight: number | undefined,
): Pick<ReferenceAsset, 'name' | 'role' | 'weight'> {
  return { name, role: inferRole(name, role), weight: boundedWeight(weight) };
}

async function walkDirectory(
  dir: string,
  root: string,
  depth: number,
  maxDepth: number,
  found: string[],
): Promise<void> {
  if (depth > maxDepth) return;
  const entries = await readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const path = resolve(dir, entry.name);
    const stat = await lstat(path);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      if (depth < maxDepth) await walkDirectory(path, root, depth + 1, maxDepth, found);
    } else if (stat.isFile() && isContained(path, root)) {
      found.push(path);
    }
  }
}

async function fileInput(
  path: string,
  options: Required<Pick<IngestOptions, 'maxImageBytes' | 'maxTextBytes'>>,
  roots: readonly string[],
  manifestStack: Set<string>,
  depth: number,
  maxDepth: number,
): Promise<ReferenceInput[]> {
  const canonicalPath = await authorizedPath(path, roots);
  const stat = await lstat(canonicalPath);
  if (stat.isSymbolicLink()) throw new Error('reference path cannot be a symlink');
  if (!stat.isFile()) throw new Error('reference path must be a file');
  const extension = extname(canonicalPath).toLowerCase();
  if (IMAGE_EXTENSIONS.has(extension)) {
    if (stat.size > options.maxImageBytes) throw new Error('reference image exceeds size limit');
    const bytes = await readFile(canonicalPath);
    if (bytes.length > options.maxImageBytes) throw new Error('reference image exceeds size limit');
    const contentType = extension === '.jpg' ? 'image/jpeg' : `image/${extension.slice(1)}`;
    return [{
      dataUrl: `data:${contentType};base64,${bytes.toString('base64')}`,
      name: canonicalPath,
      contentType,
    }];
  }
  if (TEXT_EXTENSIONS.has(extension)) {
    if (stat.size > options.maxTextBytes) throw new Error('reference text exceeds size limit');
    const text = await readFile(canonicalPath, 'utf8');
    if (Buffer.byteLength(text, 'utf8') > options.maxTextBytes) throw new Error('reference text exceeds size limit');
    return [{ text, name: canonicalPath }];
  }
  if (extension === '.json') {
    if (depth >= maxDepth) throw new Error('reference manifest nesting exceeds maxDepth');
    if (manifestStack.has(canonicalPath)) throw new Error('reference manifest cycle');
    const parsed: unknown = JSON.parse(await readFile(canonicalPath, 'utf8'));
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      !Array.isArray((parsed as { references?: unknown }).references)
    ) {
      throw new Error('reference manifest must contain a references array');
    }
    manifestStack.add(canonicalPath);
    try {
      const results: ReferenceInput[] = [];
      for (const entry of (parsed as { references: unknown[] }).references) {
        if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
          throw new Error('invalid reference manifest entry');
        }
        const ref = { ...(entry as ReferenceInput) };
        if (ref.path && !isAbsolute(ref.path)) ref.path = resolve(resolve(canonicalPath, '..'), ref.path);
        if (ref.path) {
          const resolved = await authorizedPath(ref.path, roots);
          const info = await lstat(resolved);
          if (info.isSymbolicLink() || !info.isFile()) throw new Error('manifest references must be regular files');
          const files = await fileInput(resolved, options, roots, manifestStack, depth + 1, maxDepth);
          results.push(...files.map((file) => ({
            ...file,
            ...(ref.name !== undefined ? { name: ref.name } : {}),
            ...(ref.role !== undefined ? { role: ref.role } : {}),
            ...(ref.weight !== undefined ? { weight: ref.weight } : {}),
          })));
        } else {
          results.push(ref);
        }
      }
      return results;
    } finally {
      manifestStack.delete(canonicalPath);
    }
  }
  return [];
}

async function expandInputs(
  inputs: readonly ReferenceInput[],
  options: IngestOptions,
  roots: readonly string[],
): Promise<ReferenceInput[]> {
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxImageBytes = options.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
  const maxTextBytes = options.maxTextBytes ?? DEFAULT_MAX_TEXT_BYTES;
  const expanded: ReferenceInput[] = [];
  const manifests = new Set<string>();
  for (const input of inputs) {
    validateInput(input);
    if (!input.path) {
      expanded.push(input);
      continue;
    }
    const path = await authorizedPath(input.path, roots);
    const stat = await lstat(path);
    if (stat.isSymbolicLink()) throw new Error('reference path cannot be a symlink');
    if (stat.isDirectory()) {
      if (!options.allowDirectoryInputs) throw new Error('directory references require allowDirectoryInputs');
      const files: string[] = [];
      await walkDirectory(path, path, 0, maxDepth, files);
      for (const file of files) {
        expanded.push(...await fileInput(file, { maxImageBytes, maxTextBytes }, roots, manifests, 0, maxDepth));
      }
    } else {
      const entries = await fileInput(path, { maxImageBytes, maxTextBytes }, roots, manifests, 0, maxDepth);
      expanded.push(...entries.map((entry) => ({
        ...entry,
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.role !== undefined ? { role: input.role } : {}),
        ...(input.weight !== undefined ? { weight: input.weight } : {}),
      })));
    }
  }
  return expanded;
}

export async function ingestReferences(
  inputs: readonly ReferenceInput[],
  opts: IngestOptions = {},
): Promise<ReferenceAsset[]> {
  const roots = await canonicalRoots(opts.allowedRoots);
  const expanded = await expandInputs(inputs, opts, roots);
  const images: ReferenceAsset[] = [];
  const texts: ReferenceAsset[] = [];
  const seen = new Set<string>();
  const maxAssets = Math.max(0, Math.trunc(opts.maxAssets ?? DEFAULT_MAX_ASSETS));
  const maxImageBytes = opts.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
  const maxTextBytes = opts.maxTextBytes ?? DEFAULT_MAX_TEXT_BYTES;

  for (const input of expanded) {
    validateInput(input);
    const meta = namedInput(input.name ?? input.path ?? input.url ?? 'reference', input.role, input.weight);
    let asset: ReferenceAsset;
    if (input.url !== undefined) {
      ensureHttps(input.url);
      const textExtension = ['.md', '.txt', '.json'].includes(urlPathExtension(input.url));
      const kind = input.contentType !== undefined && !imageType(input.contentType) || textExtension
        ? 'text'
        : 'image';
      asset = {
        ...meta,
        id: hash(input.url),
        kind,
        url: input.url,
        ...(input.contentType ? { contentType: input.contentType } : {}),
      };
    } else if (input.dataUrl !== undefined) {
      const parsed = parseDataUrl(input.dataUrl, maxImageBytes);
      asset = {
        ...meta,
        id: hash(parsed.bytes),
        kind: 'image',
        dataUrl: input.dataUrl,
        contentType: parsed.contentType,
      };
    } else {
      const text = input.text!.trim();
      if (!text) throw new Error('reference text must not be empty');
      if (Buffer.byteLength(text, 'utf8') > maxTextBytes) throw new Error('reference text exceeds size limit');
      asset = { ...meta, id: hash(text), kind: 'text', text };
    }
    if (seen.has(asset.id)) continue;
    seen.add(asset.id);
    (asset.kind === 'image' ? images : texts).push(asset);
  }
  return [...images, ...texts].slice(0, maxAssets);
}

export async function packReferenceDirectory(dir: string, opts: IngestOptions = {}): Promise<ReferenceInput[]> {
  const canonicalDir = await realpath(resolve(dir));
  const roots = await canonicalRoots(opts.allowedRoots?.length ? opts.allowedRoots : [canonicalDir]);
  if (!roots.some((root) => isContained(canonicalDir, root))) throw new Error('reference path is outside allowedRoots');
  const files: string[] = [];
  await walkDirectory(canonicalDir, canonicalDir, 0, opts.maxDepth ?? DEFAULT_MAX_DEPTH, files);
  const output: ReferenceInput[] = [];
  for (const file of files) {
    const converted = await fileInput(
      file,
      {
        maxImageBytes: opts.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES,
        maxTextBytes: opts.maxTextBytes ?? DEFAULT_MAX_TEXT_BYTES,
      },
      roots,
      new Set(),
      0,
      opts.maxDepth ?? DEFAULT_MAX_DEPTH,
    );
    output.push(...converted);
  }
  return output.slice(0, Math.max(0, Math.trunc(opts.maxAssets ?? DEFAULT_MAX_ASSETS)));
}
