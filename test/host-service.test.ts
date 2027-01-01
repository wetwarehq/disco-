import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostRunnerError, type HostAssertion, type HostCredential, type HostResult, type HostRunner } from '../src/host/client.js';
import { hostEnrollmentChallenge } from '../src/host/challenge.js';
import { executeHostDirectives, formatHostStatus } from '../src/host/directives.js';
import { HostError, HostService, type HostRecord } from '../src/host/service.js';

const USER = '123456789012345678';
const KEY = 'TEST_API_KEY';
const ASSERTION: HostAssertion = {
  credentialId: 'credential',
  authenticatorData: 'auth-data',
  clientDataJSON: 'client-data',
  signature: 'signature',
};
const CREDENTIAL: HostCredential = {
  id: 'credential-id',
  publicKey: 'public-key',
  alg: -7,
  clientDataJSON: 'client-data',
  authenticatorData: 'auth-data',
  challenge: 'untrusted-challenge',
};
const RESULT: HostResult = { code: 0, signal: null, timedOut: false, truncated: false, output: 'ok' };

function runner(overrides: Partial<HostRunner> = {}): HostRunner {
  return {
    status: vi.fn(async () => []),
    run: vi.fn(async () => RESULT),
    enroll: vi.fn(async () => ['credential-id']),
    ...overrides,
  };
}

function service(options: {
  env?: Record<string, string | undefined>;
  now?: () => number;
  runner?: HostRunner;
  onFinished?: (record: HostRecord) => void;
  log?: (event: string, fields: Record<string, unknown>) => void;
} = {}) {
  const env = options.env ?? { [KEY]: 'initial-value' };
  return new HostService([USER], {
    getEnv: (name) => env[name],
    now: options.now,
    runner: options.runner ?? runner(),
    onFinished: options.onFinished,
    log: options.log,
  });
}

describe('HostService', () => {
  it('runs once after a passkey assertion and passes key values as of approval time', async () => {
    const env = { [KEY]: 'initial-value' };
    const mockRunner = runner();
    const onFinished = vi.fn();
    const host = service({ env, runner: mockRunner, onFinished });
    const request = host.request('  echo ok  ', [KEY, KEY], 'bot', '42');
    host.setMessage(request.id, 'message-1');
    env[KEY] = 'rotated-value';

    const approval = host.approveWithPasskey(request.id, ASSERTION);
    expect(host.get(request.id)).toMatchObject({ status: 'running', channelId: '42', messageId: 'message-1' });
    await expect(approval).resolves.toMatchObject({ status: 'done', approvedBy: 'passkey', command: 'echo ok' });
    expect(mockRunner.run).toHaveBeenCalledTimes(1);
    expect(mockRunner.run).toHaveBeenCalledWith(
      { id: request.id, command: 'echo ok', keys: [KEY], expiresAt: request.expiresAt },
      { [KEY]: 'rotated-value' },
      ASSERTION,
    );
    expect(request.keys).toEqual([KEY]);
    expect(onFinished).toHaveBeenCalledOnce();
    expectHostError(() => host.approveWithPasskey(request.id, ASSERTION), 409);
  });

  it('does not run an unapproved request and reverts failed assertions to pending', async () => {
    const mockRunner = runner({
      run: vi.fn(async () => {
        throw new HostRunnerError('passkey assertion was not accepted', 'unauthorized');
      }),
    });
    const host = service({ runner: mockRunner });
    const request = host.request('true', [], 'bot');
    expect(mockRunner.run).not.toHaveBeenCalled();
    await expect(host.approveWithPasskey(request.id, ASSERTION)).rejects.toMatchObject({ status: 401 });
    expect(host.get(request.id)?.status).toBe('pending');
  });

  it('restores a request to pending when a requested key disappears before approval', async () => {
    let value: string | undefined = 'present';
    const mockRunner = runner();
    const host = new HostService([USER], {
      getEnv: (name) => (name === KEY ? value : undefined),
      runner: mockRunner,
      log: () => {},
    });
    const request = host.request('echo "$TEST_API_KEY"', [KEY], 'bot');
    value = undefined;

    let error: unknown;
    try {
      host.approveWithPasskey(request.id, ASSERTION);
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({
      status: 409,
      message: `Key ${KEY} is no longer set in the environment.`,
    });
    expect(host.get(request.id)).toMatchObject({ status: 'pending' });
    expect(host.get(request.id)?.approvedBy).toBeUndefined();
    expect(mockRunner.run).not.toHaveBeenCalled();
  });

  it('claims approval synchronously so concurrent passkey approvals cannot run twice', async () => {
    let finish: ((result: HostResult) => void) | undefined;
    const mockRunner = runner({
      run: vi.fn(
        () =>
          new Promise<HostResult>((resolve) => {
            finish = resolve;
          }),
      ),
    });
    const host = service({ runner: mockRunner });
    const request = host.request('true', [], 'bot');
    const first = host.approveWithPasskey(request.id, ASSERTION);
    expectHostError(() => host.approveWithPasskey(request.id, ASSERTION), 409);
    expect(mockRunner.run).toHaveBeenCalledOnce();
    finish!(RESULT);
    await expect(first).resolves.toMatchObject({ status: 'done' });
  });

  it('expires requests before approval', () => {
    let now = 100;
    const host = service({ now: () => now });
    const request = host.request('true', [], 'bot');
    now = request.expiresAt;
    expectHostError(() => host.approveWithPasskey(request.id, ASSERTION), 410);
    expect(host.get(request.id)?.status).toBe('expired');
  });

  it('refuses non-allowlisted denial and cannot approve a denied request', () => {
    const host = service();
    const request = host.request('true', [], 'bot');
    expectHostError(() => host.deny(request.id, '999'), 403);
    expect(host.deny(request.id, USER).status).toBe('denied');
    expectHostError(() => host.approveWithPasskey(request.id, ASSERTION), 409);
  });

  it('cancels pending host commands in a deleted thread after expiring old requests', async () => {
    let now = 100;
    const log = vi.fn();
    const host = service({ now: () => now, log });
    const expired = host.request('echo expired', [], 'bot', 'thread-a');
    now = expired.expiresAt;
    const cancelled = host.request('echo cancelled', [], 'bot', 'thread-a');
    const otherChannel = host.request('echo other', [], 'bot', 'thread-b');

    const records = host.cancelChannel('thread-a');
    expect(records).toEqual([cancelled]);
    expect(cancelled).toMatchObject({ status: 'denied' });
    expect(otherChannel.status).toBe('pending');
    expect(expired.status).toBe('expired');
    expect(log).toHaveBeenCalledWith('host command cancelled', {
      id: cancelled.id,
      command: 'echo cancelled',
      reason: 'thread deleted',
    });
    expectHostError(() => host.deny(cancelled.id, USER), 409, 'This request is no longer pending.');
    expectHostError(
      () => host.approveWithPasskey(cancelled.id, ASSERTION),
      409,
      'This request is no longer pending.',
    );
    await expect(host.approveWithPasskey(otherChannel.id, ASSERTION)).resolves.toMatchObject({ status: 'done' });
  });

  it('rejects protected, invalid, and missing environment keys', () => {
    const host = service({
      env: {
        [KEY]: 'present',
        DISCO_WALLET_EVM_KEY: 'protected',
        HTTP_TOKEN: 'protected',
      },
    });
    for (const name of ['DISCO_WALLET_EVM_KEY', 'HTTP_TOKEN']) {
      expect(() => host.request('true', [name], 'bot')).toThrow('protected');
    }
    expect(() => host.request('true', ['bad-key'], 'bot')).toThrow('Invalid key name');
    expect(() => host.request('true', ['MISSING_TOKEN'], 'bot')).toThrow('not set in the environment');
  });

  it('validates command size, NUL characters, and key count', () => {
    const host = service();
    expect(() => host.request(' '.repeat(1501), [], 'bot')).toThrow('1–1500');
    expect(() => host.request('a'.repeat(1501), [], 'bot')).toThrow('1–1500');
    expect(() => host.request('echo\0bad', [], 'bot')).toThrow('NUL');
    expect(() =>
      host.request(
        'true',
        ['A_KEY', 'B_KEY', 'C_KEY', 'D_KEY', 'E_KEY', 'F_KEY', 'G_KEY', 'H_KEY', 'I_KEY'],
        'bot',
      ),
    ).toThrow('At most 8');
  });

  it('records runner failures as completed results', async () => {
    const host = service({
      runner: runner({
        run: vi.fn(async () => {
          throw new Error('socket closed');
        }),
      }),
    });
    const request = host.request('true', [], 'bot');
    await expect(host.approveWithPasskey(request.id, ASSERTION)).resolves.toMatchObject({
      status: 'done',
      result: {
        code: null,
        signal: null,
        timedOut: false,
        truncated: false,
        output: '',
        error: 'socket closed',
      },
    });
  });

  it('issues allowlisted, expiring, single-use enrollment tokens', async () => {
    let now = 100;
    const mockRunner = runner();
    const host = service({ now: () => now, runner: mockRunner });
    expectHostError(() => host.issueEnrollToken('999'), 403);
    const token = host.issueEnrollToken(USER);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    host.validateEnrollToken(token);
    await expect(host.enroll(token, CREDENTIAL)).resolves.toEqual(['credential-id']);
    expect(mockRunner.enroll).toHaveBeenCalledWith(
      { ...CREDENTIAL, challenge: hostEnrollmentChallenge(token) },
      undefined,
    );
    expectHostError(() => host.validateEnrollToken(token), 401);

    const expiring = host.issueEnrollToken(USER);
    now += 10 * 60 * 1000;
    expectHostError(() => host.validateEnrollToken(expiring), 401);
  });

  it('keeps a setup token available after a rejected enrollment assertion', async () => {
    const mockRunner = runner({
      enroll: vi
        .fn()
        .mockRejectedValueOnce(new HostRunnerError('approval required', 'unauthorized'))
        .mockResolvedValueOnce(['credential-id']),
    });
    const host = service({ runner: mockRunner });
    const token = host.issueEnrollToken(USER);
    await expect(host.enroll(token, CREDENTIAL)).rejects.toMatchObject({ status: 401 });
    expect(() => host.validateEnrollToken(token)).not.toThrow();
    await expect(host.enroll(token, CREDENTIAL, ASSERTION)).resolves.toEqual(['credential-id']);
    expectHostError(() => host.validateEnrollToken(token), 401);
  });

  it('logs command metadata but not key values', async () => {
    const log = vi.fn();
    const host = service({ log });
    const request = host.request('echo safe', [KEY], 'bot');
    await host.approveWithPasskey(request.id, ASSERTION);
    const entries = JSON.stringify(log.mock.calls);
    expect(entries).toContain('host command requested');
    expect(entries).toContain('host command approved');
    expect(entries).toContain('host command finished');
    expect(entries).toContain(KEY);
    expect(entries).not.toContain('initial-value');
  });

  it('returns enrolled credentials from runner status', async () => {
    const mockRunner = runner({ status: vi.fn(async () => ['credential-id']) });
    const host = service({ runner: mockRunner });
    await expect(host.runnerStatus()).resolves.toEqual(['credential-id']);
  });
});

function expectHostError(action: () => unknown, status: number, message?: string): void {
  try {
    action();
    throw new Error('expected HostError');
  } catch (error) {
    expect(error).toBeInstanceOf(HostError);
    expect(error).toMatchObject({ status, ...(message ? { message } : {}) });
  }
}

const FINISHED_RETENTION_MS = 60 * 60 * 1000;
const MAX_RECORDS = 200;

function countRows(dbPath: string): number {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare('SELECT COUNT(*) AS n FROM host_requests').get();
    if (!row || typeof row.n !== 'number') throw new Error('expected host_requests count');
    return row.n;
  } finally {
    db.close();
  }
}

function hasRow(dbPath: string, id: string): boolean {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare('SELECT id FROM host_requests WHERE id = ?').get(id) !== undefined;
  } finally {
    db.close();
  }
}

function dumpRows(dbPath: string): string {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return JSON.stringify(db.prepare('SELECT * FROM host_requests').all());
  } finally {
    db.close();
  }
}

function readDbBytes(dir: string): Buffer {
  const names = readdirSync(dir)
    .filter((name) => name.startsWith('host.db'))
    .sort();
  return Buffer.concat(names.map((name) => readFileSync(join(dir, name))));
}

describe('HostService persistence', () => {
  const dirs: string[] = [];
  const hosts: HostService[] = [];

  afterEach(() => {
    for (const host of hosts) host.close();
    hosts.length = 0;
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    dirs.length = 0;
  });

  function open(options: {
    dir?: string;
    env?: Record<string, string | undefined>;
    now?: () => number;
    runner?: HostRunner;
  } = {}) {
    const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'disco-host-'));
    if (!options.dir) dirs.push(dir);
    const dbPath = join(dir, 'host.db');
    const env = options.env ?? { [KEY]: 'initial-value' };
    const host = new HostService([USER], {
      dbPath,
      getEnv: (name) => env[name],
      now: options.now,
      runner: options.runner ?? runner(),
      log: () => {},
    });
    hosts.push(host);
    return { host, dbPath, dir, env };
  }

  it('reloads a pending record and approves it once', async () => {
    const mockRunner = runner();
    const { host, dir } = open({ runner: mockRunner });
    const request = host.request('  echo ok  ', [KEY, KEY], 'bot', '42');
    host.setMessage(request.id, 'message-1');
    host.close();

    const { host: restarted } = open({ dir, runner: mockRunner });
    expect(restarted.get(request.id)).toEqual({
      id: request.id,
      command: 'echo ok',
      keys: [KEY],
      requestedBy: 'bot',
      channelId: '42',
      messageId: 'message-1',
      status: 'pending',
      createdAt: request.createdAt,
      expiresAt: request.expiresAt,
    });
    await expect(restarted.approveWithPasskey(request.id, ASSERTION)).resolves.toMatchObject({
      status: 'done',
      approvedBy: 'passkey',
    });
    expect(mockRunner.run).toHaveBeenCalledOnce();
    expectHostError(() => restarted.approveWithPasskey(request.id, ASSERTION), 409);
  });

  it('keeps a running record visible after restart and does not run it again', async () => {
    let finish: ((result: HostResult) => void) | undefined;
    const firstRunner = runner({
      run: vi.fn(
        () =>
          new Promise<HostResult>((resolve) => {
            finish = resolve;
          }),
      ),
    });
    const { host, dir } = open({ runner: firstRunner });
    const request = host.request('true', [], 'bot');
    const approval = host.approveWithPasskey(request.id, ASSERTION);
    expect(host.get(request.id)).toMatchObject({ status: 'running', approvedBy: 'passkey' });

    const secondRunner = runner();
    const { host: restarted } = open({ dir, runner: secondRunner });
    expect(restarted.get(request.id)).toEqual({
      id: request.id,
      command: 'true',
      keys: [],
      requestedBy: 'bot',
      status: 'running',
      createdAt: request.createdAt,
      expiresAt: request.expiresAt,
      approvedBy: 'passkey',
    });
    expectHostError(
      () => restarted.approveWithPasskey(request.id, ASSERTION),
      409,
      'This request is no longer pending.',
    );
    expect(secondRunner.run).not.toHaveBeenCalled();
    expect(firstRunner.run).toHaveBeenCalledOnce();

    finish!(RESULT);
    await expect(approval).resolves.toMatchObject({ status: 'done' });
  });

  it('preserves completed results across restart and reports status instead of not found', async () => {
    const completed: HostResult = {
      code: 2,
      signal: 'SIGTERM',
      timedOut: true,
      truncated: true,
      output: 'partial-output',
    };
    const mockRunner = runner({
      run: vi.fn(async (request) => {
        if (request.command === 'fail') throw new Error('socket closed');
        return completed;
      }),
    });
    const { host, dir } = open({ runner: mockRunner });
    const done = host.request('echo partial', [], 'bot', '42');
    host.setMessage(done.id, 'msg-done');
    const failed = host.request('fail', [], 'bot');
    await expect(host.approveWithPasskey(done.id, ASSERTION)).resolves.toMatchObject({
      status: 'done',
      approvedBy: 'passkey',
      result: completed,
    });
    await expect(host.approveWithPasskey(failed.id, ASSERTION)).resolves.toMatchObject({
      status: 'done',
      result: {
        code: null,
        signal: null,
        timedOut: false,
        truncated: false,
        output: '',
        error: 'socket closed',
      },
    });
    host.close();

    const { host: restarted } = open({ dir, runner: runner() });
    expect(restarted.get(done.id)).toEqual({
      id: done.id,
      command: 'echo partial',
      keys: [],
      requestedBy: 'bot',
      channelId: '42',
      messageId: 'msg-done',
      status: 'done',
      createdAt: done.createdAt,
      expiresAt: done.expiresAt,
      approvedBy: 'passkey',
      result: completed,
    });
    expect(restarted.get(failed.id)).toEqual({
      id: failed.id,
      command: 'fail',
      keys: [],
      requestedBy: 'bot',
      status: 'done',
      createdAt: failed.createdAt,
      expiresAt: failed.expiresAt,
      approvedBy: 'passkey',
      result: {
        code: null,
        signal: null,
        timedOut: false,
        truncated: false,
        output: '',
        error: 'socket closed',
      },
    });
    const outputs = await executeHostDirectives(
      {
        request: async () => {
          throw new Error('unused');
        },
        status: (id) => restarted.get(id),
      },
      [
        { op: 'status', id: done.id },
        { op: 'status', id: failed.id },
        { op: 'status', id: 'missing-id' },
      ],
      { channelId: '42' },
    );
    expect(outputs[0]).toBe(formatHostStatus(restarted.get(done.id)!));
    expect(outputs[0]).not.toContain('was not found');
    expect(outputs[1]).toContain('socket closed');
    expect(outputs[1]).not.toContain('was not found');
    expect(outputs[2]).toBe('Host request `missing-id` was not found.');
  });

  it('persists denied, cancelled, and expired records and blocks later approval', () => {
    let now = 5_000;
    const { host, dir } = open({ now: () => now });
    const denied = host.request('echo denied', [], 'bot', 'thread-a');
    const cancelled = host.request('echo cancelled', [], 'bot', 'thread-a');
    const expiring = host.request('echo expiring', [], 'bot', 'thread-b');
    now = expiring.createdAt + 1_000;
    const kept = host.request('echo kept', [], 'bot', 'thread-b');
    expect(host.deny(denied.id, USER).status).toBe('denied');
    expect(host.cancelChannel('thread-a')).toEqual([cancelled]);
    host.close();

    now = expiring.expiresAt;
    const { host: restarted } = open({ dir, now: () => now });
    expect(restarted.get(denied.id)?.status).toBe('denied');
    expect(restarted.get(cancelled.id)?.status).toBe('denied');
    expect(restarted.get(expiring.id)?.status).toBe('expired');
    expect(restarted.get(kept.id)?.status).toBe('pending');
    expectHostError(() => restarted.approveWithPasskey(denied.id, ASSERTION), 409);
    expectHostError(() => restarted.approveWithPasskey(cancelled.id, ASSERTION), 409);
    expectHostError(() => restarted.approveWithPasskey(expiring.id, ASSERTION), 410);
    restarted.close();

    now = expiring.createdAt;
    const { host: rewound } = open({ dir, now: () => now });
    expect(rewound.get(expiring.id)?.status).toBe('expired');
    expectHostError(() => rewound.approveWithPasskey(expiring.id, ASSERTION), 410);
  });

  it('persists runner expiry and a rejected assertion revert', async () => {
    const expiredRunner = runner({
      run: vi.fn(async () => {
        throw new HostRunnerError('request expired', 'expired');
      }),
    });
    const { host, dir } = open({ runner: expiredRunner });
    const expired = host.request('echo expire-runner', [], 'bot');
    await expect(host.approveWithPasskey(expired.id, ASSERTION)).rejects.toMatchObject({ status: 410 });
    host.close();
    const { host: expiredRestart } = open({ dir });
    expect(expiredRestart.get(expired.id)?.status).toBe('expired');
    expectHostError(() => expiredRestart.approveWithPasskey(expired.id, ASSERTION), 410);
    expiredRestart.close();

    const rejectedRunner = runner({
      run: vi.fn(async () => {
        throw new HostRunnerError('passkey assertion was not accepted', 'unauthorized');
      }),
    });
    const rejected = open({ runner: rejectedRunner });
    const request = rejected.host.request('true', [], 'bot');
    await expect(rejected.host.approveWithPasskey(request.id, ASSERTION)).rejects.toMatchObject({ status: 401 });
    rejected.host.close();
    const { host: restarted } = open({ dir: rejected.dir, runner: runner() });
    expect(restarted.get(request.id)).toMatchObject({ status: 'pending' });
    expect(restarted.get(request.id)?.approvedBy).toBeUndefined();
    await expect(restarted.approveWithPasskey(request.id, ASSERTION)).resolves.toMatchObject({ status: 'done' });
  });

  it('does not persist a running claim when a requested key disappears', () => {
    const env: Record<string, string | undefined> = { [KEY]: 'present' };
    const { host, dir } = open({ env });
    const request = host.request('echo "$TEST_API_KEY"', [KEY], 'bot');
    env[KEY] = undefined;
    expectHostError(() => host.approveWithPasskey(request.id, ASSERTION), 409, `Key ${KEY} is no longer set in the environment.`);
    expect(host.get(request.id)).toMatchObject({ status: 'pending' });
    expect(host.get(request.id)?.approvedBy).toBeUndefined();
    host.close();

    const { host: restarted } = open({ dir, env: { [KEY]: 'present' } });
    expect(restarted.get(request.id)).toMatchObject({ status: 'pending' });
    expect(restarted.get(request.id)?.approvedBy).toBeUndefined();
  });

  it('removes aged finished records from sqlite on get and on restart', () => {
    let now = 80_000;
    const aged = open({ now: () => now });
    const viaGet = aged.host.request('echo get', [], 'bot');
    aged.host.deny(viaGet.id, USER);
    now += FINISHED_RETENTION_MS + 1;
    expect(aged.host.get(viaGet.id)).toBeUndefined();
    aged.host.close();
    expect(countRows(aged.dbPath)).toBe(0);
    expect(hasRow(aged.dbPath, viaGet.id)).toBe(false);

    now = 90_000;
    const restartedCase = open({ now: () => now });
    const viaRestart = restartedCase.host.request('echo restart', [], 'bot');
    restartedCase.host.deny(viaRestart.id, USER);
    restartedCase.host.close();
    now += FINISHED_RETENTION_MS + 1;
    const { host: restarted } = open({ dir: restartedCase.dir, now: () => now });
    expect(restarted.get(viaRestart.id)).toBeUndefined();
    restarted.close();
    expect(countRows(restartedCase.dbPath)).toBe(0);
    expect(hasRow(restartedCase.dbPath, viaRestart.id)).toBe(false);
  });

  it('caps persisted records at MAX_RECORDS', () => {
    let now = 1_000;
    const { host, dir, dbPath } = open({ now: () => now, env: {} });
    const ids: string[] = [];
    for (let i = 0; i < MAX_RECORDS + 1; i += 1) {
      now += 1;
      ids.push(host.request(`echo ${i}`, [], 'bot').id);
    }
    expect(host.get(ids[0]!)).toBeUndefined();
    expect(host.get(ids[1]!)?.command).toBe('echo 1');
    expect(host.get(ids[MAX_RECORDS]!)?.command).toBe(`echo ${MAX_RECORDS}`);
    host.close();
    expect(countRows(dbPath)).toBe(MAX_RECORDS);
    expect(hasRow(dbPath, ids[0]!)).toBe(false);
    expect(hasRow(dbPath, ids[1]!)).toBe(true);

    const { host: restarted } = open({ dir, now: () => now, env: {} });
    expect(restarted.get(ids[0]!)).toBeUndefined();
    expect(restarted.get(ids[MAX_RECORDS]!)?.command).toBe(`echo ${MAX_RECORDS}`);
    restarted.close();
    expect(countRows(dbPath)).toBe(MAX_RECORDS);
  });

  it('does not write secret values, passkey assertions, or enroll tokens', async () => {
    const secret = 'super-secret-value';
    const assertion: HostAssertion = { ...ASSERTION, signature: 'passkey-assertion-not-stored' };
    const mockRunner = runner({
      run: vi.fn(async (_request, env) => {
        expect(env[KEY]).toBe(secret);
        return { code: 0, signal: null, timedOut: false, truncated: false, output: 'ran' };
      }),
    });
    const { host, dir, dbPath } = open({ env: { [KEY]: secret }, runner: mockRunner });
    const token = host.issueEnrollToken(USER);
    const request = host.request('echo "$TEST_API_KEY"', [KEY], 'bot');
    await host.approveWithPasskey(request.id, assertion);
    host.close();

    const bytes = readDbBytes(dir);
    const rows = dumpRows(dbPath);
    expect(bytes.includes(Buffer.from(secret))).toBe(false);
    expect(rows).not.toContain(secret);
    expect(bytes.includes(Buffer.from(KEY))).toBe(true);
    expect(rows).toContain(KEY);
    expect(bytes.includes(Buffer.from(assertion.signature))).toBe(false);
    expect(rows).not.toContain(assertion.signature);
    expect(bytes.includes(Buffer.from(token))).toBe(false);
    expect(rows).not.toContain(token);
    expect(bytes.includes(Buffer.from(assertion.authenticatorData))).toBe(false);
    expect(bytes.includes(Buffer.from(assertion.clientDataJSON))).toBe(false);
  });

  it('skips malformed rows and omits corrupt optional results on startup', () => {
    const now = 1_000_000;
    const { host, dbPath, dir } = open({ now: () => now, env: { [KEY]: 'present' } });
    host.close();
    const db = new DatabaseSync(dbPath);
    const insert = db.prepare(`
      INSERT INTO host_requests (
        id, command, keys_json, requested_by, channel_id, message_id,
        status, created_at, expires_at, approved_by, result_json, finished_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insert.run('bad-keys', 'true', '{', 'bot', null, null, 'pending', now, now + 60_000, null, null, null);
    insert.run('bad-status', 'true', '[]', 'bot', null, null, 'nope', now, now + 60_000, null, null, null);
    insert.run(
      'bad-result',
      'true',
      '[]',
      'bot',
      null,
      null,
      'done',
      now,
      now + 60_000,
      'passkey',
      '{not-json',
      now,
    );
    insert.run('good', 'uptime', JSON.stringify([KEY]), 'bot', 'chan', null, 'pending', now, now + 60_000, null, null, null);
    db.close();

    const { host: restarted } = open({ dir, now: () => now, env: { [KEY]: 'present' } });
    expect(restarted.get('bad-keys')).toBeUndefined();
    expect(restarted.get('bad-status')).toBeUndefined();
    expect(restarted.get('bad-result')).toEqual({
      id: 'bad-result',
      command: 'true',
      keys: [],
      requestedBy: 'bot',
      status: 'done',
      createdAt: now,
      expiresAt: now + 60_000,
      approvedBy: 'passkey',
    });
    expect(restarted.get('good')).toEqual({
      id: 'good',
      command: 'uptime',
      keys: [KEY],
      requestedBy: 'bot',
      channelId: 'chan',
      status: 'pending',
      createdAt: now,
      expiresAt: now + 60_000,
    });
  });
});
