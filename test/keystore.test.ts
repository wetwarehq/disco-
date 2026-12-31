import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli, parseEnvFiles } from '../src/keystore/cli.js';
import { armor, dearmor, fingerprint, masterKeyPath } from '../src/keystore/master.js';
import { generateKeys, KEM, MASTER_KEM, open, publicFromPrivate, seal } from '../src/keystore/seal.js';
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

describe('master-key sealing and armor', () => {
  it('round-trips with ML-KEM-1024 and rejects cross-suite records', () => {
    const master = generateKeys(MASTER_KEM);
    const legacy = generateKeys();
    const masterRecord = seal(master.publicKey, 'API_TOKEN', 'master-secret');
    const legacyRecord = seal(legacy.publicKey, 'API_TOKEN', 'legacy-secret');

    expect(master.publicKey.kem).toBe(MASTER_KEM);
    expect(masterRecord.kem).toBe(MASTER_KEM);
    expect(Buffer.from(masterRecord.ct, 'base64')).toHaveLength(1568);
    expect(open(master.privateKey, 'API_TOKEN', masterRecord)).toBe('master-secret');
    expect(publicFromPrivate(master.privateKey)).toEqual(master.publicKey);
    expect(legacy.publicKey.kem).toBe(KEM);
    expect(Buffer.from(legacyRecord.ct, 'base64')).toHaveLength(1088);
    expect(() => open(master.privateKey, 'API_TOKEN', legacyRecord)).toThrow();
    expect(() => open(legacy.privateKey, 'API_TOKEN', masterRecord)).toThrow();
  });

  it('fingerprints master keys and dearmors pasted CRLF blocks', () => {
    const keys = generateKeys(MASTER_KEM);
    const record = seal(keys.publicKey, 'OPENROUTER_API_KEY', 'secret-value');
    const encoded = armor('OPENROUTER_API_KEY', record, keys.publicKey);
    expect(() => dearmor(`${encoded}\n${encoded}`)).toThrow('multiple armored records');
    const pasted = `Comment from Linear\r\n\`\`\`text\r\n${encoded.replace(/\n/g, '\r\n')}\r\n\`\`\`\r\nmore text`;
    const decoded = dearmor(pasted);

    expect(decoded.name).toBe('OPENROUTER_API_KEY');
    expect(decoded.fpr).toBe(fingerprint(keys.publicKey));
    expect(open(keys.privateKey, decoded.name, decoded.record)).toBe('secret-value');
    expect(fingerprint(keys.publicKey)).toBe(
      createHash('sha256')
        .update(
          JSON.stringify({
            v: keys.publicKey.v,
            kem: keys.publicKey.kem,
            x25519: keys.publicKey.x25519,
            mlkem: keys.publicKey.mlkem,
          }),
        )
        .digest('hex')
        .slice(0, 32),
    );
    expect(fingerprint(keys.publicKey)).toMatch(/^[0-9a-f]{32}$/);
    const payload = encoded.split('\n\n')[1]!.split('\n-----END')[0]!;
    expect(payload.split('\n').every((line) => line.length <= 64)).toBe(true);
    expect(() => dearmor(encoded.replace('name: OPENROUTER_API_KEY', 'name: invalid-name'))).toThrow(
      /invalid secret name/,
    );
    expect(() => dearmor(encoded.replace('kem: X25519MLKEM1024', 'kem: X25519MLKEM768'))).toThrow(
      /unsupported armored KEM/,
    );
    const malformedRecord = { ...record, kem: KEM };
    const malformedPayload = Buffer.from(JSON.stringify(malformedRecord), 'utf8')
      .toString('base64')
      .match(/.{1,64}/g)!
      .join('\n');
    const header = encoded.slice(0, encoded.indexOf('\n\n'));
    expect(() => dearmor(`${header}\n\n${malformedPayload}\n-----END DISCO SEALED v1-----`)).toThrow(
      /invalid armored record/,
    );
    expect(masterKeyPath({})).toBe('/etc/credstore/disco.master.key');
    expect(masterKeyPath({ MASTER_KEY_FILE: '/srv/keys/master.key' })).toBe('/srv/keys/master.key');
  });

  it('binds the armored name to the encrypted record', () => {
    const keys = generateKeys(MASTER_KEM);
    const record = seal(keys.publicKey, 'OPENROUTER_API_KEY', 'secret-value');
    const encoded = armor('OPENROUTER_API_KEY', record, keys.publicKey);
    const edited = dearmor(encoded.replace('name: OPENROUTER_API_KEY', 'name: HTTP_TOKEN'));

    expect(edited.name).toBe('HTTP_TOKEN');
    expect(() => open(keys.privateKey, edited.name, edited.record)).toThrow();
  });

  it('creates master key files with restricted modes and refuses overwrite', () => {
    const directory = tempDir();
    const keyPath = join(directory, 'disco.master.key');
    const pubPath = join(directory, 'disco.master.pub.json');
    const output: string[] = [];
    const io = { stdout: (text: string) => output.push(text), env: {} };

    runCli(['master-init', '--key', keyPath], io);

    const publicKey = JSON.parse(readFileSync(pubPath, 'utf8')) as ReturnType<typeof generateKeys>['publicKey'];
    expect(publicKey.kem).toBe(MASTER_KEM);
    expect(statSync(keyPath).mode & 0o777).toBe(0o400);
    expect(statSync(pubPath).mode & 0o777).toBe(0o644);
    expect(output).toEqual([`fpr ${fingerprint(publicKey)}`]);

    const originalKey = readFileSync(keyPath, 'utf8');
    expect(() => runCli(['master-init', '--key', keyPath], io)).toThrow(/refusing to overwrite/);
    expect(readFileSync(keyPath, 'utf8')).toBe(originalKey);

    output.length = 0;
    runCli(['master-pub', '--key', keyPath], io);
    expect(output).toEqual([JSON.stringify(publicKey), `fpr ${fingerprint(publicKey)}`]);
  });

  it('seals a store value without printing its plaintext', () => {
    const directory = tempDir();
    const storePath = join(directory, 'keystore.sealed');
    const storeKeyPath = join(directory, 'disco.keystore.key');
    const masterKeyPath = join(directory, 'disco.master.key');
    const pubPath = join(directory, 'disco.master.pub.json');
    const storeKeys = generateKeys();
    const masterKeys = generateKeys(MASTER_KEM);
    const secret = 'private-openrouter-value';
    createEmptyStore(storePath, storeKeys.publicKey);
    sealInto(storePath, { OPENROUTER_API_KEY: secret });
    writeFileSync(storeKeyPath, `${storeKeys.privateKey}\n`, { mode: 0o400 });
    writeFileSync(masterKeyPath, `${masterKeys.privateKey}\n`, { mode: 0o400 });
    writeFileSync(pubPath, JSON.stringify(masterKeys.publicKey));
    const output: string[] = [];

    runCli(
      [
        'seal',
        'OPENROUTER_API_KEY',
        '--from-store',
        '--store-key',
        storeKeyPath,
        '--store',
        storePath,
        '--pub',
        pubPath,
      ],
      {
        stdout: (text) => output.push(text),
        readStdin: () => {
          throw new Error('stdin should not be read');
        },
        env: {},
      },
    );

    expect(output).toHaveLength(1);
    expect(output[0]).toContain('-----BEGIN DISCO SEALED v1-----');
    expect(output[0]).not.toContain(secret);
    const decoded = dearmor(output[0]!);
    expect(open(masterKeys.privateKey, decoded.name, decoded.record)).toBe(secret);
  });

  it('seals stdin using a master private key and strips trailing newlines', () => {
    const directory = tempDir();
    const keys = generateKeys(MASTER_KEM);
    const keyPath = join(directory, 'disco.master.key');
    const output: string[] = [];
    writeFileSync(keyPath, `${keys.privateKey}\n`, { mode: 0o400 });

    runCli(['seal', 'API_TOKEN', '--key', keyPath], {
      stdout: (text) => output.push(text),
      readStdin: () => 'stdin-secret\r\n\r\n',
      env: {},
    });

    const decoded = dearmor(output[0]!);
    expect(open(keys.privateKey, decoded.name, decoded.record)).toBe('stdin-secret');
  });

  it('checks the fingerprint before unsealing and writes into the store on request', () => {
    const directory = tempDir();
    const storePath = join(directory, 'keystore.sealed');
    const storeKeys = generateKeys();
    const master = generateKeys(MASTER_KEM);
    const wrongMaster = generateKeys(MASTER_KEM);
    const masterKeyPath = join(directory, 'disco.master.key');
    const secret = 'sealed-openrouter-value';
    const record = seal(master.publicKey, 'OPENROUTER_API_KEY', secret);
    const encoded = armor('OPENROUTER_API_KEY', record, master.publicKey);
    createEmptyStore(storePath, storeKeys.publicKey);
    writeFileSync(masterKeyPath, `${wrongMaster.privateKey}\n`, { mode: 0o400 });

    expect(() =>
      runCli(['unseal', '--key', masterKeyPath], {
        stdout: () => {},
        readStdin: () => encoded,
        env: {},
      }),
    ).toThrow('fingerprint mismatch');

    unlinkSync(masterKeyPath);
    writeFileSync(masterKeyPath, `${master.privateKey}\n`, { mode: 0o400 });
    const plaintext: Buffer[] = [];
    const printed: string[] = [];
    runCli(
      ['unseal', '--key', masterKeyPath],
      {
        stdout: (text) => printed.push(text),
        write: (text) => plaintext.push(Buffer.from(text, 'utf8')),
        readStdin: () => encoded,
        env: {},
      },
    );
    expect(Buffer.concat(plaintext)).toEqual(Buffer.from(secret, 'utf8'));
    expect(printed).toEqual([]);

    const output: string[] = [];
    runCli(
      ['unseal', '--key', masterKeyPath, '--into-store', '--store', storePath],
      { stdout: (text) => output.push(text), readStdin: () => encoded, env: {} },
    );

    expect(output).toEqual(['OPENROUTER_API_KEY']);
    expect(output.join('\n')).not.toContain(secret);
    expect(openStore(storePath, storeKeys.privateKey)).toEqual({ OPENROUTER_API_KEY: secret });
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

  it('fills unset environment values and logs shadowed names only', async () => {
    const directory = tempDir();
    const storePath = join(directory, 'keystore.sealed');
    const keyPath = join(directory, 'disco.keystore.key');
    const keys = generateKeys();
    createEmptyStore(storePath, keys.publicKey);
    sealInto(storePath, {
      OPENROUTER_API_KEY: 'sealed-secret',
      DISCORD_TOKEN_DISCO: 'discord-secret',
      LEDGER_SIGNING_KEY: 'sealed-ledger-secret',
    });
    writeFileSync(keyPath, keys.privateKey, { mode: 0o400 });
    const env: NodeJS.ProcessEnv = {
      DATA_DIR: directory,
      KEYSTORE_KEY_FILE: keyPath,
      OPENROUTER_API_KEY: 'plaintext-old',
      KEEP_ME: 'unchanged',
    };
    const logs: string[] = [];
    const result = await applyKeystore(env, (line) => logs.push(line));

    expect(result.loaded).toEqual(['DISCORD_TOKEN_DISCO', 'LEDGER_SIGNING_KEY']);
    expect(env.OPENROUTER_API_KEY).toBe('plaintext-old');
    expect(env.DISCORD_TOKEN_DISCO).toBe('discord-secret');
    expect(env.LEDGER_SIGNING_KEY).toBe('sealed-ledger-secret');
    expect(env.KEEP_ME).toBe('unchanged');
    expect(JSON.parse(logs[0]!)).toEqual({
      msg: 'keystore loaded',
      names: ['DISCORD_TOKEN_DISCO', 'LEDGER_SIGNING_KEY', 'OPENROUTER_API_KEY'],
      shadowed: ['OPENROUTER_API_KEY'],
    });
    expect(logs.join('\n')).not.toContain('sealed-secret');
    expect(logs.join('\n')).not.toContain('discord-secret');
    expect(logs.join('\n')).not.toContain('sealed-ledger-secret');
  });

  it('does nothing without a store and fails clearly when the store has no private key', async () => {
    const directory = tempDir();
    expect(keystorePath({ DATA_DIR: directory, KEYSTORE_FILE: '' })).toBe(join(directory, 'keystore.sealed'));
    const logs: string[] = [];
    const env: NodeJS.ProcessEnv = { DATA_DIR: directory };
    await expect(applyKeystore(env, (line) => logs.push(line))).resolves.toEqual({ loaded: [] });
    expect(logs).toHaveLength(0);

    createEmptyStore(join(directory, 'keystore.sealed'), generateKeys().publicKey);
    await expect(applyKeystore(env, (line) => logs.push(line))).rejects.toThrow(/no private key is available/);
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
