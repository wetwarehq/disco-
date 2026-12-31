import type { IncomingMessage, ServerResponse } from 'node:http';
import { closeSync, fstatSync, lstatSync, openSync, readdirSync, readSync, type Dirent } from 'node:fs';
import { join, resolve } from 'node:path';
import type { KeySessions } from './activity-keys.js';
import { authorized, sendJson } from './shared.js';

const CHANNEL_ID = /^\d{1,24}$/;
const SNAPSHOT_NAME = /^([A-Za-z0-9_-]{1,32})\.txt$/;
const MAX_SESSIONS = 16;
const MAX_TEXT_BYTES = 64 * 1024;

export interface ActivityTerminalsDeps {
  token: string;
  allowedUsers: readonly string[];
  sessions: KeySessions;
  dataDir: string;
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
  let entries: Dirent[];
  try {
    if (lstatSync(directory).isSymbolicLink()) {
      sendJson(res, 200, { sessions: [] });
      return;
    }
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    sendJson(res, 200, { sessions: [] });
    return;
  }
  const files = entries
    .filter((entry) => entry.isFile() && SNAPSHOT_NAME.test(entry.name))
    .map((entry) => {
      const path = join(directory, entry.name);
      try {
        const info = lstatSync(path);
        if (!info.isFile()) return undefined;
        return { name: entry.name.slice(0, -4), path, mtimeMs: info.mtimeMs, updatedAt: info.mtime.toISOString() };
      } catch {
        return undefined;
      }
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)
    .sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name))
    .slice(0, MAX_SESSIONS);

  const sessions = files.flatMap((file) => {
    let descriptor: number | undefined;
    try {
      descriptor = openSync(file.path, 'r');
      const info = fstatSync(descriptor);
      if (!info.isFile()) return [];
      const size = Math.min(info.size, MAX_TEXT_BYTES);
      const buffer = Buffer.alloc(size);
      readSync(descriptor, buffer, 0, size, Math.max(0, info.size - size));
      return [{ name: file.name, text: buffer.toString('utf8'), updatedAt: file.updatedAt }];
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
  res.setHeader('cache-control', 'no-store');
  sendJson(res, 200, { sessions });
}
