import { createConnection } from 'node:net';

export const DEFAULT_HOST_SOCKET = '/run/disco-host/host.sock';

export type HostRunnerCode = 'unauthorized' | 'expired' | 'used' | 'bad_request';

export interface HostResult {
  code: number | null;
  signal: string | null;
  timedOut: boolean;
  truncated: boolean;
  output: string;
  error?: string;
}

export interface HostAssertion {
  credentialId: string;
  authenticatorData: string;
  clientDataJSON: string;
  signature: string;
}

export interface HostCredential {
  id: string;
  publicKey: string;
  alg: number;
  clientDataJSON: string;
  authenticatorData: string;
  challenge: string;
}

export interface HostRunRequest {
  id: string;
  command: string;
  keys: string[];
  expiresAt: number;
}

export interface HostRunner {
  status(): Promise<string[]>;
  run(request: HostRunRequest, env: Record<string, string>, assertion: HostAssertion): Promise<HostResult>;
  enroll(credential: HostCredential, approval?: HostAssertion): Promise<string[]>;
}

export class HostRunnerError extends Error {
  constructor(
    message: string,
    readonly code: HostRunnerCode,
  ) {
    super(message);
    this.name = 'HostRunnerError';
  }
}

export class HostClient implements HostRunner {
  constructor(private readonly socketPath = DEFAULT_HOST_SOCKET) {}

  async status(): Promise<string[]> {
    const value = await this.request({ op: 'status' });
    if (!Array.isArray(value.credentialIds) || value.credentialIds.some((id) => typeof id !== 'string')) {
      throw new Error('invalid response from host runner');
    }
    return value.credentialIds as string[];
  }

  async run(
    request: HostRunRequest,
    env: Record<string, string>,
    assertion: HostAssertion,
  ): Promise<HostResult> {
    const value = await this.request({ op: 'run', request, env, assertion });
    if (
      (typeof value.code !== 'number' && value.code !== null) ||
      (typeof value.signal !== 'string' && value.signal !== null) ||
      typeof value.timedOut !== 'boolean' ||
      typeof value.truncated !== 'boolean' ||
      typeof value.output !== 'string' ||
      (value.error !== undefined && typeof value.error !== 'string')
    ) {
      throw new Error('invalid response from host runner');
    }
    return value as unknown as HostResult;
  }

  async enroll(credential: HostCredential, approval?: HostAssertion): Promise<string[]> {
    const value = await this.request({ op: 'enroll', credential, ...(approval ? { approval } : {}) });
    if (!Array.isArray(value.credentialIds) || value.credentialIds.some((id) => typeof id !== 'string')) {
      throw new Error('invalid response from host runner');
    }
    return value.credentialIds as string[];
  }

  private request(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const socket = createConnection(this.socketPath);
      let response = '';
      let settled = false;
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(error);
      };

      socket.setEncoding('utf8');
      socket.once('connect', () => {
        socket.write(`${JSON.stringify(payload)}\n`);
      });
      socket.on('data', (chunk: string) => {
        response += chunk;
        const newline = response.indexOf('\n');
        if (newline < 0 || settled) return;
        let value: unknown;
        try {
          value = JSON.parse(response.slice(0, newline));
        } catch {
          fail(new Error('invalid response from host runner'));
          return;
        }
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          fail(new Error('invalid response from host runner'));
          return;
        }
        const record = value as Record<string, unknown>;
        if (typeof record.error === 'string') {
          const code =
            record.code === 'unauthorized' ||
            record.code === 'expired' ||
            record.code === 'used' ||
            record.code === 'bad_request'
              ? record.code
              : 'bad_request';
          fail(new HostRunnerError(record.error, code));
          return;
        }
        settled = true;
        socket.destroy();
        resolve(record);
      });
      socket.once('error', fail);
      socket.once('end', () => {
        if (!settled) fail(new Error('host runner closed without a response'));
      });
    });
  }
}
