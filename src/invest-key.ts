import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readStore, sealInto } from './keystore/store.js';
import { generateAgentWallet } from './tools/invest/wallet.js';

export function runInvestKey(
  args: string[],
  write: (text: string) => void = (text) => process.stdout.write(text),
): void {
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
  if (!storePath) throw new Error('usage: invest-key --store <keystore.sealed> [--rotate]');
  const store = readStore(storePath);
  if ((store.secrets.DISCO_WALLET_EVM_KEY || store.secrets.DISCO_WALLET_SOLANA_KEY) && !rotate) {
    throw new Error('DISCO_WALLET keys already exist; pass --rotate to replace them');
  }

  const wallet = generateAgentWallet();
  sealInto(storePath, {
    DISCO_WALLET_EVM_KEY: wallet.evmPrivateKeyHex,
    DISCO_WALLET_SOLANA_KEY: wallet.solanaPrivateKeyPkcs8B64,
  });
  write(`evm ${wallet.evmAddress}\nsolana ${wallet.solanaAddress}\n`);
}

function main(): void {
  try {
    runInvestKey(process.argv.slice(2));
  } catch (error) {
    console.error(`invest-key: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
