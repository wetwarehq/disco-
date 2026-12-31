import type { IncomingMessage, ServerResponse } from 'node:http';
import { execFile } from 'node:child_process';
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
  unlinkSync,
  type Dirent,
} from 'node:fs';
import { join, resolve } from 'node:path';
import type { KeySessions } from './activity-keys.js';
import { authorized, sendJson } from './shared.js';

const CHANNEL_ID = /^\d{1,24}$/;
const LABEL = /^[0-9a-f]{12}$/;
const SNAPSHOT_NAME = /^([A-Za-z0-9_-]{1,32})\.txt$/;
const SESSION_NAME = /^[A-Za-z0-9_-]{1,32}$/;
const MAX_SESSIONS = 16;
const MAX_TEXT_BYTES = 64 * 1024;

export interface ActivityTerminalsDeps {
  token: string;
  allowedUsers: readonly string[];
  sessions: KeySessions;
  dataDir: string;
  sandboxed: boolean;
  runTmux?: (label: string, args: string[]) => Promise<string>;
}

function execTmux(label: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('tmux', ['-L', label, ...args], { timeout: 2000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        const failure = new Error(stderr.trim() || error.message);
        reject(failure);
      } else {
        resolve(stdout);
      }
    });
  });
}

function isServerGone(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /no server running|error connecting to .*no such file or directory/i.test(error.message);
}

function sessionNames(output: string): string[] {
  return output
    .trim()
    .split('\n')
    .filter((name) => SESSION_NAME.test(name));
}

function labelDirectories(directory: string): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && LABEL.test(entry.name))
    .map((entry) => entry.name)
    .filter((label) => {
      try {
        return lstatSync(join(directory, label)).isDirectory();
      } catch {
        return false;
      }
    })
    .sort();
}

function removeStaleSnapshots(directory: string, liveNames: ReadonlySet<string>): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const match = SNAPSHOT_NAME.exec(entry.name);
    if (entry.isFile() && match && !liveNames.has(match[1]!)) {
      try {
        unlinkSync(join(directory, entry.name));
      } catch {}
    }
  }
}

function cappedText(text: string): string {
  const buffer = Buffer.from(text);
  return buffer.subarray(Math.max(0, buffer.length - MAX_TEXT_BYTES)).toString('utf8');
}

async function liveSessions(
  deps: ActivityTerminalsDeps,
  channelDirectory: string,
  labels: string[],
): Promise<{ id: string; name: string; text: string; updatedAt: string }[]> {
  const invoke = deps.runTmux ?? execTmux;
  const sessions: { id: string; name: string; text: string; updatedAt: string }[] = [];
  for (const label of labels) {
    const directory = join(channelDirectory, label);
    let names: string[];
    try {
      names = sessionNames(await invoke(label, ['list-sessions', '-F', '#{session_name}']));
    } catch (error) {
      if (isServerGone(error)) rmSync(directory, { recursive: true, force: true });
      continue;
    }
    removeStaleSnapshots(directory, new Set(names));
    for (const name of names) {
      try {
        const text = await invoke(label, ['capture-pane', '-p', '-J', '-t', `=${name}:`, '-S', '-200']);
        sessions.push({
          id: `${label}/${name}`,
          name,
          text: cappedText(text),
          updatedAt: new Date().toISOString(),
        });
      } catch (error) {
        if (isServerGone(error)) {
          rmSync(directory, { recursive: true, force: true });
          break;
        }
      }
    }
  }
  return sessions.slice(0, MAX_SESSIONS);
}

function snapshotSessions(
  channelDirectory: string,
  labels: string[],
): { id: string; name: string; path: string; mtimeMs: number }[] {
  const files = labels.flatMap((label) => {
    const directory = join(channelDirectory, label);
    let entries: Dirent[];
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return [];
    }
    return entries.flatMap((entry) => {
      const match = SNAPSHOT_NAME.exec(entry.name);
      if (!entry.isFile() || !match) return [];
      const path = join(directory, entry.name);
      try {
        const info = lstatSync(path);
        return info.isFile() ? [{ id: `${label}/${match[1]}`, name: match[1]!, path, mtimeMs: info.mtimeMs }] : [];
      } catch {
        return [];
      }
    });
  });
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs || a.id.localeCompare(b.id)).slice(0, MAX_SESSIONS);
}

function readSnapshotSessions(
  files: ReturnType<typeof snapshotSessions>,
): { id: string; name: string; text: string; updatedAt: string }[] {
  return files.flatMap((file) => {
    let descriptor: number | undefined;
    try {
      descriptor = openSync(file.path, constants.O_RDONLY | constants.O_NOFOLLOW);
      const info = fstatSync(descriptor);
      if (!info.isFile()) return [];
      const size = Math.min(info.size, MAX_TEXT_BYTES);
      const buffer = Buffer.alloc(size);
      readSync(descriptor, buffer, 0, size, Math.max(0, info.size - size));
      return [{ id: file.id, name: file.name, text: buffer.toString('utf8'), updatedAt: info.mtime.toISOString() }];
    } catch {
      return [];
    } finally {
      if (descriptor !== undefined) {
        try {
          closeSync(descriptor);
        } catch {}
      }
    }
  });
}

export async function handleActivityTerminalsRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ActivityTerminalsDeps | undefined,
): Promise<void> {
  if (!deps || deps.allowedUsers.length === 0) {
    sendJson(res, 404, { error: 'not found' });
    return;
  }
  if (!authorized(req, deps.token)) {
    sendJson(res, 401, { error: 'unauthorized' });
    return;
  }
  if (req.method !== 'GET') {
    res.setHeader('allow', 'GET');
    sendJson(res, 405, { error: 'method not allowed' });
    return;
  }
  const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
  const channel = query.get('channel') ?? '';
  if (!CHANNEL_ID.test(channel)) {
    sendJson(res, 400, { error: 'invalid channel' });
    return;
  }
  const sessionHeader = req.headers['x-key-session'];
  const userId = typeof sessionHeader === 'string' ? deps.sessions.user(sessionHeader) : null;
  if (!userId) {
    sendJson(res, 401, { error: 'session expired' });
    return;
  }
  if (!deps.allowedUsers.includes(userId)) {
    sendJson(res, 403, { error: 'not allowed' });
    return;
  }

  const directory = resolve(deps.dataDir, 'terminals', channel);
  let isDirectory = false;
  try {
    isDirectory = lstatSync(directory).isDirectory();
  } catch {}
  if (!isDirectory) {
    res.setHeader('cache-control', 'no-store');
    sendJson(res, 200, { sessions: [] });
    return;
  }
  const labels = labelDirectories(directory);
  const sessions = deps.sandboxed
    ? readSnapshotSessions(snapshotSessions(directory, labels))
    : await liveSessions(deps, directory, labels);
  res.setHeader('cache-control', 'no-store');
  sendJson(res, 200, { sessions });
}
