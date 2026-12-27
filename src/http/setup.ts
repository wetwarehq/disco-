import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, dirname, join } from 'node:path';
import { sealIntoOpenBao, type OpenBaoConfig } from '../keystore/openbao.js';
import { sealInto } from '../keystore/store.js';

export const SETUP_KEYS = [
  'VERCEL_TOKEN',
  'DISCORD_CLIENT_SECRET_DISCO',
  'GITHUB_TOKEN',
  'COINBASE_API_KEY_NAME',
  'COINBASE_API_PRIVATE_KEY',
  'HYPERLIQUID_API_WALLET_PRIVATE_KEY',
  'HYPERLIQUID_ACCOUNT_ADDRESS',
  'KRAKEN_API_KEY',
  'KRAKEN_API_SECRET',
  'DISCO_WALLET_EVM_KEY',
  'DISCO_WALLET_SOLANA_KEY',
] as const;

type SetupKey = (typeof SETUP_KEYS)[number];

export interface SetupDeps {
  codeFile: string;
  secretsFile: string;
  keystoreFile?: string;
  openbao?: OpenBaoConfig;
  allowed: readonly string[];
  now?: () => number;
}

interface CodeRecord {
  hash: string;
  expiresAt: number;
  failedAttempts: number;
}

class SetupRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const MAX_BODY = 16 * 1024;
const MAX_FAILURES = 5;
const SECURITY_HEADERS = {
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'content-type': 'text/html; charset=utf-8',
};

function writePrivateFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`);
  try {
    writeFileSync(temporary, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    chmodSync(temporary, 0o600);
    renameSync(temporary, path);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {}
    throw error;
  }
}

function writeCodeRecord(path: string, record: CodeRecord): void {
  writePrivateFile(path, `${record.hash}:${record.expiresAt}:${record.failedAttempts}`);
}

export function issueCode(codeFile: string, ttlMs: number, now = Date.now()): string {
  const code = randomBytes(24).toString('base64url');
  const hash = createHash('sha256').update(code).digest('hex');
  writeCodeRecord(codeFile, { hash, expiresAt: now + ttlMs, failedAttempts: 0 });
  return code;
}

function readCodeRecord(path: string): CodeRecord | undefined {
  let content: string;
  try {
    content = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const fields = content.split(':');
  if (
    fields.length !== 3 ||
    !/^[a-f0-9]{64}$/.test(fields[0] ?? '') ||
    !Number.isSafeInteger(Number(fields[1])) ||
    !Number.isSafeInteger(Number(fields[2])) ||
    Number(fields[2]) < 0
  ) {
    return undefined;
  }
  return { hash: fields[0]!, expiresAt: Number(fields[1]), failedAttempts: Number(fields[2]) };
}

function removeCodeFile(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function consumeCodeFile(path: string): boolean {
  try {
    unlinkSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function restoreCodeRecord(path: string, record: CodeRecord, now: number): void {
  if (record.expiresAt <= now) return;
  try {
    writeFileSync(path, `${record.hash}:${record.expiresAt}:${record.failedAttempts}`, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
    chmodSync(path, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

function sendHtml(res: ServerResponse, status: number, content: string): void {
  res.writeHead(status, SECURITY_HEADERS);
  res.end(content);
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

function allowedKeys(deps: SetupDeps): SetupKey[] {
  const known = new Set<string>(SETUP_KEYS);
  return [...new Set(deps.allowed.filter((key): key is SetupKey => known.has(key)))];
}

function formHtml(allowed: readonly SetupKey[]): string {
  const fields = allowed
    .map(
      (key) =>
        `<label for="${escapeHtml(key)}">${escapeHtml(key)}<input id="${escapeHtml(key)}" name="${escapeHtml(key)}" type="password" autocomplete="new-password"></label>`,
    )
    .join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>Secure setup</title><style>body{font:16px system-ui,sans-serif;max-width:36rem;margin:3rem auto;padding:0 1rem}label{display:block;margin:1rem 0}input{box-sizing:border-box;display:block;width:100%;padding:.6rem;margin-top:.4rem}button{padding:.6rem 1rem}</style></head><body><main><h1>Secure setup</h1><form action="/setup" method="post" autocomplete="off"><label for="code">Setup code<input id="code" name="code" type="password" required autocomplete="off"></label>${fields}<button type="submit">Save secrets</button></form></main></body></html>`;
}

function messageHtml(message: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Secure setup</title></head><body><main><p>${escapeHtml(message)}</p></main></body></html>`;
}

function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk: Buffer | string) => {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += data.length;
      if (size > MAX_BODY) {
        tooLarge = true;
        chunks.length = 0;
      } else if (!tooLarge) {
        chunks.push(data);
      }
    });
    req.on('error', () => reject(new SetupRequestError(400, 'Invalid form submission')));
    req.on('aborted', () => reject(new SetupRequestError(400, 'Invalid form submission')));
    req.on('end', () => {
      if (tooLarge) {
        reject(new SetupRequestError(413, 'Request body too large'));
        return;
      }
      resolve(new URLSearchParams(Buffer.concat(chunks).toString('utf8')));
    });
  });
}

function validCode(record: CodeRecord, code: string): boolean {
  const expected = Buffer.from(record.hash, 'hex');
  const actual = createHash('sha256').update(code).digest();
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function mergeSecrets(path: string, values: ReadonlyMap<SetupKey, string>): void {
  if (values.size === 0) return;
  let existing = '';
  try {
    existing = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const lines = existing ? existing.split(/\r?\n/) : [];
  if (existing.endsWith('\n')) lines.pop();
  const replaced = new Set<string>(values.keys());
  const preserved = lines.filter((line) => {
    const separator = line.indexOf('=');
    return separator < 0 || !replaced.has(line.slice(0, separator));
  });
  const merged = [...preserved, ...[...values].map(([key, value]) => `${key}=${value}`)];
  writePrivateFile(path, `${merged.join('\n')}\n`);
}

function failureHtml(status: number): string {
  if (status === 403) return messageHtml('Code invalid or expired');
  if (status === 413) return messageHtml('Request body too large');
  if (status === 405) return messageHtml('Method not allowed');
  if (status === 400) return messageHtml('Invalid setup request');
  return messageHtml('Unable to save secrets');
}

export async function handleSetupRequest(req: IncomingMessage, res: ServerResponse, deps: SetupDeps): Promise<void> {
  const allowed = allowedKeys(deps);
  try {
    if (req.method === 'GET') {
      sendHtml(res, 200, formHtml(allowed));
      return;
    }
    if (req.method !== 'POST') {
      req.resume();
      sendHtml(res, 405, failureHtml(405));
      return;
    }
    const contentType = req.headers['content-type'];
    const mediaType = typeof contentType === 'string' ? contentType.split(';', 1)[0]?.trim().toLowerCase() : '';
    if (mediaType !== 'application/x-www-form-urlencoded') {
      req.resume();
      sendHtml(res, 400, failureHtml(400));
      return;
    }
    const form = await readForm(req);
    const record = readCodeRecord(deps.codeFile);
    if (!record || record.failedAttempts >= MAX_FAILURES || record.expiresAt <= (deps.now?.() ?? Date.now())) {
      removeCodeFile(deps.codeFile);
      sendHtml(res, 403, failureHtml(403));
      return;
    }
    const code = form.get('code') ?? '';
    if (!validCode(record, code)) {
      const failedAttempts = record.failedAttempts + 1;
      if (failedAttempts >= MAX_FAILURES) removeCodeFile(deps.codeFile);
      else writeCodeRecord(deps.codeFile, { ...record, failedAttempts });
      sendHtml(res, 403, failureHtml(403));
      return;
    }
    const values = new Map<SetupKey, string>();
    for (const key of allowed) {
      const raw = form.get(key) ?? '';
      if (raw.length > 4096 || raw.includes('\n') || raw.includes('\r') || raw.includes('\0')) {
        sendHtml(res, 400, messageHtml('Invalid secret value'));
        return;
      }
      const value = raw.trim();
      if (value) values.set(key, value);
    }
    if (!consumeCodeFile(deps.codeFile)) {
      sendHtml(res, 403, failureHtml(403));
      return;
    }
    try {
      if (deps.openbao) {
        await sealIntoOpenBao(deps.openbao, Object.fromEntries(values));
      } else if (deps.keystoreFile && existsSync(deps.keystoreFile)) {
        sealInto(deps.keystoreFile, Object.fromEntries(values));
      } else {
        mergeSecrets(deps.secretsFile, values);
      }
    } catch (error) {
      restoreCodeRecord(deps.codeFile, record, deps.now?.() ?? Date.now());
      throw error;
    }
    sendHtml(res, 200, messageHtml(`Saved: ${[...values.keys()].join(', ')}`));
  } catch (error) {
    const status = error instanceof SetupRequestError ? error.status : 500;
    sendHtml(res, status, failureHtml(status));
  }
}
