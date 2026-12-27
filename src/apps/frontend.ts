import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { MAX_APP_BYTES, MAX_APP_FILES } from './publish.js';
import type { Runtime } from '../fleet/config.js';
import type { Task } from '../router/task.js';

export interface FrontendEnv {
  workPath: string;
  appDir: string;
}

interface SnapshotFile {
  absolute: string;
  relative: string;
}

function copyDirectory(source: string, destination: string, skipDotfiles: boolean): void {
  if (!existsSync(source) || !lstatSync(source).isDirectory()) return;
  mkdirSync(destination, { recursive: true });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    if ((skipDotfiles && entry.name.startsWith('.')) || entry.isSymbolicLink()) continue;
    const from = join(source, entry.name);
    const to = join(destination, entry.name);
    if (entry.isDirectory()) {
      copyDirectory(from, to, skipDotfiles);
    } else if (entry.isFile()) {
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(from, to);
    }
  }
}

function snapshotFiles(dir: string): SnapshotFile[] {
  const root = resolve(dir);
  if (!existsSync(root) || !lstatSync(root).isDirectory()) return [];
  const files: SnapshotFile[] = [];
  const pending = [root];
  let totalBytes = 0;
  while (pending.length > 0) {
    const current = pending.pop()!;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
      const absolute = join(current, entry.name);
      const info = lstatSync(absolute);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) {
        pending.push(absolute);
      } else if (info.isFile()) {
        files.push({ absolute, relative: relative(root, absolute) });
        totalBytes += info.size;
        if (files.length > MAX_APP_FILES || totalBytes > MAX_APP_BYTES) {
          throw new Error('app too large to snapshot');
        }
      }
    }
  }
  return files;
}

export function isFrontend(task: Task): boolean {
  return task === 'simulation' || task === 'representation';
}

export function ephemeralFrontendResponse(task: Task): string | null {
  return isFrontend(task)
    ? "Temp mode doesn't build apps, since nothing is kept. Send it without the '.' prefix in a server channel."
    : null;
}

export async function withFrontendEnv<T>(
  rt: Runtime,
  workdir: string,
  fn: (env: FrontendEnv) => Promise<T>,
): Promise<T> {
  const tempRoot = resolve(rt.dataDir, 'tmp');
  mkdirSync(tempRoot, { recursive: true });
  const workPath = mkdtempSync(join(tempRoot, `${workdir}-`));
  const appDir = join(workPath, 'public-app');
  try {
    const snapshot = join(rt.dataDir, 'frontends', workdir);
    if (existsSync(snapshot)) copyDirectory(snapshot, appDir, false);
    return await fn({ workPath, appDir });
  } finally {
    rmSync(workPath, { recursive: true, force: true });
  }
}

export async function withFrontendSandbox<T>(
  rt: Runtime,
  workdir: string,
  fn: (env: FrontendEnv) => Promise<T>,
): Promise<T | null> {
  if (!rt.frontendSandboxImage) return null;
  return withFrontendEnv(rt, workdir, fn);
}

export function saveSnapshot(rt: Runtime, workdir: string, appDir: string): void {
  const files = snapshotFiles(appDir);
  const frontendsDir = join(rt.dataDir, 'frontends');
  const snapshot = join(frontendsDir, workdir);
  rmSync(snapshot, { recursive: true, force: true });
  mkdirSync(frontendsDir, { recursive: true });
  for (const file of files) {
    const destination = join(snapshot, file.relative);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(file.absolute, destination);
  }
}
