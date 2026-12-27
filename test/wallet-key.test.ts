import { createPublicKey, verify } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { generateKeys } from '../src/keystore/seal.js';
import { createEmptyStore, openStore } from '../src/keystore/store.js';
import {
  DiscoAgentWallet,
  evmAddressFromPrivateKey,
  generateAgentWallet,
  keccak256,
  signEip1559Transaction,
  solanaPrivateKeyFromBase64,
} from '../src/tools/wallet/keys.js';
import { runWalletKey } from '../src/wallet-key.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'disco-wallet-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('agent wallet crypto and wallet-key CLI', () => {
  it('computes standard Ethereum Keccak-256 and derives known EVM address', () => {
    // Official Ethereum Keccak-256("") vector
    expect(keccak256(Buffer.alloc(0)).toString('hex')).toBe(
      'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470',
    );
    // Well-known Hardhat account #0 private key -> 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
    const priv = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
    expect(evmAddressFromPrivateKey(priv)).toBe('0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266');
    const signed = signEip1559Transaction(
      {
        chainId: 8453n,
        nonce: 0n,
        maxPriorityFeePerGas: 1_000_000n,
        maxFeePerGas: 2_000_000n,
        gasLimit: 21_000n,
        to: '0x000000000000000000000000000000000000dead',
        value: 1n,
        data: '0x',
      },
      priv,
    );
    expect(signed.startsWith('0x02')).toBe(true);
  });

  it('signs Solana messages with Ed25519 and seals keys via runWalletKey', () => {
    const gen = generateAgentWallet();
    const wallet = new DiscoAgentWallet(gen.evmPrivateKeyHex, gen.solanaPrivateKeyPkcs8B64);
    expect(wallet.evmAddress).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(wallet.solanaAddress).toMatch(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);

    const message = Buffer.from('solana-msg-bytes');
    const publicKey = createPublicKey(solanaPrivateKeyFromBase64(gen.solanaPrivateKeyPkcs8B64));
    expect(verify(null, message, publicKey, wallet.signSolana(message))).toBe(true);

    // Test runWalletKey sealing into keystore.sealed
    const dir = makeTempDir();
    const storePath = join(dir, 'keystore.sealed');
    const key = generateKeys();
    createEmptyStore(storePath, key.publicKey);
    let output = '';
    runWalletKey(['--store', storePath], (text) => {
      output += text;
    });
    expect(output).toContain('evm 0x');
    expect(output).toContain('solana ');
    // Refuses overwrite without --rotate
    expect(() => runWalletKey(['--store', storePath], () => {})).toThrow(/already exist/);
    const secrets = openStore(storePath, key.privateKey);
    expect(secrets.DISCO_WALLET_EVM_KEY).toMatch(/^0x[0-9a-f]{64}$/);
    expect(secrets.DISCO_WALLET_SOLANA_KEY).toBeTruthy();
  });
});
