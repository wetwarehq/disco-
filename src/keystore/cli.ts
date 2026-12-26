import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createEmptyStore, keystorePath, openStore, readStore, sealInto, SECRET_NAME } from './store.js';
import { generateKeys } from './seal.js';

interface CliIo {
  env?: NodeJS.ProcessEnv;
  readStdin?: () => string;
  stdout?: (text: string) => void;
}

interface ParsedArgs {
  positional: string[];
  options: Record<string, string>;
}

function parseArgs(args: string[]): ParsedArgs {
  const positional: string[] = [];
  const options: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--store' || arg === '--key') {
      const value = args[++i];
      if (!value || value.startsWith('--')) throw new Error(`${arg} requires a path`);
      if (options[arg] !== undefined) throw new Error(`${arg} may only be specified once`);
      options[arg] = value;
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

function requireOption(options: Record<string, string>, name: '--key' | '--store'): string {
  const value = options[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function output(text: string, io: CliIo): void {
  if (io.stdout) io.stdout(text);
  else process.stdout.write(`${text}\n`);
}

export function runCli(args: string[], io: CliIo = {}): void {
  const [command, ...rest] = args;
  if (!command) throw new Error('usage: keystore <init|import|set|list|check>');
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
