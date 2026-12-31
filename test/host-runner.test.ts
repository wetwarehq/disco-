import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { createConnection, type Socket } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hostEnrollmentApprovalChallenge, hostEnrollmentChallenge, hostRequestChallenge } from '../src/host/challenge.js';
import { requestChallenge as runnerChallenge } from '../deploy/host-runner.mjs';

const runnerPath = fileURLToPath(new URL('../deploy/host-runner.mjs', import.meta.url));
const ORIGIN = 'https://host.test';
const RP_ID = 'host.test';
const ES_ALG = -7;
const ED_ALG = -8;
const RSA_ALG = -257;
let activeSocketPath = '';
let enrolledEs: KeyPair | undefined;
let enrolledEsId = '';

type KeyPair = { publicKey: KeyObject; privateKey: KeyObject };
type HostRequest = { id: string; command: string; keys: string[]; expiresAt: number };

describe('host runner', () => {
  let directory = '';
  let socketPath = '';
  let statePath = '';
  let child: ChildProcess | undefined;

  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), 'disco-host-runner-'));
    socketPath = join(directory, 'host.sock');
    activeSocketPath = socketPath;
    const stateDir = join(directory, 'state');
    statePath = join(stateDir, 'passkeys.json');
    const configPath = join(directory, 'fleet.json');
    writeFileSync(
      configPath,
      JSON.stringify({ integrations: { host: { passkey: { origin: ORIGIN, rpId: RP_ID } } } }),
    );
    const runnerProcess = spawn(
      process.execPath,
      [runnerPath, '--socket', socketPath, '--state', stateDir, '--config', configPath],
      { env: { ...process.env, LEAK: 'runner-only', DISCO_HOST_TIMEOUT_MS: '500' }, stdio: 'ignore' },
    );
    child = runnerProcess;
    await waitForSocket(socketPath, runnerProcess);
  });

  afterAll(async () => {
    if (child?.exitCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
    }
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  it('uses the same request challenge as the daemon', () => {
    const request = { id: 'request-id', command: 'id', keys: ['TEST_TOKEN'], expiresAt: 123456 };
    expect(runnerChallenge(request)).toBe(hostRequestChallenge(request));
  });

  it('enrolls ES256 and rejects tampered, invalid, replayed, expired, and regressed assertions', async () => {
    const es = keyPair(ES_ALG);
    const esId = credentialId();
    enrolledEs = es;
    enrolledEsId = esId;
    const firstCredential = makeCredential(es, ES_ALG, esId, 'first-token');
    expect(await send({ op: 'enroll', credential: firstCredential })).toEqual({ credentialIds: [esId] });
    expect(statSync(statePath).mode & 0o777).toBe(0o600);

    const marker = join(directory, 'authorized-command-ran');
    const first = request(`printf '%s|%s' "$TEST_TOKEN" "\${LEAK-unset}"; touch ${marker}`, ['TEST_TOKEN']);
    const firstAssertion = assertion(es, esId, first, { counter: 1 });
    const firstResult = await send({ op: 'run', request: first, env: { TEST_TOKEN: 'approved-value' }, assertion: firstAssertion });
    expect(firstResult).toMatchObject({ code: 0, signal: null, timedOut: false, truncated: false });
    expect(String(firstResult.output)).toContain('approved-value|unset');
    expect(existsSync(marker)).toBe(true);

    const timeout = request('sleep 0.15; printf alive');
    const timeoutResult = await send({
      op: 'run',
      request: timeout,
      env: {},
      assertion: assertion(es, esId, timeout, { counter: 2 }),
      timeoutMs: 10,
    });
    expect(timeoutResult).toMatchObject({ code: 0, timedOut: false });
    expect(String(timeoutResult.output)).toContain('alive');

    const tamperedCommandMarker = join(directory, 'tampered-command-ran');
    const signedCommand = request('true');
    const alteredCommand = { ...signedCommand, command: `touch ${tamperedCommandMarker}` };
    expect(
      await send({
        op: 'run',
        request: alteredCommand,
        env: {},
        assertion: assertion(es, esId, signedCommand, { counter: 3 }),
      }),
    ).toMatchObject({ code: 'unauthorized' });
    expect(existsSync(tamperedCommandMarker)).toBe(false);

    const tamperedKeysMarker = join(directory, 'tampered-keys-ran');
    const signedKeys = request(`touch ${tamperedKeysMarker}`);
    const alteredKeys = { ...signedKeys, keys: ['TEST_TOKEN'] };
    expect(
      await send({
        op: 'run',
        request: alteredKeys,
        env: { TEST_TOKEN: 'changed' },
        assertion: assertion(es, esId, signedKeys, { counter: 3 }),
      }),
    ).toMatchObject({ code: 'unauthorized' });
    expect(existsSync(tamperedKeysMarker)).toBe(false);

    const wrongOrigin = request('true');
    expect(
      await send({
        op: 'run',
        request: wrongOrigin,
        env: {},
        assertion: assertion(es, esId, wrongOrigin, { counter: 3, origin: 'https://evil.test' }),
      }),
    ).toMatchObject({ code: 'unauthorized' });

    const wrongRp = request('true');
    expect(
      await send({
        op: 'run',
        request: wrongRp,
        env: {},
        assertion: assertion(es, esId, wrongRp, { counter: 3, rpId: 'other.test' }),
      }),
    ).toMatchObject({ code: 'unauthorized' });

    const noUv = request('true');
    expect(
      await send({
        op: 'run',
        request: noUv,
        env: {},
        assertion: assertion(es, esId, noUv, { counter: 3, flags: 0x01 }),
      }),
    ).toMatchObject({ code: 'unauthorized' });

    const unknown = request('true');
    expect(
      await send({
        op: 'run',
        request: unknown,
        env: {},
        assertion: assertion(es, esId, unknown, { counter: 3, credentialId: Buffer.from('unknown').toString('base64url') }),
      }),
    ).toMatchObject({ code: 'unauthorized' });

    const expired = request(`touch ${join(directory, 'expired-command-ran')}`);
    expired.expiresAt = Date.now() - 1;
    expect(
      await send({
        op: 'run',
        request: expired,
        env: {},
        assertion: assertion(es, esId, expired, { counter: 3 }),
      }),
    ).toMatchObject({ code: 'expired' });
    expect(existsSync(join(directory, 'expired-command-ran'))).toBe(false);

    const regression = request('true');
    expect(
      await send({
        op: 'run',
        request: regression,
        env: {},
        assertion: assertion(es, esId, regression, { counter: 2 }),
      }),
    ).toMatchObject({ code: 'unauthorized' });

    expect(
      await send({
        op: 'run',
        request: first,
        env: { TEST_TOKEN: 'approved-value' },
        assertion: firstAssertion,
      }),
    ).toMatchObject({ code: 'used' });
  });

  it('requires an existing passkey for later enrollment and verifies Ed25519 and RS256', async () => {
    const es = enrolledEs!;
    const ed = keyPair(ED_ALG);
    const edId = credentialId();
    const edCredential = makeCredential(ed, ED_ALG, edId, 'ed-token');
    expect(await send({ op: 'enroll', credential: edCredential })).toMatchObject({ code: 'unauthorized' });

    const approvedEd = await send({
      op: 'enroll',
      credential: edCredential,
      approval: enrollmentAssertion(es, enrolledEsId, edCredential, 3),
    });
    expect(approvedEd.credentialIds).toEqual([credentialIdFromState(), edId]);
    const edRun = request('printf ed25519');
    const edResult = await send({
      op: 'run',
      request: edRun,
      env: {},
      assertion: assertion(ed, edId, edRun, { counter: 1 }),
    });
    expect(edResult).toMatchObject({ code: 0 });
    expect(String(edResult.output)).toContain('ed25519');

    const large = request("head -c 70000 /dev/zero | tr '\\000' x; printf tail");
    const largeResult = await send({
      op: 'run',
      request: large,
      env: {},
      assertion: assertion(ed, edId, large, { counter: 2 }),
    });
    expect(largeResult.truncated).toBe(true);
    expect(Buffer.byteLength(String(largeResult.output))).toBe(64 * 1024);
    expect(String(largeResult.output).endsWith('tail')).toBe(true);

    const rsa = keyPair(RSA_ALG);
    const rsaId = credentialId();
    const rsaCredential = makeCredential(rsa, RSA_ALG, rsaId, 'rsa-token');
    const acceptedRsa = await send({
      op: 'enroll',
      credential: rsaCredential,
      approval: enrollmentAssertion(es, enrolledEsId, rsaCredential, 4),
    });
    expect(acceptedRsa.credentialIds).toContain(rsaId);
    const rsaRun = request('printf rs256');
    const rsaResult = await send({
        op: 'run',
        request: rsaRun,
        env: {},
        assertion: assertion(rsa, rsaId, rsaRun, { counter: 1 }),
      });
    expect(rsaResult).toMatchObject({ code: 0 });
    expect(String(rsaResult.output)).toContain('rs256');

    const orphanPidPath = join(directory, 'orphaned-child.pid');
    const orphaned = request(`setsid sh -c 'echo $$ > ${orphanPidPath}; exec sleep 6' & sleep 30`);
    const startedAt = Date.now();
    const orphanedResult = await send({
      op: 'run',
      request: orphaned,
      env: {},
      assertion: assertion(rsa, rsaId, orphaned, { counter: 2 }),
    });
    try {
      process.kill(Number(readFileSync(orphanPidPath, 'utf8')), 'SIGKILL');
    } catch {}
    expect(orphanedResult.timedOut).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it('rejects malformed JSON', async () => {
    await expect(sendLine('{invalid}\n')).resolves.toEqual({
      error: 'invalid JSON request',
      code: 'bad_request',
    });
  });

  it('rejects and destroys connections with oversized requests', async () => {
    await expect(sendLine(`${' '.repeat(64 * 1024 + 1)}\n`)).resolves.toEqual({
      error: 'request too large',
      code: 'bad_request',
    });
  });

  function credentialIdFromState(): string {
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as { credentials: { id: string }[] };
    return state.credentials[0]!.id;
  }

  function request(command: string, keys: string[] = []): HostRequest {
    return { id: cryptoRandomId(), command, keys, expiresAt: Date.now() + 60_000 };
  }
});

function keyPair(alg: number): KeyPair {
  if (alg === ES_ALG) return generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  if (alg === ED_ALG) return generateKeyPairSync('ed25519');
  return generateKeyPairSync('rsa', { modulusLength: 2048, publicExponent: 0x10001 });
}

function credentialId(): string {
  return randomBytes(24).toString('base64url');
}

function makeCredential(pair: KeyPair, alg: number, id: string, token: string) {
  const publicKey = pair.publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  const challenge = hostEnrollmentChallenge(token);
  return {
    id,
    publicKey: publicKey.toString('base64url'),
    alg,
    clientDataJSON: Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge, origin: ORIGIN })).toString(
      'base64url',
    ),
    authenticatorData: authData(RP_ID, 0, 0x05).toString('base64url'),
    challenge,
  };
}

function enrollmentAssertion(
  pair: KeyPair,
  id: string,
  credential: { id: string; publicKey: string },
  counter: number,
) {
  return assertionForChallenge(pair, id, hostEnrollmentApprovalChallenge(credential), { counter });
}

function assertion(
  pair: KeyPair,
  id: string,
  request: HostRequest,
  options: {
    counter?: number;
    origin?: string;
    rpId?: string;
    flags?: number;
    credentialId?: string;
  } = {},
) {
  return assertionForChallenge(pair, id, hostRequestChallenge(request), options);
}

function assertionForChallenge(
  pair: KeyPair,
  id: string,
  challenge: string,
  options: {
    counter?: number;
    origin?: string;
    rpId?: string;
    flags?: number;
    credentialId?: string;
  } = {},
) {
  const clientDataJSON = Buffer.from(
    JSON.stringify({
      type: 'webauthn.get',
      challenge,
      origin: options.origin ?? ORIGIN,
    }),
  );
  const authenticator = authData(options.rpId ?? RP_ID, options.counter ?? 1, options.flags ?? 0x05);
  const clientDataHash = createHash('sha256').update(clientDataJSON).digest();
  const signed = Buffer.concat([authenticator, clientDataHash]);
  const algorithm = pair.privateKey.asymmetricKeyType === 'ed25519' ? null : 'sha256';
  const signature =
    pair.privateKey.asymmetricKeyType === 'ec'
      ? sign(algorithm, signed, { key: pair.privateKey, dsaEncoding: 'der' })
      : sign(algorithm, signed, pair.privateKey);
  return {
    credentialId: options.credentialId ?? id,
    authenticatorData: authenticator.toString('base64url'),
    clientDataJSON: clientDataJSON.toString('base64url'),
    signature: signature.toString('base64url'),
  };
}

function authData(rpId: string, counter: number, flags: number): Buffer {
  const value = Buffer.alloc(37);
  createHash('sha256').update(rpId, 'utf8').digest().copy(value);
  value[32] = flags;
  value.writeUInt32BE(counter, 33);
  return value;
}

function cryptoRandomId(): string {
  const bytes = randomBytes(16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function waitForSocket(path: string, process: ChildProcess): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (process.exitCode !== null) throw new Error(`host runner exited with ${process.exitCode}`);
    try {
      const socket = await connect(path);
      socket.destroy();
      return;
    } catch {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
    }
  }
  throw new Error('host runner did not create its socket');
}

function connect(path: string): Promise<Socket> {
  return new Promise((resolveConnect, reject) => {
    const socket = createConnection(path);
    socket.once('connect', () => resolveConnect(socket));
    socket.once('error', reject);
  });
}

async function send(value: Record<string, unknown>): Promise<Record<string, unknown>> {
  return sendLine(`${JSON.stringify(value)}\n`);
}

async function sendLine(line: string): Promise<Record<string, unknown>> {
  const socket = await connect(activeSocketPath);
  socket.setEncoding('utf8');
  return new Promise((resolveResponse, reject) => {
    let output = '';
    socket.on('data', (chunk: string) => {
      output += chunk;
      const newline = output.indexOf('\n');
      if (newline === -1) return;
      socket.destroy();
      try {
        resolveResponse(JSON.parse(output.slice(0, newline)) as Record<string, unknown>);
      } catch (error) {
        reject(error);
      }
    });
    socket.once('error', reject);
    socket.write(line);
  });
}
