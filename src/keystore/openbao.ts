import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { open, publicFromPrivate, seal, type PublicKeyJson, type SealedRecord } from './seal.js';
import { SECRET_NAME, validPublicKey, validRecord } from './shared.js';

export interface OpenBaoConfig {
  addr: string;
  mount: string;
  path: string;
  namespace?: string;
  token?: string;
  tokenFile?: string;
  roleId?: string;
  secretId?: string;
  secretIdFile?: string;
  healthTimeoutMs?: number;
  pollIntervalMs?: number;
  fetchImpl?: typeof fetch;
}

interface OpenBaoResponse<T = unknown> {
  data?: T;
  auth?: { client_token?: string };
  errors?: string[];
}

interface Kv2ReadData<T = unknown> {
  data?: T;
  metadata?: { version?: number; destroyed?: boolean; deletion_time?: string };
}

interface MetaPayload {
  v: 1;
  publicKey: PublicKeyJson;
}

interface SecretPayload {
  v: 1;
  record: SealedRecord;
}

const SEGMENT_RE = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/;

function cleanSegment(value: string, label: string): string {
  const cleaned = value.trim().replace(/^\/+|\/+$/g, '');
  if (!cleaned || cleaned.includes('..') || !SEGMENT_RE.test(cleaned)) {
    throw new Error(`invalid OpenBao ${label} "${value}"`);
  }
  return cleaned;
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1';
}

function cleanAddr(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`invalid OPENBAO_ADDR "${value}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`unsupported OPENBAO_ADDR protocol "${parsed.protocol}"`);
  }
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
    throw new Error(`OPENBAO_ADDR must use https:// for non-loopback host "${parsed.hostname}"`);
  }
  return trimmed;
}

export function openBaoConfigFromEnv(env: NodeJS.ProcessEnv = process.env): OpenBaoConfig | undefined {
  const rawAddr = env.OPENBAO_ADDR?.trim();
  if (!rawAddr) return undefined;
  const addr = cleanAddr(rawAddr);
  const mount = cleanSegment(env.OPENBAO_MOUNT?.trim() || 'secret', 'mount');
  const path = cleanSegment(env.OPENBAO_PATH?.trim() || 'disco', 'path');
  const credDir = env.CREDENTIALS_DIRECTORY?.trim();
  const defaultTokenFile = credDir ? join(credDir, 'openbao.token') : undefined;
  const defaultSecretIdFile = credDir ? join(credDir, 'openbao.secret_id') : undefined;
  const tokenFile =
    env.OPENBAO_TOKEN_FILE?.trim() || (defaultTokenFile && existsSync(defaultTokenFile) ? defaultTokenFile : undefined);
  const secretIdFile =
    env.OPENBAO_SECRET_ID_FILE?.trim() ||
    (defaultSecretIdFile && existsSync(defaultSecretIdFile) ? defaultSecretIdFile : undefined);
  const rawTimeout = env.OPENBAO_HEALTH_TIMEOUT_MS?.trim();
  const healthTimeoutMs = rawTimeout ? Number(rawTimeout) : 5000;
  return {
    addr,
    mount,
    path,
    namespace: env.OPENBAO_NAMESPACE?.trim() || undefined,
    token: env.OPENBAO_TOKEN?.trim() || undefined,
    tokenFile,
    roleId: env.OPENBAO_ROLE_ID?.trim() || undefined,
    secretId: env.OPENBAO_SECRET_ID?.trim() || undefined,
    secretIdFile,
    healthTimeoutMs: Number.isFinite(healthTimeoutMs) && healthTimeoutMs >= 0 ? healthTimeoutMs : 5000,
  };
}

function readTrimmedFile(path: string, label: string): string {
  const value = readFileSync(path, 'utf8').trim();
  if (!value) throw new Error(`OpenBao ${label} file is empty`);
  return value;
}

function baseHeaders(config: OpenBaoConfig, token?: string): Record<string, string> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (token) headers['x-vault-token'] = token;
  if (config.namespace) headers['x-vault-namespace'] = config.namespace;
  return headers;
}

async function parseJsonBody<T>(response: Response): Promise<T | undefined> {
  const text = await response.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

function formatBaoError(status: number, body: OpenBaoResponse | undefined, context: string): string {
  const detail = Array.isArray(body?.errors) && body.errors.length > 0 ? `: ${body.errors.join('; ')}` : '';
  return `openbao ${context} failed (HTTP ${status})${detail}`;
}

function readinessSignal(config: OpenBaoConfig): AbortSignal {
  return AbortSignal.timeout(Math.min(2_147_483_647, Math.max(1, Math.floor(config.healthTimeoutMs ?? 5000))));
}

export async function waitForOpenBaoReady(config: OpenBaoConfig, signal = readinessSignal(config)): Promise<void> {
  const fetcher = config.fetchImpl ?? fetch;
  const timeoutMs = config.healthTimeoutMs ?? 5000;
  const pollMs = config.pollIntervalMs ?? 250;
  const deadline = Date.now() + timeoutMs;
  const url = `${config.addr}/v1/sys/health?standbyok=true`;

  let lastReason = 'unreachable';
  while (true) {
    try {
      signal.throwIfAborted();
      const response = await fetcher(url, {
        method: 'GET',
        headers: baseHeaders(config),
        signal,
      });
      // 200 = initialized & unsealed & active, 429 = unsealed & standby, 472/473 = DR/perf standby
      if (response.status === 200 || response.status === 429 || response.status === 472 || response.status === 473) {
        return;
      }
      if (response.status === 501) {
        throw new Error('openbao is not initialized (HTTP 501)');
      }
      lastReason = response.status === 503 ? 'sealed (HTTP 503)' : `unhealthy (HTTP ${response.status})`;
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('openbao is not initialized')) throw error;
      const isTimeout = error instanceof Error && error.name === 'TimeoutError';
      if (!isTimeout || lastReason === 'unreachable') {
        lastReason = error instanceof Error ? error.message : String(error);
      }
    }
    const sleepMs = Math.min(pollMs, deadline - Date.now());
    if (signal.aborted || sleepMs <= 0) {
      throw new Error(`openbao not ready at ${config.addr}: ${lastReason}`);
    }
    await new Promise((resolve) => setTimeout(resolve, sleepMs));
  }
}

export async function resolveOpenBaoToken(config: OpenBaoConfig, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const fetcher = config.fetchImpl ?? fetch;
  if (config.roleId) {
    const secretId = config.secretIdFile
      ? readTrimmedFile(config.secretIdFile, 'AppRole secret_id')
      : config.secretId;
    if (!secretId) {
      throw new Error('OPENBAO_ROLE_ID is set but no OPENBAO_SECRET_ID or OPENBAO_SECRET_ID_FILE is available');
    }
    const response = await fetcher(`${config.addr}/v1/auth/approle/login`, {
      method: 'POST',
      headers: { ...baseHeaders(config), 'content-type': 'application/json' },
      body: JSON.stringify({ role_id: config.roleId, secret_id: secretId }),
      signal: signal ?? null,
    });
    const body = await parseJsonBody<OpenBaoResponse>(response);
    if (!response.ok || !body?.auth?.client_token) {
      throw new Error(formatBaoError(response.status, body, 'AppRole login'));
    }
    return body.auth.client_token;
  }
  if (config.tokenFile) return readTrimmedFile(config.tokenFile, 'token');
  if (config.token) return config.token;
  throw new Error(
    'OpenBao auth not configured; set OPENBAO_TOKEN_FILE, ImportCredential=openbao.token, OPENBAO_TOKEN, or OPENBAO_ROLE_ID',
  );
}

function kvDataUrl(config: OpenBaoConfig, key: string): string {
  return `${config.addr}/v1/${config.mount}/data/${config.path}/${key}`;
}

function kvMetadataUrl(config: OpenBaoConfig, key: string): string {
  return `${config.addr}/v1/${config.mount}/metadata/${config.path}/${key}`;
}

function kvDeleteUrl(config: OpenBaoConfig, key: string): string {
  return `${config.addr}/v1/${config.mount}/delete/${config.path}/${key}`;
}

function kvMetadataListUrl(config: OpenBaoConfig): string {
  return `${config.addr}/v1/${config.mount}/metadata/${config.path}?list=true`;
}

export async function initOpenBaoStore(config: OpenBaoConfig, publicKey: PublicKeyJson): Promise<void> {
  if (!validPublicKey(publicKey)) throw new Error('invalid keystore public key');
  await waitForOpenBaoReady(config);
  const token = await resolveOpenBaoToken(config);
  const fetcher = config.fetchImpl ?? fetch;
  const response = await fetcher(kvDataUrl(config, '_meta'), {
    method: 'POST',
    headers: { ...baseHeaders(config, token), 'content-type': 'application/json' },
    body: JSON.stringify({
      options: { cas: 0 },
      data: { v: 1, publicKey } satisfies MetaPayload,
    }),
  });
  const body = await parseJsonBody<OpenBaoResponse>(response);
  if (!response.ok) {
    if (response.status === 400 && body?.errors?.some((item) => /check-and-set/i.test(item))) {
      throw new Error('refusing to overwrite an existing OpenBao keystore _meta record');
    }
    throw new Error(formatBaoError(response.status, body, 'init _meta'));
  }
}

export async function readOpenBaoPublicKey(config: OpenBaoConfig, token?: string, signal?: AbortSignal): Promise<PublicKeyJson> {
  signal?.throwIfAborted();
  const activeToken = token ?? (await resolveOpenBaoToken(config, signal));
  const fetcher = config.fetchImpl ?? fetch;
  const response = await fetcher(kvDataUrl(config, '_meta'), {
    method: 'GET',
    headers: baseHeaders(config, activeToken),
    signal: signal ?? null,
  });
  const body = await parseJsonBody<OpenBaoResponse<Kv2ReadData<MetaPayload>>>(response);
  if (response.status === 404) {
    throw new Error(`OpenBao keystore not initialized at ${config.mount}/${config.path}/_meta`);
  }
  if (!response.ok) {
    throw new Error(formatBaoError(response.status, body, 'read _meta'));
  }
  const payload = body?.data?.data;
  if (!payload || payload.v !== 1 || !validPublicKey(payload.publicKey)) {
    throw new Error('unsupported OpenBao keystore _meta record');
  }
  return payload.publicKey;
}

export async function listOpenBaoSecrets(config: OpenBaoConfig, token?: string, signal?: AbortSignal): Promise<string[]> {
  signal?.throwIfAborted();
  const activeToken = token ?? (await resolveOpenBaoToken(config, signal));
  const fetcher = config.fetchImpl ?? fetch;
  const response = await fetcher(kvMetadataListUrl(config), {
    method: 'GET',
    headers: baseHeaders(config, activeToken),
    signal: signal ?? null,
  });
  if (response.status === 404) return [];
  const body = await parseJsonBody<OpenBaoResponse<{ keys?: unknown }>>(response);
  if (!response.ok) {
    throw new Error(formatBaoError(response.status, body, 'list metadata'));
  }
  const rawKeys = Array.isArray(body?.data?.keys) ? body.data.keys : [];
  const names: string[] = [];
  for (const key of rawKeys) {
    if (typeof key !== 'string' || key === '_meta' || key.endsWith('/')) continue;
    if (!SECRET_NAME.test(key)) throw new Error(`invalid secret name "${key}" in OpenBao`);
    names.push(key);
  }
  return names.sort();
}

async function readSecretPayload(
  fetcher: typeof fetch,
  config: OpenBaoConfig,
  token: string,
  name: string,
): Promise<SecretPayload | undefined> {
  const response = await fetcher(kvDataUrl(config, name), {
    method: 'GET',
    headers: baseHeaders(config, token),
  });
  if (response.status === 404) return undefined;
  const body = await parseJsonBody<OpenBaoResponse<Kv2ReadData<SecretPayload>>>(response);
  if (!response.ok) return undefined;
  const payload = body?.data?.data;
  if (!payload || payload.v !== 1 || !validRecord(payload.record)) return undefined;
  return payload;
}

async function readSecretVersion(
  fetcher: typeof fetch,
  config: OpenBaoConfig,
  token: string,
  name: string,
): Promise<number | undefined> {
  const response = await fetcher(kvDataUrl(config, name), {
    method: 'GET',
    headers: baseHeaders(config, token),
  });
  if (!response.ok) return undefined;
  const body = await parseJsonBody<OpenBaoResponse<Kv2ReadData<SecretPayload>>>(response);
  return typeof body?.data?.metadata?.version === 'number' ? body.data.metadata.version : undefined;
}

export async function secretExists(config: OpenBaoConfig, name: string): Promise<boolean> {
  if (!SECRET_NAME.test(name)) throw new Error(`invalid secret name "${name}"`);
  const token = await resolveOpenBaoToken(config);
  return (await readSecretVersion(config.fetchImpl ?? fetch, config, token, name)) !== undefined;
}

export async function writeSealedRecord(
  config: OpenBaoConfig,
  name: string,
  record: SealedRecord,
  options: { createOnly?: boolean } = {},
): Promise<{ version?: number; created: boolean }> {
  if (!SECRET_NAME.test(name)) throw new Error(`invalid secret name "${name}"`);
  if (!validRecord(record)) throw new Error(`invalid sealed record for ${name}`);
  const token = await resolveOpenBaoToken(config);
  const fetcher = config.fetchImpl ?? fetch;
  const previousVersion = await readSecretVersion(fetcher, config, token, name);
  const response = await fetcher(kvDataUrl(config, name), {
    method: 'POST',
    headers: { ...baseHeaders(config, token), 'content-type': 'application/json' },
    body: JSON.stringify({
      ...(options.createOnly ? { options: { cas: 0 } } : {}),
      data: { v: 1, record } satisfies SecretPayload,
    }),
  });
  const body = await parseJsonBody<OpenBaoResponse<{ version?: number }>>(response);
  if (!response.ok) {
    const error = new Error(formatBaoError(response.status, body, `write ${name}`));
    if (response.status === 400 && body?.errors?.some((item) => /check-and-set/i.test(item))) {
      Object.assign(error, { code: 'exists' });
    }
    throw error;
  }
  return {
    ...(typeof body?.data?.version === 'number' ? { version: body.data.version } : {}),
    created: previousVersion === undefined,
  };
}

export async function sealIntoOpenBao(config: OpenBaoConfig, entries: Record<string, string>): Promise<void> {
  const pairs = Object.entries(entries);
  if (pairs.length === 0) return;
  for (const [name, value] of pairs) {
    if (!SECRET_NAME.test(name)) throw new Error(`invalid secret name "${name}"`);
    if (typeof value !== 'string') throw new Error(`invalid value for ${name}`);
  }
  await waitForOpenBaoReady(config);
  const token = await resolveOpenBaoToken(config);
  const publicKey = await readOpenBaoPublicKey(config, token);
  const fetcher = config.fetchImpl ?? fetch;
  const written: Array<{ name: string; previous?: SecretPayload; writtenVersion?: number }> = [];
  try {
    for (const [name, value] of pairs) {
      const previous = pairs.length > 1 ? await readSecretPayload(fetcher, config, token, name) : undefined;
      const record = seal(publicKey, name, value);
      const response = await fetcher(kvDataUrl(config, name), {
        method: 'POST',
        headers: { ...baseHeaders(config, token), 'content-type': 'application/json' },
        body: JSON.stringify({ data: { v: 1, record } satisfies SecretPayload }),
      });
      const body = await parseJsonBody<OpenBaoResponse<{ version?: number }>>(response);
      if (!response.ok) {
        throw new Error(formatBaoError(response.status, body, `write ${name}`));
      }
      const writtenVersion = typeof body?.data?.version === 'number' ? body.data.version : undefined;
      written.push({ name, previous, writtenVersion });
    }
  } catch (error) {
    for (const entry of written.reverse()) {
      try {
        if (entry.writtenVersion === undefined) continue;
        if (entry.previous) {
          await fetcher(kvDataUrl(config, entry.name), {
            method: 'POST',
            headers: { ...baseHeaders(config, token), 'content-type': 'application/json' },
            body: JSON.stringify({ options: { cas: entry.writtenVersion }, data: entry.previous }),
          });
        } else if (entry.writtenVersion === 1) {
          const currentVersion = await readSecretVersion(fetcher, config, token, entry.name);
          if (currentVersion === 1) {
            await fetcher(kvMetadataUrl(config, entry.name), {
              method: 'DELETE',
              headers: baseHeaders(config, token),
            });
          }
        } else {
          await fetcher(kvDeleteUrl(config, entry.name), {
            method: 'POST',
            headers: { ...baseHeaders(config, token), 'content-type': 'application/json' },
            body: JSON.stringify({ versions: [entry.writtenVersion] }),
          });
        }
      } catch {}
    }
    throw error;
  }
}

export async function openOpenBaoStore(config: OpenBaoConfig, privateKey: string): Promise<Record<string, string>> {
  const signal = readinessSignal(config);
  await waitForOpenBaoReady(config, signal);
  const token = await resolveOpenBaoToken(config, signal);
  const publicKey = await readOpenBaoPublicKey(config, token, signal);
  const derived = publicFromPrivate(privateKey);
  if (
    derived.v !== publicKey.v ||
    derived.kem !== publicKey.kem ||
    derived.x25519 !== publicKey.x25519 ||
    derived.mlkem !== publicKey.mlkem
  ) {
    throw new Error('keystore private key does not match OpenBao store public key');
  }
  const names = await listOpenBaoSecrets(config, token, signal);
  const fetcher = config.fetchImpl ?? fetch;
  const values: Record<string, string> = {};
  for (const name of names) {
    signal.throwIfAborted();
    const response = await fetcher(kvDataUrl(config, name), {
      method: 'GET',
      headers: baseHeaders(config, token),
      signal,
    });
    if (response.status === 404) continue;
    const body = await parseJsonBody<OpenBaoResponse<Kv2ReadData<SecretPayload>>>(response);
    if (!response.ok) {
      throw new Error(formatBaoError(response.status, body, `read ${name}`));
    }
    const payload = body?.data?.data;
    if (!payload || payload.v !== 1 || !validRecord(payload.record)) {
      throw new Error(`invalid sealed record for ${name} in OpenBao`);
    }
    values[name] = open(privateKey, name, payload.record);
  }
  signal.throwIfAborted();
  return values;
}
