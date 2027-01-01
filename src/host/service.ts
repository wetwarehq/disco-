import { randomBytes, randomUUID } from 'node:crypto';
import { protectedName } from '../http/secrets.js';
import {
  DEFAULT_HOST_SOCKET,
  HostClient,
  HostRunnerError,
  type HostAssertion,
  type HostCredential,
  type HostRunner,
} from './client.js';
import { hostEnrollmentChallenge } from './challenge.js';
import { HostStore, type HostRecord } from './store.js';

export type { HostRecord, HostStatus } from './store.js';

const KEY_NAME = /^[A-Z][A-Z0-9_]{0,59}_(?:KEY|TOKEN|SECRET|PASSWORD)$/;
const REQUEST_TTL_MS = 10 * 60 * 1000;
const FINISHED_RETENTION_MS = 60 * 60 * 1000;
const MAX_RECORDS = 200;
const MAX_KEYS = 8;

interface EnrollTokenRecord {
  userId: string;
  expiresAt: number;
  running: boolean;
}

export class HostError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = 'HostError';
  }
}

export interface HostServiceOptions {
  dbPath?: string;
  getEnv?: (name: string) => string | undefined;
  now?: () => number;
  runner?: HostRunner;
  origin?: string;
  rpId?: string;
  onFinished?: (record: HostRecord) => void | Promise<void>;
  log?: (event: string, fields: Record<string, unknown>) => void;
}

export class HostService {
  private readonly records = new Map<string, HostRecord>();
  private readonly finishedAt = new Map<string, number>();
  private readonly enrollTokens = new Map<string, EnrollTokenRecord>();
  private readonly store?: HostStore;
  private readonly allowedUsers: Set<string>;
  private readonly getEnv: (name: string) => string | undefined;
  private readonly now: () => number;
  private readonly runner: HostRunner;
  private readonly logger: NonNullable<HostServiceOptions['log']>;
  private readonly onFinished?: HostServiceOptions['onFinished'];
  readonly origin: string;
  readonly rpId: string;

  constructor(allowedUsers: readonly string[], options: HostServiceOptions = {}) {
    this.allowedUsers = new Set(allowedUsers);
    this.getEnv = options.getEnv ?? ((name) => process.env[name]);
    this.now = options.now ?? Date.now;
    this.runner = options.runner ?? new HostClient(DEFAULT_HOST_SOCKET);
    this.origin = options.origin ?? 'https://host.getwetware.xyz';
    this.rpId = options.rpId ?? 'host.getwetware.xyz';
    this.onFinished = options.onFinished;
    this.logger =
      options.log ??
      ((event, fields) => {
        console.log(JSON.stringify({ event, ...fields }));
      });
    this.store = options.dbPath ? new HostStore(options.dbPath) : undefined;
    if (!this.store) return;
    for (const entry of this.store.loadAll()) {
      this.records.set(entry.record.id, entry.record);
      if (entry.finishedAt !== undefined) this.finishedAt.set(entry.record.id, entry.finishedAt);
    }
    this.prune();
  }

  request(command: string, keys: string[], requestedBy: string, channelId?: string): HostRecord {
    const normalized = typeof command === 'string' ? command.trim() : '';
    if (!normalized || normalized.length > 1500 || normalized.includes('\0')) {
      throw new HostError('Command must be 1–1500 characters and must not contain NUL.');
    }
    if (!Array.isArray(keys)) throw new HostError('Keys must be an array of names.');
    const uniqueKeys = [...new Set(keys)];
    if (uniqueKeys.length > MAX_KEYS) throw new HostError(`At most ${MAX_KEYS} keys can be passed.`);
    for (const name of uniqueKeys) {
      if (typeof name !== 'string' || !KEY_NAME.test(name)) {
        throw new HostError(`Invalid key name: ${String(name)}.`);
      }
      if (protectedName(name)) throw new HostError(`Key ${name} is protected.`);
      if (this.getEnv(name) === undefined) throw new HostError(`Key ${name} is not set in the environment.`);
    }

    const createdAt = this.now();
    const record: HostRecord = {
      id: randomUUID(),
      command: normalized,
      keys: uniqueKeys,
      requestedBy,
      ...(channelId ? { channelId } : {}),
      status: 'pending',
      createdAt,
      expiresAt: createdAt + REQUEST_TTL_MS,
    };
    this.records.set(record.id, record);
    this.persist(record);
    this.logger('host command requested', {
      id: record.id,
      command: record.command,
      keys: record.keys,
      userId: requestedBy,
    });
    this.prune(createdAt);
    return record;
  }

  setMessage(id: string, messageId: string): void {
    const record = this.records.get(id);
    if (!record) return;
    record.messageId = messageId;
    this.persist(record);
  }

  approveWithPasskey(id: string, assertion: HostAssertion): Promise<HostRecord> {
    const record = this.get(id);
    if (!record) throw new HostError('This request was not found.', 404);
    if (record.status === 'expired') throw new HostError('This request expired.', 410);
    if (record.status !== 'pending') throw new HostError('This request is no longer pending.', 409);
    if (this.now() >= record.expiresAt) {
      record.status = 'expired';
      this.finishedAt.set(id, record.expiresAt);
      this.persist(record);
      throw new HostError('This request expired.', 410);
    }

    record.status = 'running';
    record.approvedBy = 'passkey';
    const env: Record<string, string> = {};
    for (const name of record.keys) {
      const value = this.getEnv(name);
      if (value === undefined) {
        record.status = 'pending';
        delete record.approvedBy;
        throw new HostError(`Key ${name} is no longer set in the environment.`, 409);
      }
      env[name] = value;
    }
    this.persist(record);
    this.logger('host command approved', {
      id: record.id,
      command: record.command,
      keys: record.keys,
      approvedBy: 'passkey',
    });
    return this.complete(record, assertion, env);
  }

  deny(id: string, userId: string): HostRecord {
    this.assertAllowed(userId);
    const record = this.get(id);
    if (!record) throw new HostError('This request was not found.', 404);
    if (record.status === 'expired') throw new HostError('This request expired.', 410);
    if (record.status !== 'pending') throw new HostError('This request is no longer pending.', 409);
    if (this.now() >= record.expiresAt) {
      record.status = 'expired';
      this.finishedAt.set(id, record.expiresAt);
      this.persist(record);
      throw new HostError('This request expired.', 410);
    }
    record.status = 'denied';
    this.finishedAt.set(id, this.now());
    this.persist(record);
    this.logger('host command denied', {
      id: record.id,
      command: record.command,
      keys: record.keys,
      userId,
    });
    this.prune();
    return record;
  }

  cancelChannel(channelId: string): HostRecord[] {
    this.prune();
    const finishedAt = this.now();
    const cancelled: HostRecord[] = [];
    for (const record of this.records.values()) {
      if (record.channelId !== channelId || record.status !== 'pending') continue;
      record.status = 'denied';
      this.finishedAt.set(record.id, finishedAt);
      this.persist(record);
      this.logger('host command cancelled', {
        id: record.id,
        command: record.command,
        reason: 'thread deleted',
      });
      cancelled.push(record);
    }
    this.prune(finishedAt);
    return cancelled;
  }

  get(id: string): HostRecord | undefined {
    this.prune();
    const record = this.records.get(id);
    if (record?.status === 'pending' && this.now() >= record.expiresAt) {
      record.status = 'expired';
      this.finishedAt.set(id, record.expiresAt);
      this.persist(record);
    }
    return record;
  }

  isAllowed(userId: string): boolean {
    return this.allowedUsers.has(userId);
  }

  issueEnrollToken(userId: string): string {
    this.assertAllowed(userId);
    this.pruneEnrollTokens();
    const token = randomBytes(32).toString('base64url');
    this.enrollTokens.set(token, { userId, expiresAt: this.now() + REQUEST_TTL_MS, running: false });
    return token;
  }

  validateEnrollToken(token: string): void {
    const record = this.enrollTokens.get(token);
    if (!record || record.expiresAt <= this.now()) {
      this.enrollTokens.delete(token);
      throw new HostError('Passkey setup token is invalid or expired.', 401);
    }
    if (record.running) throw new HostError('Passkey setup is already in progress.', 409);
  }

  async runnerStatus(): Promise<string[]> {
    return this.runner.status();
  }

  async enroll(token: string, credential: HostCredential, approval?: HostAssertion): Promise<string[]> {
    this.validateEnrollToken(token);
    const tokenRecord = this.enrollTokens.get(token)!;
    tokenRecord.running = true;
    const verifiedCredential = { ...credential, challenge: hostEnrollmentChallenge(token) };
    try {
      const credentialIds = await this.runner.enroll(verifiedCredential, approval);
      this.enrollTokens.delete(token);
      return credentialIds;
    } catch (error) {
      tokenRecord.running = false;
      if (error instanceof HostRunnerError) {
        throw new HostError(error.message, runnerErrorStatus(error.code));
      }
      throw new HostError('Host passkey enrollment is unavailable.', 502);
    }
  }

  close(): void {
    this.store?.close();
  }

  private assertAllowed(userId: string): void {
    if (!this.allowedUsers.has(userId)) {
      throw new HostError('This account is not allowed to manage host passkeys.', 403);
    }
  }

  private persist(record: HostRecord): void {
    this.store?.upsert(record, this.finishedAt.get(record.id));
  }

  private async complete(
    record: HostRecord,
    assertion: HostAssertion,
    env: Record<string, string>,
  ): Promise<HostRecord> {
    try {
      record.result = await this.runner.run(
        {
          id: record.id,
          command: record.command,
          keys: record.keys,
          expiresAt: record.expiresAt,
        },
        env,
        assertion,
      );
    } catch (error) {
      if (error instanceof HostRunnerError) {
        if (error.code === 'unauthorized' || error.code === 'bad_request') {
          record.status = 'pending';
          delete record.approvedBy;
          this.persist(record);
          throw new HostError(error.message, error.code === 'unauthorized' ? 401 : 400);
        }
        if (error.code === 'expired') {
          record.status = 'expired';
          this.finishedAt.set(record.id, this.now());
          this.persist(record);
          throw new HostError(error.message, 410);
        }
        record.result = {
          code: null,
          signal: null,
          timedOut: false,
          truncated: false,
          output: '',
          error: error.message,
        };
      } else {
        record.result = {
          code: null,
          signal: null,
          timedOut: false,
          truncated: false,
          output: '',
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
    record.status = 'done';
    this.finishedAt.set(record.id, this.now());
    this.persist(record);
    this.logger('host command finished', {
      id: record.id,
      command: record.command,
      keys: record.keys,
      approvedBy: 'passkey',
      exitCode: record.result?.code,
      signal: record.result?.signal,
    });
    this.notifyFinished(record);
    this.prune();
    return record;
  }

  private notifyFinished(record: HostRecord): void {
    if (!this.onFinished) return;
    try {
      void Promise.resolve(this.onFinished(record)).catch((error: unknown) => {
        this.logger('host command card update failed', {
          id: record.id,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    } catch (error) {
      this.logger('host command card update failed', {
        id: record.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private prune(now = this.now()): void {
    for (const record of this.records.values()) {
      if (record.status === 'pending' && now >= record.expiresAt) {
        record.status = 'expired';
        this.finishedAt.set(record.id, record.expiresAt);
        this.persist(record);
      }
    }
    for (const [id, finishedAt] of this.finishedAt) {
      if (now - finishedAt > FINISHED_RETENTION_MS) {
        this.store?.delete(id);
        this.finishedAt.delete(id);
        this.records.delete(id);
      }
    }
    if (this.records.size > MAX_RECORDS) {
      const oldest = [...this.records.values()].sort((a, b) => a.createdAt - b.createdAt);
      for (const record of oldest.slice(0, this.records.size - MAX_RECORDS)) {
        this.store?.delete(record.id);
        this.records.delete(record.id);
        this.finishedAt.delete(record.id);
      }
    }
    this.pruneEnrollTokens(now);
  }

  private pruneEnrollTokens(now = this.now()): void {
    for (const [token, record] of this.enrollTokens) {
      if (record.expiresAt <= now) this.enrollTokens.delete(token);
    }
  }
}

function runnerErrorStatus(code: HostRunnerError['code']): number {
  if (code === 'unauthorized') return 401;
  if (code === 'expired') return 410;
  if (code === 'used') return 409;
  return 400;
}
