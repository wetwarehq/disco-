import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadRuntime } from '../src/fleet/config.js';
import { runLedgerKey } from '../src/ledger-key.js';
import { fingerprint, publicKeyDer, publicKeyPem } from '../src/ledger/sign.js';
import { generateKeys } from '../src/keystore/seal.js';
import { createEmptyStore, openStore } from '../src/keystore/store.js';

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('ledger signing key provisioning', () => {
  it('loads the sealed signing key into runtime configuration', () => {
    expect(loadRuntime({ LEDGER_SIGNING_KEY: 'sealed-ledger-key' }).ledgerSigningKey).toBe('sealed-ledger-key');
  });

  it('seals the private key and prints only the fingerprint and public PEM', () => {
    const directory = mkdtempSync(join(tmpdir(), 'disco-ledger-key-'));
    directories.push(directory);
    const storePath = join(directory, 'keystore.sealed');
    const storeKeys = generateKeys();
    createEmptyStore(storePath, storeKeys.publicKey);
    const output: string[] = [];

    runLedgerKey(['--store', storePath], (text) => output.push(text));
    const firstKey = openStore(storePath, storeKeys.privateKey).LEDGER_SIGNING_KEY!;
    const firstFingerprint = fingerprint(publicKeyDer(firstKey));

    expect(output).toEqual([`fingerprint ${firstFingerprint}\n${publicKeyPem(firstKey)}`]);
    expect(output.join('')).not.toContain(firstKey);
    expect(() => runLedgerKey(['--store', storePath], () => {})).toThrow('already exists');

    const rotatedOutput: string[] = [];
    runLedgerKey(['--store', storePath, '--rotate'], (text) => rotatedOutput.push(text));
    const rotatedKey = openStore(storePath, storeKeys.privateKey).LEDGER_SIGNING_KEY!;
    expect(rotatedKey).not.toBe(firstKey);
    expect(rotatedOutput).toEqual([
      `fingerprint ${fingerprint(publicKeyDer(rotatedKey))}\n${publicKeyPem(rotatedKey)}`,
    ]);
  });
});
