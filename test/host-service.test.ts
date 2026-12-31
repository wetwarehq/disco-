import { describe, expect, it, vi } from 'vitest';
import { HostRunnerError, type HostAssertion, type HostCredential, type HostResult, type HostRunner } from '../src/host/client.js';
import { hostEnrollmentChallenge } from '../src/host/challenge.js';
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
