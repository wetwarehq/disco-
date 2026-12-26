import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { armor, dearmor, fingerprint, masterKeyPath } from './master.js';
import { generateKeys, MASTER_KEM, open, publicFromPrivate, seal, type PublicKeyJson } from './seal.js';
import { createEmptyStore, keystorePath, openStore, readStore, sealInto, SECRET_NAME } from './store.js';

interface CliIo {
  env?: NodeJS.ProcessEnv;
  readStdin?: () => string;
  stdout?: (text: string) => void;
  write?: (text: string) => void;
}

interface ParsedArgs {
  positional: string[];
  options: Record<string, string>;
}

const USAGE = [
  'usage: keystore <init|import|set|list|check|master-init|master-pub|seal|unseal>',
  '  master-init [--key P] [--pub P]',
  '  master-pub [--key P]',
  '  seal NAME [--pub P | --key P] [--from-store --store-key P]',
  '  unseal [--key P] [--into-store]',
].join('\n');

function parseArgs(args: string[]): ParsedArgs {
  const positional: string[] = [];
  const options: Record<string, string> = {};
  const valueOptions = new Set(['--store', '--key', '--pub', '--store-key']);
  const flagOptions = new Set(['--from-store', '--into-store']);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (valueOptions.has(arg)) {
      const value = args[++i];
      if (!value || value.startsWith('--')) throw new Error(`${arg} requires a path`);
      if (options[arg] !== undefined) throw new Error(`${arg} may only be specified once`);
      options[arg] = value;
    } else if (flagOptions.has(arg)) {
      if (options[arg] !== undefined) throw new Error(`${arg} may only be specified once`);
      options[arg] = '';
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown option ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  return { positional, options };
}

function parseEnvFile(content: string, filename: string, values: Record<string, string>): void {
  for (const [index, line] of content.split(/\r?\n/).entries()) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const separator = line.indexOf('=');
    if (separator < 0) throw new Error(`invalid env line ${index + 1} in ${filename}`);
    const name = line.slice(0, separator).trim();
    if (!SECRET_NAME.test(name)) throw new Error(`invalid secret name on line ${index + 1} in ${filename}`);
    let value = line.slice(separator + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1).replace(/\\\\|\\["$`]/g, (escaped) => (escaped === '\\\\' ? '\\' : escaped.slice(1)));
    } else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1);
    }
    values[name] = value;
  }
}

export function parseEnvFiles(paths: string[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (const path of paths) parseEnvFile(readFileSync(path, 'utf8'), path, values);
  return values;
}

function requireOption(options: Record<string, string>, name: string): string {
  const value = options[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function readPublicKey(path: string): PublicKeyJson {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error('invalid master public key JSON');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('invalid master public key JSON');
  }
  return value as PublicKeyJson;
}

function output(text: string, io: CliIo): void {
  if (io.stdout) io.stdout(text);
  else process.stdout.write(`${text}\n`);
}

export function runCli(args: string[], io: CliIo = {}): void {
  const [command, ...rest] = args;
  if (!command) throw new Error(USAGE);
  const env = io.env ?? process.env;
  const { positional, options } = parseArgs(rest);
  const storePath = options['--store'] ?? keystorePath(env);

  if (command === 'init') {
    if (positional.length > 0) throw new Error('init accepts options only');
    const keyPath = requireOption(options, '--key');
    if (resolve(keyPath) === resolve(storePath)) throw new Error('key and store paths must differ');
    if (existsSync(keyPath) || existsSync(storePath)) throw new Error('refusing to overwrite an existing key or store');
    mkdirSync(dirname(keyPath), { recursive: true, mode: 0o700 });
    const keys = generateKeys();
    let keyCreated = false;
    try {
      writeFileSync(keyPath, `${keys.privateKey}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o400 });
      chmodSync(keyPath, 0o400);
      keyCreated = true;
      createEmptyStore(storePath, keys.publicKey);
    } catch (error) {
      if (keyCreated) {
        try {
          unlinkSync(keyPath);
        } catch {}
      }
      throw error;
    }
    output(`Initialized ${storePath}`, io);
    return;
  }

  if (command === 'master-init') {
    if (positional.length > 0) throw new Error('master-init accepts options only');
    const keyPath = options['--key'] ?? masterKeyPath(env);
    const pubPath = options['--pub'] ?? join(dirname(keyPath), 'disco.master.pub.json');
    if (resolve(keyPath) === resolve(pubPath)) throw new Error('master key and public key paths must differ');
    if (existsSync(keyPath) || existsSync(pubPath)) throw new Error('refusing to overwrite existing master key files');
    mkdirSync(dirname(keyPath), { recursive: true, mode: 0o700 });
    mkdirSync(dirname(pubPath), { recursive: true, mode: 0o755 });
    const keys = generateKeys(MASTER_KEM);
    let keyCreated = false;
    let pubCreated = false;
    try {
      writeFileSync(keyPath, `${keys.privateKey}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o400 });
      keyCreated = true;
      chmodSync(keyPath, 0o400);
      writeFileSync(pubPath, `${JSON.stringify(keys.publicKey)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o644 });
      pubCreated = true;
      chmodSync(pubPath, 0o644);
    } catch (error) {
      if (pubCreated) {
        try {
          unlinkSync(pubPath);
        } catch {}
      }
      if (keyCreated) {
        try {
          unlinkSync(keyPath);
        } catch {}
      }
      throw error;
    }
    output(`fpr ${fingerprint(keys.publicKey)}`, io);
    return;
  }

  if (command === 'master-pub') {
    if (positional.length > 0) throw new Error('master-pub accepts options only');
    const privateKey = readFileSync(options['--key'] ?? masterKeyPath(env), 'utf8');
    const publicKey = publicFromPrivate(privateKey);
    if (publicKey.kem !== MASTER_KEM) throw new Error('master key must use X25519MLKEM1024');
    output(JSON.stringify(publicKey), io);
    output(`fpr ${fingerprint(publicKey)}`, io);
    return;
  }

  if (command === 'seal') {
    const [name] = positional;
    if (positional.length !== 1 || !name || !SECRET_NAME.test(name)) throw new Error('seal requires a valid secret name');
    const fromStore = options['--from-store'] !== undefined;
    if (fromStore !== (options['--store-key'] !== undefined)) {
      throw new Error('--from-store requires --store-key');
    }
    if (options['--pub'] !== undefined && options['--key'] !== undefined) {
      throw new Error('choose either --pub or --key');
    }
    let value: string;
    if (fromStore) {
      const storeKey = readFileSync(requireOption(options, '--store-key'), 'utf8');
      const values = openStore(storePath, storeKey);
      value = values[name]!;
      if (value === undefined) throw new Error(`secret ${name} not found in store`);
    } else {
      value = (io.readStdin ?? (() => readFileSync(0, 'utf8')))().replace(/[\r\n]+$/, '');
    }
    const publicKey =
      options['--pub'] !== undefined
        ? readPublicKey(options['--pub'])
        : publicFromPrivate(readFileSync(options['--key'] ?? masterKeyPath(env), 'utf8'));
    if (publicKey.kem !== MASTER_KEM) throw new Error('recipient must use X25519MLKEM1024');
    output(armor(name, seal(publicKey, name, value), publicKey), io);
    return;
  }

  if (command === 'unseal') {
    if (positional.length > 0) throw new Error('unseal accepts options only');
    const privateKey = readFileSync(options['--key'] ?? masterKeyPath(env), 'utf8');
    const publicKey = publicFromPrivate(privateKey);
    if (publicKey.kem !== MASTER_KEM) throw new Error('master key must use X25519MLKEM1024');
    const { name, fpr, record } = dearmor((io.readStdin ?? (() => readFileSync(0, 'utf8')))());
    if (fingerprint(publicKey) !== fpr) throw new Error('fingerprint mismatch');
    const value = open(privateKey, name, record);
    if (options['--into-store'] !== undefined) {
      sealInto(storePath, { [name]: value });
      output(name, io);
    } else {
      if (io.write) io.write(value);
      else process.stdout.write(value);
    }
    return;
  }

  if (command === 'import') {
    if (positional.length === 0) throw new Error('import requires at least one env file');
    const entries = parseEnvFiles(positional);
    sealInto(storePath, entries);
    output(Object.keys(entries).sort().join('\n'), io);
    return;
  }

  if (command === 'set') {
    const [name, ...extra] = positional;
    if (!name || extra.length > 0) throw new Error('set requires one secret name');
    if (!SECRET_NAME.test(name)) throw new Error(`invalid secret name "${name}"`);
    const value = (io.readStdin ?? (() => readFileSync(0, 'utf8')))().replace(/[\r\n]+$/, '');
    sealInto(storePath, { [name]: value });
    output(name, io);
    return;
  }

  if (command === 'list') {
    if (positional.length > 0) throw new Error('list accepts options only');
    output(Object.keys(readStore(storePath).secrets).sort().join('\n'), io);
    return;
  }

  if (command === 'check') {
    if (positional.length > 0) throw new Error('check accepts options only');
    const keyPath = requireOption(options, '--key');
    const values = openStore(storePath, readFileSync(keyPath, 'utf8'));
    output([...Object.keys(values).sort(), 'ok'].join('\n'), io);
    return;
  }

  throw new Error(`unknown command "${command}"`);
}

function main(): void {
  try {
    runCli(process.argv.slice(2));
  } catch (error) {
    console.error(`keystore: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
