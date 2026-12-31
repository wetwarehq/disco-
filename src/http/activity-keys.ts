import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readOpenBaoPublicKey, type OpenBaoConfig } from '../keystore/openbao.js';
import { storeSealedRecord } from './secrets.js';
import { authorized, MAX_BODY, readJson, sendJson } from './shared.js';

const DISCORD_API = 'https://discord.com/api/v10';
const SESSION_TTL_MS = 5 * 60_000;
const MAX_SESSIONS = 100;
const MAX_LOGINS_PER_MINUTE = 20;
/** Keeps a distributed flood from getting the bot's own address rate limited by Discord. */
const MAX_TOTAL_LOGINS_PER_MINUTE = 200;
const LOGIN_WINDOW_MS = 60_000;
const MAX_CODE_BODY = 4 * 1024;
const DISCORD_TIMEOUT_MS = 8_000;

/** Sealed names become environment variables, so the Activity may only add credentials, not settings such as NODE_OPTIONS. */
const CREDENTIAL_NAME = /^[A-Z][A-Z0-9_]{0,59}_(?:KEY|TOKEN|SECRET|PASSWORD)$/;
const CREDENTIAL_VALUE = /^[\x21-\x7e]{1,4096}$/;

export class KeySessions {
  private sessions = new Map<string, { userId: string; expiresAt: number }>();
  private logins = new Map<string, number[]>();

  constructor(private now: () => number = Date.now) {}

  /** Counted per client first, so one caller cannot use up everyone's logins. */
  takeLoginSlot(client: string): boolean {
    const now = this.now();
    let total = 0;
    for (const [key, times] of this.logins) {
      const live = times.filter((at) => now - at < LOGIN_WINDOW_MS);
      if (live.length > 0) this.logins.set(key, live);
      else this.logins.delete(key);
      total += live.length;
    }
    const recent = this.logins.get(client) ?? [];
    if (recent.length >= MAX_LOGINS_PER_MINUTE || total >= MAX_TOTAL_LOGINS_PER_MINUTE) return false;
    this.logins.set(client, [...recent, now]);
    return true;
  }

  open(userId: string): string {
    const now = this.now();
    for (const [key, session] of this.sessions) if (session.expiresAt <= now) this.sessions.delete(key);
    if (this.sessions.size >= MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value!);
    const token = randomBytes(32).toString('base64url');
    this.sessions.set(digest(token), { userId, expiresAt: now + SESSION_TTL_MS });
    return token;
  }

  user(token: string): string | null {
    const session = this.sessions.get(digest(token));
    return session && session.expiresAt > this.now() ? session.userId : null;
  }
}

function digest(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export interface ActivityKeysDeps {
  /** Shared with the Activity Worker, which is the only caller. */
  token: string;
  clientId: string;
  clientSecret: string;
  allowedUsers: readonly string[];
  openbao: OpenBaoConfig;
  privateKeyPath: string;
  sessions: KeySessions;
  storeNames: ReadonlySet<string>;
  onStored?: (name: string) => 'scheduled' | 'manual';
  fetchImpl?: typeof fetch;
  log?: (msg: string, extra: object) => void;
}

async function discordUser(code: string, deps: ActivityKeysDeps): Promise<string | null> {
  const fetcher = deps.fetchImpl ?? fetch;
  const signal = AbortSignal.timeout(DISCORD_TIMEOUT_MS);
  const exchange = await fetcher(`${DISCORD_API}/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: deps.clientId,
      client_secret: deps.clientSecret,
      grant_type: 'authorization_code',
      code,
    }),
    signal,
  });
  if (!exchange.ok) return null;
  const { access_token: accessToken } = (await exchange.json()) as { access_token?: unknown };
  if (typeof accessToken !== 'string') return null;
  const me = await fetcher(`${DISCORD_API}/users/@me`, {
    headers: { authorization: `Bearer ${accessToken}` },
    signal,
  });
  if (!me.ok) return null;
  const { id } = (await me.json()) as { id?: unknown };
  return typeof id === 'string' && /^\d+$/.test(id) ? id : null;
}

export async function handleActivityKeysRequest(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  deps: ActivityKeysDeps | undefined,
): Promise<void> {
  if (!deps) {
    sendJson(res, 404, { error: 'not found' });
    return;
  }
  if (!authorized(req, deps.token)) {
    sendJson(res, 401, { error: 'unauthorized' });
    return;
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'method not allowed' });
    return;
  }

  if (pathname === '/activity/keys/session') {
    const body = await readJson(req, MAX_CODE_BODY);
    const code = body && typeof body === 'object' && 'code' in body ? body.code : undefined;
    if (typeof code !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(code)) {
      sendJson(res, 400, { error: 'invalid code' });
      return;
    }
    const client = req.headers['x-client-ip'];
    if (!deps.sessions.takeLoginSlot(typeof client === 'string' ? client : '')) {
      sendJson(res, 429, { error: 'too many logins' });
      return;
    }
    let userId: string | null;
    try {
      userId = await discordUser(code, deps);
    } catch {
      sendJson(res, 502, { error: 'Discord login unavailable' });
      return;
    }
    if (!userId) {
      sendJson(res, 401, { error: 'Discord login failed' });
      return;
    }
    if (!deps.allowedUsers.includes(userId)) {
      deps.log?.('activity key login refused', { userId });
      sendJson(res, 403, { error: 'not allowed' });
      return;
    }
    const publicKey = await readOpenBaoPublicKey(deps.openbao);
    sendJson(res, 200, { session: deps.sessions.open(userId), publicKey });
    return;
  }

  const header = req.headers['x-key-session'];
  const userId = typeof header === 'string' ? deps.sessions.user(header) : null;
  if (!userId) {
    sendJson(res, 401, { error: 'session expired' });
    return;
  }
  let restart: 'scheduled' | 'manual' = 'manual';
  await storeSealedRecord(res, await readJson(req, MAX_BODY), deps, {
    overwrite: true,
    existsError: 'exists',
    allowName: (name) => CREDENTIAL_NAME.test(name),
    allowValue: (value) => CREDENTIAL_VALUE.test(value),
    shadowed: (name) => process.env[name] !== undefined && !deps.storeNames.has(name),
    by: userId,
    onStored: (name) => {
      restart = deps.onStored?.(name) ?? 'manual';
    },
    responseExtra: () => ({ restart }),
  });
}
