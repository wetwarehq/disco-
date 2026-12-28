import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Fetch } from '../context/github.js';
import { createLimiter } from '../taste/options.js';

/** Parallel submits race to refresh the CLI's shared login, and the losers fail as signed out. */
const submitLimit = createLimiter(1);

export interface OpenArtRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export type OpenArtRun = (
  bin: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
) => Promise<OpenArtRunResult>;

export interface OpenArtOpts {
  openartBin?: string;
  openartHome?: string;
  openartToken?: string;
  openartCredentialsPath?: string;
  fetchFn?: Fetch;
  run?: OpenArtRun;
  signal?: AbortSignal;
}

export interface OpenArtGeneration {
  media: 'image' | 'video';
  model: string;
  prompt: string;
  duration?: number;
  aspectRatio?: string;
  resolution?: string;
}

export interface OpenArtAsset {
  bytes: Buffer;
  url: string;
}

function openArtHome(opts: OpenArtOpts): string {
  return opts.openartHome ?? join(process.env.DATA_DIR ?? './data', 'openart');
}

export function hasOpenArtCredentials(opts: OpenArtOpts): boolean {
  if (opts.openartToken) return true;
  return existsSync(opts.openartCredentialsPath ?? join(openArtHome(opts), '.openart', 'cli-credentials.json'));
}

function childEnvironment(opts: OpenArtOpts): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'TMPDIR', 'LANG', 'LC_ALL']) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  env.HOME = openArtHome(opts);
  mkdirSync(env.HOME, { recursive: true });
  if (opts.openartToken) env.OPENART_TOKEN = opts.openartToken;
  return env;
}

function spawnOpenArt(bin: string, args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<OpenArtRunResult> {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let child;
    try {
      child = spawn(bin, args, {
        env,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      reject(error);
      return;
    }
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function redactToken(value: string, token?: string): string {
  return token ? value.split(token).join('[redacted]') : value;
}

function parseJsonOutput(stdout: string, provider: string): unknown {
  const trimmed = stdout.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const firstObject = trimmed.indexOf('{');
    const lastObject = trimmed.lastIndexOf('}');
    const firstArray = trimmed.indexOf('[');
    const lastArray = trimmed.lastIndexOf(']');
    const first = firstObject < 0 ? firstArray : firstArray < 0 ? firstObject : Math.min(firstObject, firstArray);
    const last = first === firstObject ? lastObject : lastArray;
    if (first >= 0 && last >= first) {
      try {
        return JSON.parse(trimmed.slice(first, last + 1));
      } catch {
        throw new Error(`${provider} returned invalid JSON`);
      }
    }
    throw new Error(`${provider} returned invalid JSON`);
  }
}

function historyId(stdout: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = parseJsonOutput(stdout, 'OpenArt submit');
  } catch {
    const plain = stdout.trim();
    return plain && !/[\r\n]/.test(plain) ? plain : undefined;
  }
  if (typeof parsed === 'string') return parsed || undefined;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
  const body = parsed as Record<string, unknown>;
  const data = typeof body.data === 'object' && body.data !== null ? (body.data as Record<string, unknown>) : {};
  const id = body.id ?? body.historyId ?? data.id ?? data.historyId;
  return typeof id === 'string' || typeof id === 'number' ? String(id) : undefined;
}

function videoUrls(value: unknown, found: string[] = []): string[] {
  if (typeof value === 'string') {
    if (value.startsWith('https://cdn.openart.ai/')) found.push(value);
    return found;
  }
  if (Array.isArray(value)) {
    for (const entry of value) videoUrls(entry, found);
  } else if (typeof value === 'object' && value !== null) {
    for (const entry of Object.values(value)) videoUrls(entry, found);
  }
  return found;
}

function resultUrl(value: unknown, extensions: string[]): string | undefined {
  const urls = videoUrls(value);
  return urls.find((url) => new RegExp(`\\.(?:${extensions.join('|')})(?:$|[?#])`, 'i').test(url)) ?? urls[0];
}

function checkCompletedResult(value: unknown, token?: string): void {
  const body = value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const data = body.data !== null && typeof body.data === 'object' && !Array.isArray(body.data)
    ? (body.data as Record<string, unknown>)
    : {};
  const status = body.status ?? body.task_status ?? data.status ?? data.task_status;
  if (typeof status === 'string' && ['failed', 'cancelled', 'canceled', 'expired', 'timeout', 'timed_out'].includes(status.toLowerCase())) {
    const reason = body.error ?? body.message ?? data.error ?? data.message ?? status;
    const message = typeof reason === 'string' ? reason : JSON.stringify(reason) ?? status;
    throw new Error(`OpenArt generation ${status}: ${redactToken(message, token)}`);
  }
  const error = body.error ?? data.error;
  if (error !== undefined && error !== null && error !== '') {
    const message = typeof error === 'string' ? error : JSON.stringify(error) ?? String(error);
    throw new Error(`OpenArt generation failed: ${redactToken(message, token)}`);
  }
}

async function runChecked(
  opts: OpenArtOpts,
  args: string[],
  phase: string,
): Promise<OpenArtRunResult> {
  let result: OpenArtRunResult;
  try {
    result = await (opts.run ?? spawnOpenArt)(
      opts.openartBin ?? 'openart',
      args,
      childEnvironment(opts),
      opts.signal,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(redactToken(message, opts.openartToken), { cause: error });
  }
  if (result.code !== 0) {
    const stderr = redactToken(result.stderr.trim(), opts.openartToken);
    throw new Error(stderr || `OpenArt ${phase} exited with status ${String(result.code)}`);
  }
  return result;
}

export async function generateOpenArtAsset(
  generation: OpenArtGeneration,
  opts: OpenArtOpts,
): Promise<OpenArtAsset> {
  if (!hasOpenArtCredentials(opts)) throw new Error('OpenArt credentials unavailable');
  const args = ['generate', generation.media, generation.prompt, '--model', generation.model.replace(/^openart\//, '')];
  if (generation.duration !== undefined) args.push('--duration', String(generation.duration));
  if (generation.aspectRatio) args.push('--aspect-ratio', generation.aspectRatio);
  if (generation.resolution) args.push('--resolution', generation.resolution);
  args.push('--async', '--json', '--no-input', '--quiet');

  const submit = await submitLimit(() => runChecked(opts, args, 'generation'));
  const id = historyId(submit.stdout);
  if (!id) throw new Error('OpenArt submit did not return a history id');

  const wait = await runChecked(
    opts,
    ['creation', 'wait', id, '--json', '--timeout', '15m', '--no-input', '--quiet'],
    'creation wait',
  );
  const result = parseJsonOutput(wait.stdout, 'OpenArt creation wait');
  checkCompletedResult(result, opts.openartToken);
  const url = resultUrl(result, generation.media === 'image' ? ['png', 'jpg', 'jpeg', 'webp'] : ['mp4', 'webm', 'mov']);
  if (!url) throw new Error('OpenArt generation completed without a result URL');

  const response = await (opts.fetchFn ?? fetch)(url, {
    redirect: 'error',
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  if (!response.ok) throw new Error(`OpenArt download HTTP ${response.status}`);
  return { bytes: Buffer.from(await response.arrayBuffer()), url };
}

export async function generateOpenArt(generation: OpenArtGeneration, opts: OpenArtOpts): Promise<Buffer> {
  return (await generateOpenArtAsset(generation, opts)).bytes;
}
