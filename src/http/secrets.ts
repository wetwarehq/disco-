import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { open, type SealedRecord } from '../keystore/seal.js';
import {
  listOpenBaoSecrets,
  readOpenBaoPublicKey,
  secretExists,
  writeSealedRecord,
  type OpenBaoConfig,
} from '../keystore/openbao.js';
import { SECRET_NAME, validRecord } from '../keystore/store.js';
import { fingerprint } from '../keystore/master.js';
import { authorized, HttpError, MAX_BODY, readJson, sendJson } from './shared.js';

export interface SecretsDeps {
  tokens: string[];
  openbao: OpenBaoConfig;
  privateKeyPath: string;
  log?: (msg: string, extra: object) => void;
}

const PROTECTED_NAMES = new Set([
  'HTTP_TOKEN',
  'HOOK_TOKEN',
  'APPS_PUBLISH_TOKEN',
  'LEDGER_SIGNING_KEY',
  'GITHUB_WEBHOOK_SECRET',
  'LINEAR_WEBHOOK_SECRET',
  'LUMA_WEBHOOK_SECRET',
  'BORE_SECRET',
]);
const PROTECTED_PREFIXES = ['DISCORD_TOKEN', 'DISCO_WALLET_', 'OPENBAO_', 'KEYSTORE_'];

export function protectedName(name: string): boolean {
  return PROTECTED_NAMES.has(name) || PROTECTED_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export async function handleSecretsRequest(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  deps: SecretsDeps | undefined,
): Promise<void> {
  if (!deps) {
    sendJson(res, 404, { error: 'not found' });
    return;
  }
  if (pathname === '/api/secrets/pubkey') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }
    const publicKey = await readOpenBaoPublicKey(deps.openbao);
    sendJson(res, 200, { publicKey, kem: publicKey.kem, fingerprint: fingerprint(publicKey) });
    return;
  }
  if (pathname !== '/api/secrets') {
    sendJson(res, 404, { error: 'not found' });
    return;
  }
  if (req.method !== 'GET' && req.method !== 'POST') {
    sendJson(res, 405, { error: 'method not allowed' });
    return;
  }
  if (!deps.tokens.some((token) => authorized(req, token))) {
    sendJson(res, 401, { error: 'unauthorized' });
    return;
  }
  if (req.method === 'GET') {
    sendJson(res, 200, { names: await listOpenBaoSecrets(deps.openbao) });
    return;
  }

  await storeSealedRecord(res, await readJson(req, MAX_BODY), deps, { overwrite: true });
}

export interface StorePolicy {
  /** Lets the request replace an existing secret by passing `overwrite: true`. */
  overwrite: boolean;
  allowName?: (name: string) => boolean;
  allowValue?: (value: string) => boolean;
  /** Names already supplied outside the store, whose value would win at startup. */
  shadowed?: (name: string) => boolean;
  existsError?: string;
  /** Recorded in the log; never the value. */
  by?: string;
  onStored?: (name: string) => void;
  responseExtra?: (name: string) => Record<string, unknown>;
}

export async function storeSealedRecord(
  res: ServerResponse,
  body: unknown,
  deps: Pick<SecretsDeps, 'openbao' | 'privateKeyPath' | 'log'>,
  policy: StorePolicy,
): Promise<void> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'invalid body');
  }
  const input = body as Record<string, unknown>;
  if ('value' in input || 'plaintext' in input) {
    sendJson(res, 400, { error: 'send a sealed record; seal client-side with GET /api/secrets/pubkey' });
    return;
  }
  const name = input.name;
  const record = input.record;
  if (typeof name !== 'string' || !SECRET_NAME.test(name) || !validRecord(record)) {
    sendJson(res, 400, { error: 'invalid name or sealed record' });
    return;
  }
  if (protectedName(name) || policy.allowName?.(name) === false) {
    sendJson(res, 403, { error: 'protected secret' });
    return;
  }
  if (input.overwrite !== undefined && typeof input.overwrite !== 'boolean') {
    sendJson(res, 400, { error: 'overwrite must be a boolean' });
    return;
  }
  const publicKey = await readOpenBaoPublicKey(deps.openbao);
  if (record.kem !== publicKey.kem) {
    sendJson(res, 400, { error: 'record KEM does not match store public key' });
    return;
  }
  let value: string;
  try {
    value = open(readFileSync(deps.privateKeyPath, 'utf8'), name, record as SealedRecord);
  } catch {
    sendJson(res, 400, { error: 'record does not open for this name' });
    return;
  }
  if (policy.allowValue?.(value) === false) {
    sendJson(res, 400, { error: 'invalid value' });
    return;
  }
  const overwrite = policy.overwrite && input.overwrite === true;
  const exists = policy.existsError ?? (policy.overwrite ? 'exists; pass overwrite: true' : 'exists');
  if (policy.shadowed?.(name)) {
    sendJson(res, 409, { error: 'set in env' });
    return;
  }
  if (!overwrite && (await secretExists(deps.openbao, name))) {
    sendJson(res, 409, { error: exists });
    return;
  }
  let result: Awaited<ReturnType<typeof writeSealedRecord>>;
  try {
    result = await writeSealedRecord(deps.openbao, name, record, { createOnly: !overwrite });
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'exists') {
      sendJson(res, 409, { error: exists });
      return;
    }
    throw error;
  }
  deps.log?.('secret stored', {
    name,
    created: result.created,
    ...(policy.by ? { by: policy.by, replaced: !result.created } : {}),
  });
  policy.onStored?.(name);
  sendJson(res, result.created ? 201 : 200, {
    ok: true,
    name,
    version: result.version,
    created: result.created,
    restartRequired: true,
    ...policy.responseExtra?.(name),
  });
}
