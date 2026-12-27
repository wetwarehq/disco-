import { generateKeyPairSync } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fingerprint } from './ledger/sign.js';
import { listOpenBaoSecrets, openBaoConfigFromEnv, sealIntoOpenBao, type OpenBaoConfig } from './keystore/openbao.js';
import { readStore, sealInto } from './keystore/store.js';

export function runLedgerKey(args: string[], write: (text: string) => void = (text) => process.stdout.write(text)): void {
  let storePath: string | undefined;
  let rotate = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--store') {
      storePath = args[index + 1];
      if (!storePath || storePath.startsWith('--')) throw new Error('--store requires a path');
      index += 1;
    } else if (arg === '--rotate') {
      rotate = true;
    } else {
      throw new Error(`unknown option "${arg}"`);
    }
  }
  if (!storePath) throw new Error('usage: ledger-key --store <keystore.sealed> [--rotate]');
  const store = readStore(storePath);
  if (store.secrets.LEDGER_SIGNING_KEY && !rotate) {
    throw new Error('LEDGER_SIGNING_KEY already exists; pass --rotate to replace it');
  }

  const pair = generateKeyPairSync('ml-dsa-87');
  const privateKeyPkcs8B64 = Buffer.from(pair.privateKey.export({ format: 'der', type: 'pkcs8' })).toString(
    'base64',
  );
  const spkiDer = Buffer.from(pair.publicKey.export({ format: 'der', type: 'spki' }));
  const publicPem = pair.publicKey.export({ format: 'pem', type: 'spki' }).toString();
  sealInto(storePath, { LEDGER_SIGNING_KEY: privateKeyPkcs8B64 });
  write(`fingerprint ${fingerprint(spkiDer)}\n${publicPem}`);
}

export async function runLedgerKeyAsync(
  args: string[],
  write: (text: string) => void = (text) => process.stdout.write(text),
  options: { env?: NodeJS.ProcessEnv; openbao?: OpenBaoConfig } = {},
): Promise<void> {
  const hasStore = args.includes('--store');
  const baoConfig = options.openbao ?? openBaoConfigFromEnv(options.env ?? process.env);
  if (hasStore || !baoConfig) {
    runLedgerKey(args, write);
    return;
  }
  let rotate = false;
  for (const arg of args) {
    if (arg === '--rotate') rotate = true;
    else if (arg === '--openbao') continue;
    else throw new Error(`unknown option "${arg}"`);
  }
  const existing = new Set(await listOpenBaoSecrets(baoConfig));
  if (existing.has('LEDGER_SIGNING_KEY') && !rotate) {
    throw new Error('LEDGER_SIGNING_KEY already exists; pass --rotate to replace it');
  }
  const pair = generateKeyPairSync('ml-dsa-87');
  const privateKeyPkcs8B64 = Buffer.from(pair.privateKey.export({ format: 'der', type: 'pkcs8' })).toString(
    'base64',
  );
  const spkiDer = Buffer.from(pair.publicKey.export({ format: 'der', type: 'spki' }));
  const publicPem = pair.publicKey.export({ format: 'pem', type: 'spki' }).toString();
  await sealIntoOpenBao(baoConfig, { LEDGER_SIGNING_KEY: privateKeyPkcs8B64 });
  write(`fingerprint ${fingerprint(spkiDer)}\n${publicPem}`);
}

async function main(): Promise<void> {
  try {
    await runLedgerKeyAsync(process.argv.slice(2));
  } catch (error) {
    console.error(`ledger-key: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) void main();
