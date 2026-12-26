import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli, parseEnvFiles } from '../src/keystore/cli.js';
import { generateKeys, open, publicFromPrivate, seal } from '../src/keystore/seal.js';
import {
  applyKeystore,
  createEmptyStore,
  keystorePath,
  openStore,
  privateKeyPath,
  readStore,
  sealInto,
} from '../src/keystore/store.js';

const directories: string[] = [];

function tempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), 'disco-keystore-'));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('keystore sealing', () => {
  it('seals and opens values with the hybrid public key', () => {
    const keys = generateKeys();
    const record = seal(keys.publicKey, 'OPENROUTER_API_KEY', 'test-secret-value');
    expect(open(keys.privateKey, 'OPENROUTER_API_KEY', record)).toBe('test-secret-value');
    expect(publicFromPrivate(keys.privateKey)).toEqual(keys.publicKey);
  });

  it('rejects an incorrect name and tampered record fields', () => {
    const keys = generateKeys();
    const record = seal(keys.publicKey, 'API_TOKEN', 'test-secret-value');
    expect(() => open(keys.privateKey, 'OTHER_TOKEN', record)).toThrow();
    expect(() => open(keys.privateKey, 'API_TOKEN', { ...record, v: 2 } as unknown as typeof record)).toThrow();
    expect(() =>
      open(keys.privateKey, 'API_TOKEN', { ...record, kem: 'X25519' } as unknown as typeof record),
    ).toThrow();

    const mutate = (value: string) => `${value[0] === 'A' ? 'B' : 'A'}${value.slice(1)}`;
    for (const field of ['data', 'ct', 'epk', 'tag'] as const) {
      expect(() =>
        open(keys.privateKey, 'API_TOKEN', { ...record, [field]: mutate(record[field]) }),
      ).toThrow();
    }
  });

  it('rejects a different private keypair', () => {
    const recipient = generateKeys();
    const other = generateKeys();
    const record = seal(recipient.publicKey, 'API_TOKEN', 'test-secret-value');
    expect(() => open(other.privateKey, 'API_TOKEN', record)).toThrow();
  });
});

describe('keystore store and CLI', () => {
  it('seals into an existing store without a private key and preserves other entries', () => {
    const directory = tempDir();
    const storePath = join(directory, 'keystore.sealed');
    const keys = generateKeys();
    createEmptyStore(storePath, keys.publicKey);
    sealInto(storePath, { FIRST_TOKEN: 'first-secret' });
    sealInto(storePath, { SECOND_TOKEN: 'second-secret', FIRST_TOKEN: 'updated-secret' });

    expect(openStore(storePath, keys.privateKey)).toEqual({
      FIRST_TOKEN: 'updated-secret',
      SECOND_TOKEN: 'second-secret',
    });
    expect(Object.keys(readStore(storePath).secrets).sort()).toEqual(['FIRST_TOKEN', 'SECOND_TOKEN']);
    expect(statSync(storePath).mode & 0o777).toBe(0o600);
  });

  it('preserves the existing owner when root replaces a store', () => {
    const directory = tempDir();
    const storePath = join(directory, 'keystore.sealed');
    const keys = generateKeys();
    createEmptyStore(storePath, keys.publicKey);
    const existing = statSync(storePath);
    const fchown = vi.fn();

    sealInto(storePath, { API_TOKEN: 'test-secret-value' }, { getuid: () => 0, fchown });

    expect(fchown).toHaveBeenCalledOnce();
    expect(fchown).toHaveBeenCalledWith(expect.any(Number), existing.uid, existing.gid);
    expect(statSync(storePath).mode & 0o777).toBe(0o600);
  });

  it('does not follow a symlink at the store temp path', () => {
    const directory = tempDir();
    const storePath = join(directory, 'keystore.sealed');
    const targetPath = join(directory, 'root-only-file');
    const temporaryName = '.known.keystore.tmp';
    const temporaryPath = join(directory, temporaryName);
    const keys = generateKeys();
    createEmptyStore(storePath, keys.publicKey);
    writeFileSync(targetPath, 'root-only-target', { mode: 0o400 });
    symlinkSync(targetPath, temporaryPath);
    const originalStore = readFileSync(storePath, 'utf8');
    const fchown = vi.fn();

    expect(() =>
      sealInto(
        storePath,
        { API_TOKEN: 'test-secret-value' },
        { getuid: () => 0, fchown, tempName: temporaryName },
      ),
    ).toThrow();

    expect(readFileSync(targetPath, 'utf8')).toBe('root-only-target');
    expect(readFileSync(storePath, 'utf8')).toBe(originalStore);
    expect(fchown).not.toHaveBeenCalled();
  });

  it('rejects a private key that does not match the store public key', () => {
    const directory = tempDir();
    const storePath = join(directory, 'keystore.sealed');
    const keys = generateKeys();
    createEmptyStore(storePath, keys.publicKey);
    sealInto(storePath, { API_TOKEN: 'test-secret-value' });
    expect(() => openStore(storePath, generateKeys().privateKey)).toThrow(/does not match/);
  });

  it('parses comments, matching quotes, and equals signs in env values', () => {
    const directory = tempDir();
    const envPath = join(directory, 'secrets.env');
    writeFileSync(
      envPath,
      '# comment\n\nPLAIN=value\nDOUBLE=\"quoted=value\"\nSINGLE=\'another=value\'\nUNQUOTED=a=b=c\nA=\"x\\\\y\\"z\"\nB=\'x\\\\y\'\nC=\"keep\\q dollar\\$ tick\\`\"\n',
    );
    expect(parseEnvFiles([envPath])).toEqual({
      PLAIN: 'value',
      DOUBLE: 'quoted=value',
      SINGLE: 'another=value',
      UNQUOTED: 'a=b=c',
      A: 'x\\y"z',
      B: 'x\\\\y',
      C: 'keep\\q dollar$ tick`',
    });
  });

  it('initializes with private file mode 0400 and refuses to overwrite', () => {
    const directory = tempDir();
    const keyPath = join(directory, 'disco.keystore.key');
    const storePath = join(directory, 'keystore.sealed');
    const io = { stdout: () => {}, env: {} };
    runCli(['init', '--key', keyPath, '--store', storePath], io);

    expect(statSync(keyPath).mode & 0o777).toBe(0o400);
    expect(statSync(storePath).mode & 0o777).toBe(0o600);
    const originalKey = readFileSync(keyPath, 'utf8');
    expect(() => runCli(['init', '--key', keyPath, '--store', storePath], io)).toThrow(/refusing to overwrite/);
    expect(readFileSync(keyPath, 'utf8')).toBe(originalKey);

    const unusedKey = join(directory, 'another.key');
    const occupiedStore = join(directory, 'occupied.sealed');
    createEmptyStore(occupiedStore, generateKeys().publicKey);
    expect(() => runCli(['init', '--key', unusedKey, '--store', occupiedStore], io)).toThrow(/refusing to overwrite/);
    expect(existsSync(unusedKey)).toBe(false);
  });

  it('fills unset environment values and logs shadowed names only', () => {
    const directory = tempDir();
    const storePath = join(directory, 'keystore.sealed');
    const keyPath = join(directory, 'disco.keystore.key');
    const keys = generateKeys();
    createEmptyStore(storePath, keys.publicKey);
    sealInto(storePath, { OPENROUTER_API_KEY: 'sealed-secret', DISCORD_TOKEN_DISCO: 'discord-secret' });
    writeFileSync(keyPath, keys.privateKey, { mode: 0o400 });
    const env: NodeJS.ProcessEnv = {
      DATA_DIR: directory,
      KEYSTORE_KEY_FILE: keyPath,
      OPENROUTER_API_KEY: 'plaintext-old',
      KEEP_ME: 'unchanged',
    };
    const logs: string[] = [];
    applyKeystore(env, (line) => logs.push(line));

    expect(env.OPENROUTER_API_KEY).toBe('plaintext-old');
    expect(env.DISCORD_TOKEN_DISCO).toBe('discord-secret');
    expect(env.KEEP_ME).toBe('unchanged');
    expect(JSON.parse(logs[0]!)).toEqual({
      msg: 'keystore loaded',
      names: ['DISCORD_TOKEN_DISCO', 'OPENROUTER_API_KEY'],
      shadowed: ['OPENROUTER_API_KEY'],
    });
    expect(logs.join('\n')).not.toContain('sealed-secret');
    expect(logs.join('\n')).not.toContain('discord-secret');
  });

  it('does nothing without a store and fails clearly when the store has no private key', () => {
    const directory = tempDir();
    expect(keystorePath({ DATA_DIR: directory, KEYSTORE_FILE: '' })).toBe(join(directory, 'keystore.sealed'));
    const logs: string[] = [];
    const env: NodeJS.ProcessEnv = { DATA_DIR: directory };
    expect(() => applyKeystore(env, (line) => logs.push(line))).not.toThrow();
    expect(logs).toHaveLength(0);

    createEmptyStore(join(directory, 'keystore.sealed'), generateKeys().publicKey);
    expect(() => applyKeystore(env, (line) => logs.push(line))).toThrow(/no private key is available/);
  });

  it('prefers the systemd credential path and prints names, never values, in CLI commands', () => {
    expect(
      privateKeyPath({
        CREDENTIALS_DIRECTORY: '/run/credentials/disco.service',
        KEYSTORE_KEY_FILE: '/fallback/key',
      }),
    ).toBe('/run/credentials/disco.service/disco.keystore.key');

    const directory = tempDir();
    const keyPath = join(directory, 'disco.keystore.key');
    const storePath = join(directory, 'keystore.sealed');
    const envPath = join(directory, 'secrets.env');
    const secretValue = 'not-for-cli-output';
    writeFileSync(envPath, `API_TOKEN=${secretValue}\n`);
    const output: string[] = [];
    const io = { stdout: (text: string) => output.push(text), env: {} };
    runCli(['init', '--key', keyPath, '--store', storePath], io);
    runCli(['import', '--store', storePath, envPath], io);
    runCli(['list', '--store', storePath], io);
    runCli(['check', '--key', keyPath, '--store', storePath], io);
    runCli(['set', 'ANOTHER_TOKEN', '--store', storePath], {
      ...io,
      readStdin: () => 'stdin-secret\n',
    });
    expect(output.join('\n')).toContain('API_TOKEN');
    expect(output.join('\n')).toContain('ANOTHER_TOKEN');
    expect(output.join('\n')).toContain('ok');
    expect(output.join('\n')).not.toContain(secretValue);
    expect(output.join('\n')).not.toContain('stdin-secret');
    expect(openStore(storePath, readFileSync(keyPath, 'utf8'))).toEqual({
      API_TOKEN: secretValue,
      ANOTHER_TOKEN: 'stdin-secret',
    });
  });
});
