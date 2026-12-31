import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fchownSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { openOpenBaoStore, openBaoConfigFromEnv, type OpenBaoConfig } from './openbao.js';
import { KEM, MASTER_KEM, open, publicFromPrivate, seal, type PublicKeyJson, type SealedRecord } from './seal.js';

export const SECRET_NAME = /^[A-Z][A-Z0-9_]*$/;

export interface KeystoreStore {
  v: 1;
  publicKey: PublicKeyJson;
  secrets: Record<string, SealedRecord>;
}

export interface StoreWriteOptions {
  getuid?: () => number | undefined;
  fchown?: typeof fchownSync;
  tempName?: string;
}

export function validPublicKey(value: unknown): value is PublicKeyJson {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<PublicKeyJson>;
  return (
    candidate.v === 1 &&
    (candidate.kem === KEM || candidate.kem === MASTER_KEM) &&
    typeof candidate.x25519 === 'string' &&
    typeof candidate.mlkem === 'string'
  );
}

export function validRecord(value: unknown): value is SealedRecord {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<SealedRecord>;
  return (
    candidate.v === 1 &&
    (candidate.kem === KEM || candidate.kem === MASTER_KEM) &&
    typeof candidate.epk === 'string' &&
    typeof candidate.ct === 'string' &&
    typeof candidate.iv === 'string' &&
    typeof candidate.tag === 'string' &&
    typeof candidate.data === 'string'
  );
}

function requireName(name: string): void {
  if (!SECRET_NAME.test(name)) throw new Error(`invalid secret name "${name}"`);
}

function writeAll(fd: number, content: Buffer): void {
  let offset = 0;
  while (offset < content.length) {
    const written = Number(writeSync(fd, content, offset, content.length - offset));
    if (written === 0) throw new Error('unable to write keystore temp file');
    offset += written;
  }
}

function lstatIfExists(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

function writeStore(path: string, store: KeystoreStore, options: StoreWriteOptions = {}): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const existing = lstatIfExists(path);
  const temporary = join(dirname(path), options.tempName ?? `.${randomBytes(12).toString('hex')}.keystore.tmp`);
  let fd: number | undefined;
  try {
    try {
      fd = openSync(
        temporary,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      writeAll(fd, Buffer.from(JSON.stringify(store), 'utf8'));
      fchmodSync(fd, 0o600);
      if (existing && (options.getuid ?? (() => process.getuid?.()))() === 0) {
        (options.fchown ?? fchownSync)(fd, existing.uid, existing.gid);
      }
      fsyncSync(fd);
    } finally {
      if (fd !== undefined) {
        const fileDescriptor = fd;
        fd = undefined;
        closeSync(fileDescriptor);
      }
    }
    renameSync(temporary, path);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {}
    throw error;
  }
}

export function createEmptyStore(path: string, publicKey: PublicKeyJson): void {
  if (!validPublicKey(publicKey)) throw new Error('invalid keystore public key');
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = join(dirname(path), `.${randomBytes(12).toString('hex')}.keystore.tmp`);
  let fd: number | undefined;
  try {
    try {
      fd = openSync(
        temporary,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      writeAll(fd, Buffer.from(JSON.stringify({ v: 1, publicKey, secrets: {} }), 'utf8'));
      fchmodSync(fd, 0o600);
      fsyncSync(fd);
    } finally {
      if (fd !== undefined) {
        const fileDescriptor = fd;
        fd = undefined;
        closeSync(fileDescriptor);
      }
    }
    linkSync(temporary, path);
    unlinkSync(temporary);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {}
    throw error;
  }
}

export function readStore(path: string): KeystoreStore {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error('invalid keystore store');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid keystore store');
  const candidate = value as { v?: unknown; publicKey?: unknown; secrets?: unknown };
  if (candidate.v !== 1 || !validPublicKey(candidate.publicKey)) throw new Error('unsupported keystore store');
  if (!candidate.secrets || typeof candidate.secrets !== 'object' || Array.isArray(candidate.secrets)) {
    throw new Error('invalid keystore secrets');
  }
  const secrets: Record<string, SealedRecord> = {};
  for (const [name, record] of Object.entries(candidate.secrets)) {
    requireName(name);
    if (!validRecord(record)) throw new Error(`invalid sealed record for ${name}`);
    secrets[name] = record;
  }
  return { v: 1, publicKey: candidate.publicKey, secrets };
}

export function sealInto(storePath: string, entries: Record<string, string>, options?: StoreWriteOptions): void {
  const store = readStore(storePath);
  const secrets = { ...store.secrets };
  for (const [name, value] of Object.entries(entries)) {
    requireName(name);
    if (typeof value !== 'string') throw new Error(`invalid value for ${name}`);
    secrets[name] = seal(store.publicKey, name, value);
  }
  if (Object.keys(entries).length > 0) writeStore(storePath, { ...store, secrets }, options);
}

export function openStore(storePath: string, privateKey: string): Record<string, string> {
  const store = readStore(storePath);
  const derived = publicFromPrivate(privateKey);
  if (
    derived.v !== store.publicKey.v ||
    derived.kem !== store.publicKey.kem ||
    derived.x25519 !== store.publicKey.x25519 ||
    derived.mlkem !== store.publicKey.mlkem
  ) {
    throw new Error('keystore private key does not match store public key');
  }
  const values: Record<string, string> = {};
  for (const [name, record] of Object.entries(store.secrets)) values[name] = open(privateKey, name, record);
  return values;
}

export function keystorePath(env: NodeJS.ProcessEnv): string {
  return env.KEYSTORE_FILE || join(env.DATA_DIR ?? './data', 'keystore.sealed');
}

export function privateKeyPath(env: NodeJS.ProcessEnv): string | undefined {
  if (env.CREDENTIALS_DIRECTORY) {
    const credPath = join(env.CREDENTIALS_DIRECTORY, 'disco.keystore.key');
    if (existsSync(credPath) || !existsSync(env.CREDENTIALS_DIRECTORY) || !env.KEYSTORE_KEY_FILE) {
      return credPath;
    }
  }
  return env.KEYSTORE_KEY_FILE || undefined;
}

export async function applyKeystore(
  env: NodeJS.ProcessEnv = process.env,
  log: (line: string) => void = (line) => console.log(line),
  options: { openbao?: OpenBaoConfig } = {},
): Promise<{ loaded: string[] }> {
  const baoConfig = options.openbao ?? openBaoConfigFromEnv(env);
  if (baoConfig) {
    const keyPath = privateKeyPath(env);
    if (!keyPath) {
      throw new Error(
        'OpenBao keystore is configured but no private key is available; configure ImportCredential or KEYSTORE_KEY_FILE',
      );
    }
    const values = await openOpenBaoStore(baoConfig, readFileSync(keyPath, 'utf8'));
    const names = Object.keys(values).sort();
    const shadowed = names.filter((name) => env[name] !== undefined);
    const loaded = names.filter((name) => env[name] === undefined);
    for (const name of loaded) {
      if (env[name] === undefined) env[name] = values[name];
    }
    log(JSON.stringify({ msg: 'keystore loaded', backend: 'openbao', names, shadowed }));
    return { loaded };
  }

  const storePath = keystorePath(env);
  if (!existsSync(storePath)) return { loaded: [] };
  const keyPath = privateKeyPath(env);
  if (!keyPath) {
    throw new Error('keystore store exists but no private key is available; configure ImportCredential or KEYSTORE_KEY_FILE');
  }
  const values = openStore(storePath, readFileSync(keyPath, 'utf8'));
  const names = Object.keys(values).sort();
  const shadowed = names.filter((name) => env[name] !== undefined);
  const loaded = names.filter((name) => env[name] === undefined);
  for (const name of loaded) {
    if (env[name] === undefined) env[name] = values[name];
  }
  log(JSON.stringify({ msg: 'keystore loaded', names, shadowed }));
  return { loaded };
}
