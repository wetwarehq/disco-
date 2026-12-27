import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseXStatusUrl } from './x.js';
import type { ParseResult } from './parse.js';
import { extractUrl, githubBlobRawUrl, isGitHubTargetUrl } from './url-utils.js';

export interface ParsedContext {
  url: string;
  title: string;
  pages: number;
  markdown: string;
  fileName: string;
}

export interface ParsedTextResult {
  text: string;
  context?: ParsedContext;
}

const MAX_PARSER_CHILDREN = 2;
let activeParserChildren = 0;
const queuedParserChildren: Array<() => void> = [];

export function parseConcurrencyForTest(): { active: number; queued: number } {
  return { active: activeParserChildren, queued: queuedParserChildren.length };
}

export function hasDedicatedReader(input: string): boolean {
  if (parseXStatusUrl(input)) return true;
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return false;
  }
  return isGitHubTargetUrl(url) || githubBlobRawUrl(input) !== null;
}

export function contextFileName(result: ParseResult): string {
  const host = new URL(result.url).hostname.toLowerCase().replace(/[^a-z0-9.-]+/g, '-').replace(/-+/g, '-') || 'page';
  const title = asciiSlug(result.title.normalize('NFKD').replace(/[\u0300-\u036f]/g, '')).slice(0, 40) || 'page';
  return `context-${host}-${title}.md`;
}

export function parsedContext(result: ParseResult): ParsedContext {
  return {
    url: result.url,
    title: result.title,
    pages: result.pages.length,
    markdown: result.markdown,
    fileName: contextFileName(result),
  };
}

export function citedPageBlock(result: ParseResult): string {
  return `CITED PAGE (${result.title}, ${result.url}):\n${result.markdown.slice(0, 40_000).toWellFormed()}`;
}

export function capUtf8Text(text: string, maxBytes: number): string {
  const limit = Math.max(0, maxBytes);
  let used = 0;
  let output = '';
  for (const character of text) {
    const size = Buffer.byteLength(character, 'utf8');
    if (used + size > limit) break;
    output += character;
    used += size;
  }
  return output;
}

export async function parseFirstUrl(
  input: string,
  parse: (url: string) => Promise<ParseResult>,
): Promise<ParseResult | null> {
  const url = extractUrl(input);
  if (!url || hasDedicatedReader(url)) return null;
  return parse(url);
}

export async function parseUrl(
  url: string,
  opts: {
    pages?: number;
    timeoutMs?: number;
    maxOutputBytes?: number;
    entry?: string;
    spawnFn?: typeof spawn;
  } = {},
): Promise<ParseResult> {
  await acquireParserSlot();
  try {
    return await runParseChild(url, opts);
  } finally {
    releaseParserSlot();
  }
}

function runParseChild(
  url: string,
  opts: {
    pages?: number;
    timeoutMs?: number;
    maxOutputBytes?: number;
    entry?: string;
    spawnFn?: typeof spawn;
  },
): Promise<ParseResult> {
  const pages = clampInteger(opts.pages, 8, 1, 20);
  const timeoutMs = positiveOption(opts.timeoutMs, 30_000);
  const maxOutputBytes = positiveOption(opts.maxOutputBytes, 1_000_000);
  const isTypeScriptEntry = import.meta.url.endsWith('.ts');
  const entry =
    opts.entry ??
    fileURLToPath(new URL(isTypeScriptEntry ? './parse-cli.ts' : './parse-cli.js', import.meta.url));
  const spawnFn = opts.spawnFn ?? spawn;
  const childEnv = { PATH: process.env.PATH ?? '' };
  const args = [
    '--max-old-space-size=256',
    ...(isTypeScriptEntry ? ['--import', 'tsx'] : []),
    entry,
    url,
    '--pages',
    String(pages),
  ];

  return new Promise<ParseResult>((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawnFn(process.execPath, args, {
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      reject(new Error('could not start parser'));
      return;
    }

    let settled = false;
    let outputBytes = 0;
    const output: Buffer[] = [];
    const finish = (error?: Error, result?: ParseResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(result!);
    };
    const killAndReject = (message: string): void => {
      child.kill('SIGKILL');
      finish(new Error(message));
    };
    const timer = setTimeout(() => killAndReject('parser timed out'), timeoutMs);

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      outputBytes += bytes.byteLength;
      if (outputBytes > maxOutputBytes) {
        killAndReject('parser output exceeded limit');
        return;
      }
      output.push(bytes);
    });
    child.stderr?.on('data', () => {});
    child.once('error', () => finish(new Error('could not start parser')));
    child.once('close', (code) => {
      if (settled) return;
      const text = Buffer.concat(output).toString('utf8');
      if (code !== 0) {
        finish(new Error(childError(text) ?? `parser exited with status ${code ?? 'unknown'}`));
        return;
      }
      let payload: unknown;
      try {
        payload = JSON.parse(text);
      } catch {
        finish(new Error('parser returned invalid JSON'));
        return;
      }
      if (isParseResult(payload)) {
        finish(undefined, payload);
        return;
      }
      finish(new Error(isRecord(payload) && typeof payload.error === 'string' ? shortMessage(payload.error) : 'parser returned invalid data'));
    });
  });
}

function acquireParserSlot(): Promise<void> {
  if (activeParserChildren < MAX_PARSER_CHILDREN) {
    activeParserChildren += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => queuedParserChildren.push(resolve));
}

function releaseParserSlot(): void {
  const next = queuedParserChildren.shift();
  if (next) next();
  else activeParserChildren -= 1;
}

function isParseResult(value: unknown): value is ParseResult {
  if (!isRecord(value)) return false;
  return (
    typeof value.url === 'string' &&
    typeof value.title === 'string' &&
    typeof value.markdown === 'string' &&
    typeof value.truncated === 'boolean' &&
    Array.isArray(value.pages) &&
    value.pages.every(
      (page) =>
        isRecord(page) &&
        typeof page.url === 'string' &&
        typeof page.title === 'string' &&
        typeof page.markdown === 'string',
    )
  );
}

function childError(text: string): string | null {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) && typeof value.error === 'string' ? shortMessage(value.error) : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function shortMessage(message: string): string {
  return message.replace(/\s+/g, ' ').trim().slice(0, 240) || 'parser failed';
}

function asciiSlug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function clampInteger(value: number | undefined, fallback: number, min: number, max: number): number {
  return Number.isFinite(value) ? Math.max(min, Math.min(max, Math.floor(value!))) : fallback;
}

function positiveOption(value: number | undefined, fallback: number): number {
  return Number.isFinite(value) ? Math.max(1, Math.floor(value!)) : fallback;
}
