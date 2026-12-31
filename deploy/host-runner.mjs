import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ORIGIN = 'https://host.getwetware.xyz';
const DEFAULT_RP_ID = 'host.getwetware.xyz';
const OUTPUT_LIMIT = 64 * 1024;
const REQUEST_LIMIT = 64 * 1024;
const configuredTimeoutMs = Number(process.env.DISCO_HOST_TIMEOUT_MS);
const TIMEOUT_MS =
  Number.isSafeInteger(configuredTimeoutMs) && configuredTimeoutMs > 0 ? configuredTimeoutMs : 600_000;
const SUPPORTED_ALGS = new Set([-7, -8, -257]);
const children = new Set();

export function requestChallenge(request) {
  return createHash('sha256')
    .update(
      JSON.stringify({
        v: 1,
        id: request.id,
        command: request.command,
        keys: request.keys,
        expiresAt: request.expiresAt,
      }),
      'utf8',
    )
    .digest('base64url');
}

function enrollmentChallenge(token) {
  return createHash('sha256').update(`disco-host-enroll\n${token}`, 'utf8').digest('base64url');
}

function enrollmentApprovalChallenge(credential) {
  return createHash('sha256')
    .update(JSON.stringify({ v: 1, enroll: credential.id, publicKey: credential.publicKey }), 'utf8')
    .digest('base64url');
}

class RunnerError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function badRequest(message) {
  return new RunnerError('bad_request', message);
}

function unauthorized(message = 'passkey assertion was not accepted') {
  return new RunnerError('unauthorized', message);
}

function base64url(value, name) {
  if (typeof value !== 'string' || !value || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw badRequest(`${name} must be base64url`);
  }
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.toString('base64url') !== value) throw badRequest(`${name} must be base64url`);
  return bytes;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseOptions(args) {
  const options = {
    socket: '/run/disco-host/host.sock',
    state: '/var/lib/disco-host',
    config: '/etc/disco/fleet.json',
  };
  for (let index = 0; index < args.length; index += 2) {
    const name = args[index];
    const value = args[index + 1];
    if (!value || !['--socket', '--state', '--config'].includes(name)) {
      throw new Error(`invalid host-runner argument: ${name ?? ''}`);
    }
    if (name === '--socket') options.socket = value;
    else if (name === '--state') options.state = value;
    else options.config = value;
  }
  options.socket = resolve(options.socket);
  options.state = resolve(options.state);
  options.config = resolve(options.config);
  return options;
}

function readPasskeyConfig(configPath) {
  let fleet = {};
  try {
    fleet = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  const passkey = fleet?.integrations?.host?.passkey ?? {};
  const configuredOrigin = passkey.origin ?? DEFAULT_ORIGIN;
  const origin = typeof configuredOrigin === 'string' ? configuredOrigin.trim() : '';
  const configuredRpId = passkey.rpId ?? DEFAULT_RP_ID;
  const rpId = typeof configuredRpId === 'string' ? configuredRpId.trim().toLowerCase() : '';
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    throw new Error('host passkey origin must be an HTTPS origin');
  }
  if (parsed.protocol !== 'https:' || parsed.origin !== origin) {
    throw new Error('host passkey origin must be an HTTPS origin');
  }
  if (
    !/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(
      rpId,
    ) ||
    (parsed.hostname !== rpId && !parsed.hostname.endsWith(`.${rpId}`))
  ) {
    throw new Error('host passkey rpId must be the origin hostname or a parent domain');
  }
  return { origin, rpId };
}

function emptyState() {
  return { credentials: [], used: Object.create(null) };
}

function readState(path) {
  let value;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return emptyState();
    throw error;
  }
  if (!isRecord(value) || !Array.isArray(value.credentials) || !isRecord(value.used)) {
    throw new Error('invalid passkey state file');
  }
  const credentials = value.credentials.map((credential) => {
    if (
      !isRecord(credential) ||
      typeof credential.id !== 'string' ||
      typeof credential.publicKey !== 'string' ||
      !SUPPORTED_ALGS.has(credential.alg) ||
      !Number.isSafeInteger(credential.counter) ||
      credential.counter < 0 ||
      !Number.isSafeInteger(credential.createdAt)
    ) {
      throw new Error('invalid passkey state file');
    }
    return {
      id: credential.id,
      publicKey: credential.publicKey,
      alg: credential.alg,
      counter: credential.counter,
      createdAt: credential.createdAt,
    };
  });
  const used = Object.create(null);
  for (const [id, expiresAt] of Object.entries(value.used)) {
    if (Number.isSafeInteger(expiresAt) && expiresAt > Date.now()) used[id] = expiresAt;
  }
  return { credentials, used };
}

function writeState(directory, path, state) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const temporary = join(directory, `passkeys.${process.pid}.${randomUUID()}.tmp`);
  const descriptor = openSync(temporary, 'wx', 0o600);
  try {
    writeFileSync(descriptor, JSON.stringify(state));
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  renameSync(temporary, path);
  chmodSync(path, 0o600);
}

function pruneUsed(state) {
  let changed = false;
  for (const [id, expiresAt] of Object.entries(state.used)) {
    if (expiresAt <= Date.now()) {
      delete state.used[id];
      changed = true;
    }
  }
  return changed;
}

function decodeClientData(encoded) {
  let bytes;
  try {
    bytes = base64url(encoded, 'clientDataJSON');
    const data = JSON.parse(bytes.toString('utf8'));
    if (!isRecord(data)) throw new Error('invalid client data');
    return { bytes, data };
  } catch {
    throw unauthorized('invalid passkey client data');
  }
}

function authenticatorData(encoded, rpId) {
  let bytes;
  try {
    bytes = base64url(encoded, 'authenticatorData');
  } catch {
    throw unauthorized('invalid authenticator data');
  }
  if (bytes.length < 37) throw unauthorized('invalid authenticator data');
  const expectedRpIdHash = createHash('sha256').update(rpId, 'utf8').digest();
  if (!bytes.subarray(0, 32).equals(expectedRpIdHash)) throw unauthorized('wrong relying party');
  const flags = bytes[32];
  if ((flags & 0x01) === 0 || (flags & 0x04) === 0) {
    throw unauthorized('passkey user verification is required');
  }
  return { bytes, counter: bytes.readUInt32BE(33) };
}

function publicKeyFor(credential) {
  try {
    const keyBytes = base64url(credential.publicKey, 'publicKey');
    const key = createPublicKey({ key: keyBytes, format: 'der', type: 'spki' });
    const details = key.asymmetricKeyDetails;
    const valid =
      (credential.alg === -7 && key.asymmetricKeyType === 'ec' && details?.namedCurve === 'prime256v1') ||
      (credential.alg === -8 && key.asymmetricKeyType === 'ed25519') ||
      (credential.alg === -257 && key.asymmetricKeyType === 'rsa');
    if (!valid) throw new Error('key algorithm mismatch');
    return key;
  } catch {
    throw badRequest('invalid passkey public key');
  }
}

function verifyAssertion(assertion, expectedChallenge, state, config) {
  if (
    !isRecord(assertion) ||
    typeof assertion.credentialId !== 'string' ||
    typeof assertion.authenticatorData !== 'string' ||
    typeof assertion.clientDataJSON !== 'string' ||
    typeof assertion.signature !== 'string'
  ) {
    throw badRequest('invalid passkey assertion');
  }
  let credentialId;
  try {
    credentialId = base64url(assertion.credentialId, 'credentialId').toString('base64url');
  } catch {
    throw unauthorized('unknown passkey');
  }
  const credential = state.credentials.find((item) => item.id === credentialId);
  if (!credential) throw unauthorized('unknown passkey');
  const { bytes: clientDataBytes, data: clientData } = decodeClientData(assertion.clientDataJSON);
  if (
    clientData.type !== 'webauthn.get' ||
    clientData.challenge !== expectedChallenge ||
    clientData.origin !== config.origin ||
    clientData.crossOrigin === true
  ) {
    throw unauthorized('passkey origin or challenge did not match');
  }
  const { bytes: authData, counter } = authenticatorData(assertion.authenticatorData, config.rpId);
  if ((credential.counter !== 0 || counter !== 0) && counter <= credential.counter) {
    throw unauthorized('passkey counter did not increase');
  }
  let signature;
  try {
    signature = base64url(assertion.signature, 'signature');
  } catch {
    throw unauthorized('invalid passkey signature');
  }
  const clientDataHash = createHash('sha256').update(clientDataBytes).digest();
  const signed = Buffer.concat([authData, clientDataHash]);
  let valid = false;
  try {
    valid = verify(
      credential.alg === -8 ? null : 'sha256',
      signed,
      {
        key: publicKeyFor(credential),
        ...(credential.alg === -7 ? { dsaEncoding: 'der' } : {}),
      },
      signature,
    );
  } catch {}
  if (!valid) throw unauthorized('invalid passkey signature');
  return { credential, counter };
}

function verifyEnrollment(credential, state, config, approval) {
  if (
    !isRecord(credential) ||
    typeof credential.id !== 'string' ||
    typeof credential.publicKey !== 'string' ||
    !SUPPORTED_ALGS.has(credential.alg) ||
    typeof credential.clientDataJSON !== 'string' ||
    typeof credential.authenticatorData !== 'string' ||
    typeof credential.challenge !== 'string'
  ) {
    throw badRequest('invalid passkey credential');
  }
  let id;
  try {
    id = base64url(credential.id, 'credential id').toString('base64url');
    publicKeyFor(credential);
  } catch (error) {
    if (error instanceof RunnerError) throw error;
    throw badRequest('invalid passkey credential');
  }
  if (state.credentials.some((item) => item.id === id)) throw badRequest('passkey is already enrolled');
  if (state.credentials.length >= 10) throw badRequest('at most 10 passkeys can be enrolled');

  const { data: clientData } = decodeClientData(credential.clientDataJSON);
  if (
    clientData.type !== 'webauthn.create' ||
    clientData.challenge !== credential.challenge ||
    clientData.origin !== config.origin ||
    clientData.crossOrigin === true
  ) {
    throw unauthorized('passkey origin or challenge did not match');
  }
  const { counter } = authenticatorData(credential.authenticatorData, config.rpId);
  let approvedCredential;
  if (state.credentials.length > 0) {
    if (!approval) throw unauthorized('an existing passkey must approve enrollment');
    const assertionChallenge = enrollmentApprovalChallenge({ id, publicKey: credential.publicKey });
    const verified = verifyAssertion(approval, assertionChallenge, state, config);
    approvedCredential = verified.credential;
    approvedCredential.counter = verified.counter;
  }
  state.credentials.push({
    id,
    publicKey: credential.publicKey,
    alg: credential.alg,
    counter,
    createdAt: Date.now(),
  });
  return approvedCredential;
}

function validateRunRequest(value) {
  if (
    !isRecord(value) ||
    typeof value.id !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.id) ||
    typeof value.command !== 'string' ||
    !value.command.trim() ||
    value.command.includes('\0') ||
    !Array.isArray(value.keys) ||
    value.keys.some((name) => typeof name !== 'string') ||
    !Number.isSafeInteger(value.expiresAt)
  ) {
    throw badRequest('invalid host command request');
  }
  return value;
}

function validateEnv(value, keys) {
  if (!isRecord(value)) throw badRequest('invalid command environment');
  const names = Object.keys(value);
  if (
    names.length !== keys.length ||
    keys.some((name) => !/^[A-Z][A-Z0-9_]{0,59}_(?:KEY|TOKEN|SECRET|PASSWORD)$/.test(name) || !names.includes(name)) ||
    names.some((name) => typeof value[name] !== 'string' || value[name].includes('\0'))
  ) {
    throw badRequest('command environment does not match requested keys');
  }
  return value;
}

function execute(command, env) {
  return new Promise((resolveRun) => {
    log('host command start', { command });
    let child;
    try {
      child = spawn('/bin/bash', ['-lc', command], {
        cwd: typeof process.getuid === 'function' && process.getuid() === 0 && existsSync('/root') ? '/root' : '/',
        env: {
          PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
          HOME: '/root',
          ...env,
        },
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(typeof process.getuid === 'function' && process.getuid() === 0 ? { uid: 0, gid: 0 } : {}),
      });
    } catch (error) {
      const result = {
        code: null,
        signal: null,
        timedOut: false,
        truncated: false,
        output: '',
        error: error instanceof Error ? error.message : String(error),
      };
      log('host command exit', { command, code: null });
      resolveRun(result);
      return;
    }

    children.add(child);
    let output = Buffer.alloc(0);
    let truncated = false;
    let timedOut = false;
    let spawnError;
    let settled = false;
    let timer;
    let closeFallbackTimer;
    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(closeFallbackTimer);
      children.delete(child);
      const result = spawnError
        ? {
            code: null,
            signal: null,
            timedOut,
            truncated,
            output: output.toString('utf8'),
            error: spawnError.message,
          }
        : { code, signal, timedOut, truncated, output: output.toString('utf8') };
      log('host command exit', { command, code: result.code });
      resolveRun(result);
    };
    const append = (chunk) => {
      const incoming = Buffer.from(chunk);
      if (incoming.length > OUTPUT_LIMIT) {
        output = incoming.subarray(incoming.length - OUTPUT_LIMIT);
        truncated = true;
      } else if (output.length + incoming.length > OUTPUT_LIMIT) {
        output = Buffer.concat([output, incoming]).subarray(-OUTPUT_LIMIT);
        truncated = true;
      } else {
        output = Buffer.concat([output, incoming]);
      }
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    child.on('error', (error) => {
      spawnError = error;
    });

    timer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {}
      }
      closeFallbackTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(child.exitCode, child.signalCode);
      }, 2_000);
    }, TIMEOUT_MS);

    child.on('close', finish);
  });
}

function log(event, fields) {
  process.stdout.write(`${JSON.stringify({ event, ...fields })}\n`);
}

function createRunner(options) {
  const passkeyConfig = readPasskeyConfig(options.config);
  const statePath = join(options.state, 'passkeys.json');
  const state = readState(statePath);
  if (pruneUsed(state)) writeState(options.state, statePath, state);

  async function dispatch(value) {
    if (!isRecord(value) || typeof value.op !== 'string') throw badRequest('invalid host runner operation');
    if (value.op === 'status') return { credentialIds: state.credentials.map((credential) => credential.id) };
    if (value.op === 'enroll') {
      const approvedCredential = verifyEnrollment(value.credential, state, passkeyConfig, value.approval);
      writeState(options.state, statePath, state);
      return { credentialIds: state.credentials.map((credential) => credential.id) };
    }
    if (value.op !== 'run') throw badRequest('invalid host runner operation');
    const request = validateRunRequest(value.request);
    if (request.expiresAt <= Date.now()) throw new RunnerError('expired', 'host command request expired');
    if (state.used[request.id] !== undefined) throw new RunnerError('used', 'host command request was already used');
    const expected = requestChallenge(request);
    const verified = verifyAssertion(value.assertion, expected, state, passkeyConfig);
    const env = validateEnv(value.env, request.keys);
    state.used[request.id] = request.expiresAt;
    verified.credential.counter = verified.counter;
    writeState(options.state, statePath, state);
    return await execute(request.command, env);
  }

  return { dispatch };
}

function send(socket, value, destroy = false) {
  if (!socket.destroyed) {
    socket.end(`${JSON.stringify(value)}\n`, () => {
      if (destroy) socket.destroy();
    });
  }
}

async function main(args = process.argv.slice(2)) {
  const options = parseOptions(args);
  const runner = createRunner(options);
  const socketPath = options.socket;
  try {
    const existing = lstatSync(socketPath);
    if (existing.isSocket()) unlinkSync(socketPath);
    else throw new Error(`${socketPath} exists and is not a socket`);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }

  const server = createServer((socket) => {
    socket.setEncoding('utf8');
    let input = '';
    let handled = false;
    const respond = (value, destroy = false) => {
      if (handled) return;
      handled = true;
      send(socket, value, destroy);
    };
    socket.on('data', (chunk) => {
      if (handled) return;
      if (Buffer.byteLength(input, 'utf8') + Buffer.byteLength(chunk, 'utf8') > REQUEST_LIMIT) {
        respond({ error: 'request too large', code: 'bad_request' }, true);
        return;
      }
      input += chunk;
      const newline = input.indexOf('\n');
      if (newline === -1) return;
      let message;
      try {
        message = JSON.parse(input.slice(0, newline));
      } catch {
        respond({ error: 'invalid JSON request', code: 'bad_request' });
        return;
      }
      void runner.dispatch(message).then(respond, (error) => {
        respond({
          error: error instanceof Error ? error.message : String(error),
          code: error instanceof RunnerError ? error.code : 'bad_request',
        });
      });
    });
    socket.on('end', () => {
      if (!handled) respond({ error: 'request must be newline-terminated', code: 'bad_request' });
    });
    socket.on('error', () => {});
  });

  const shutdown = () => {
    for (const child of children) {
      if (child.pid === undefined) continue;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {}
    }
    server.close(() => {
      try {
        unlinkSync(socketPath);
      } catch {}
      process.exit(0);
    });
  };
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, shutdown);
  server.listen(socketPath, () => {
    chmodSync(socketPath, 0o660);
    log('host runner listening', { socket: socketPath });
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  void main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
