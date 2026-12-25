import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Runtime } from '../fleet/config.js';
import type { Task } from '../router/task.js';

export interface FrontendEnv {
  workPath: string;
  appDir: string;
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

export function isFrontend(task: Task): boolean {
  return task === 'simulation' || task === 'representation';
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
  const frontendsDir = join(rt.dataDir, 'frontends');
  const snapshot = join(frontendsDir, workdir);
  rmSync(snapshot, { recursive: true, force: true });
  mkdirSync(frontendsDir, { recursive: true });
  copyDirectory(appDir, snapshot, true);
}
