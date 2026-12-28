import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import type { Runtime } from '../fleet/config.js';

export const MAX_APP_FILES = 300;
export const MAX_APP_BYTES = 25 * 1024 * 1024;
export const PUBLISH_TIMEOUT_MS = 15_000;
const UPLOAD_CONCURRENCY = 8;

interface AppFile {
  absolute: string;
  relative: string;
}

const UPLOAD_TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  wasm: 'application/wasm',
  glb: 'model/gltf-binary',
  gltf: 'model/gltf+json',
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
  woff2: 'font/woff2',
  txt: 'text/plain; charset=utf-8',
};

function filesUnder(dir: string): AppFile[] {
  const root = resolve(dir);
  if (!existsSync(root) || !lstatSync(root).isDirectory()) return [];
  const files: AppFile[] = [];
  const pending = [root];
  while (pending.length > 0) {
    const current = pending.pop()!;
    const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
      const absolute = join(current, entry.name);
      if (entry.isDirectory()) {
        pending.push(absolute);
      } else if (entry.isFile()) {
        files.push({
          absolute,
          relative: relative(root, absolute).split(sep).join('/'),
        });
      }
    }
  }
  return files.sort((a, b) => (a.relative < b.relative ? -1 : a.relative > b.relative ? 1 : 0));
}

export function appHash(dir: string): string | null {
  const files = filesUnder(dir);
  if (!files.some((file) => file.relative === 'index.html')) return null;
  const hash = createHash('sha256');
  for (const file of files) {
    hash.update(file.relative);
    hash.update('\0');
    hash.update(readFileSync(file.absolute));
    hash.update('\0');
  }
  return hash.digest('hex');
}

function uploadContentType(file: string): string {
  const extension = file.split('.').at(-1)?.toLowerCase() ?? '';
  return UPLOAD_TYPES[extension] ?? 'application/octet-stream';
}

function baseUrl(rt: Runtime): string {
  return rt.appsUrl.replace(/\/+$/, '');
}

export async function publishApp(
  rt: Runtime,
  workdirName: string,
  dir: string,
  hash: string,
  fetchFn: typeof fetch = fetch,
  timeoutMs: number = PUBLISH_TIMEOUT_MS,
): Promise<{ id: string; url: string; files: number }> {
  if (!rt.appsToken) throw new Error('apps: publishing is disabled');
  const files = filesUnder(dir);
  if (files.length > MAX_APP_FILES) throw new Error('apps: too large');
  let totalBytes = 0;
  for (const file of files) {
    totalBytes += statSync(file.absolute).size;
    if (totalBytes > MAX_APP_BYTES) throw new Error('apps: too large');
  }
  const name = workdirName.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 60);
  const id = `${name}-${hash.slice(0, 10)}`;
  const base = baseUrl(rt);
  for (let i = 0; i < files.length; i += UPLOAD_CONCURRENCY) {
    const batch = files.slice(i, i + UPLOAD_CONCURRENCY);
    await Promise.all(
      batch.map(async (file) => {
        const path = file.relative.split('/').map(encodeURIComponent).join('/');
        const response = await fetchFn(`${base}/api/apps/${id}/${path}`, {
          method: 'PUT',
          headers: {
            authorization: `Bearer ${rt.appsToken}`,
            'content-type': uploadContentType(file.relative),
          },
          body: readFileSync(file.absolute),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok) throw new Error(`apps: upload failed (${response.status})`);
      }),
    );
  }
  return { id, url: `${base}/a/${id}/`, files: files.length };
}

export async function setChannelApp(
  rt: Runtime,
  channelId: string,
  id: string,
  fetchFn: typeof fetch = fetch,
  timeoutMs: number = PUBLISH_TIMEOUT_MS,
): Promise<void> {
  if (!rt.appsToken) throw new Error('apps: publishing is disabled');
  const response = await fetchFn(`${baseUrl(rt)}/api/channels/${encodeURIComponent(channelId)}`, {
    method: 'PUT',
    headers: {
      authorization: `Bearer ${rt.appsToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ app: id }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`apps: channel update failed (${response.status})`);
}
