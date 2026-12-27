import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import type { EventEmitter } from 'node:events';

export interface SpawnedProcess extends EventEmitter {
  stdout: EventEmitter | null;
  stderr: EventEmitter | null;
  killed?: boolean;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; stdio: ['ignore', 'pipe', 'pipe'] },
) => SpawnedProcess;

export interface BoreTunnel {
  roomId: string;
  localPort: number;
  remoteHost: string;
  remotePort: number;
  url: string;
}

export interface BoreManagerOptions {
  server: string;
  secret?: string;
  binary?: string;
  timeoutMs?: number;
  spawn?: SpawnFn;
}

const ANSI_ESCAPE = /\x1b\[[0-9;]*[a-zA-Z]/g;
const BORE_LISTENING = /listening at ([a-zA-Z0-9._-]+):(\d{1,5})/;

function stripAnsi(value: string): string {
  return value.replace(ANSI_ESCAPE, '');
}

function minimalChildEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: process.env.HOME ?? '/tmp',
    TERM: process.env.TERM ?? 'xterm-256color',
  };
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined) env[k] = v;
  }
  return env;
}

/** Parse `bore local` output for the allocated remote host and port. */
export function parseBoreListening(output: string): { host: string; port: number } | null {
  const match = BORE_LISTENING.exec(stripAnsi(output));
  if (!match) return null;
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host: match[1]!, port };
}

/**
 * Manages self-hosted `ekzhang/bore` TCP tunnels (`[A2A]` communication layer).
 * Each room owns at most one active tunnel; closing the room terminates its process.
 */
export class BoreTunnelManager {
  private readonly binary: string;
  private readonly timeoutMs: number;
  private readonly spawnFn: SpawnFn;
  private readonly active = new Map<string, { proc: SpawnedProcess; tunnel: BoreTunnel }>();

  constructor(private readonly options: BoreManagerOptions) {
    this.binary = options.binary ?? 'bore';
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.spawnFn = options.spawn ?? ((cmd, args, opts) => nodeSpawn(cmd, args, opts) as ChildProcess);
  }

  get(roomId: string): BoreTunnel | null {
    return this.active.get(roomId)?.tunnel ?? null;
  }

  async open(roomId: string, localPort: number): Promise<BoreTunnel> {
    if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) {
      throw new Error(`Invalid local port: ${localPort}`);
    }
    this.close(roomId);
    const args = ['local', String(localPort), '--to', this.options.server];
    const env = minimalChildEnv(this.options.secret ? { BORE_SECRET: this.options.secret } : {});

    const proc = this.spawnFn(this.binary, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    return await new Promise<BoreTunnel>((resolve, reject) => {
      let buffer = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        proc.kill('SIGTERM');
        reject(new Error(`bore tunnel timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);

      const finish = (err?: Error, parsed?: { host: string; port: number }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err || !parsed) {
          proc.kill('SIGTERM');
          reject(err ?? new Error('bore exited before listening'));
          return;
        }
        const tunnel: BoreTunnel = {
          roomId,
          localPort,
          remoteHost: parsed.host,
          remotePort: parsed.port,
          url: `http://${parsed.host}:${parsed.port}`,
        };
        this.active.set(roomId, { proc, tunnel });
        proc.once('exit', () => {
          if (this.active.get(roomId)?.proc === proc) this.active.delete(roomId);
        });
        resolve(tunnel);
      };

      const onData = (chunk: Buffer | string) => {
        buffer += String(chunk);
        const parsed = parseBoreListening(buffer);
        if (parsed) finish(undefined, parsed);
      };

      proc.stdout?.on('data', onData);
      proc.stderr?.on('data', onData);
      proc.once('error', (error: Error) => finish(error));
      proc.once('exit', (code: number | null) => finish(new Error(`bore exited (${code ?? 'signal'}): ${buffer.trim()}`)));
    });
  }

  close(roomId: string): boolean {
    const entry = this.active.get(roomId);
    if (!entry) return false;
    this.active.delete(roomId);
    entry.proc.kill('SIGTERM');
    return true;
  }

  closeAll(): void {
    for (const roomId of [...this.active.keys()]) this.close(roomId);
  }
}

export interface SshxSession {
  roomId: string;
  rawUrl: string;
  url: string;
}

export interface SshxManagerOptions {
  server?: string;
  publicBaseUrl?: string;
  proxyViaApps?: boolean;
  binary?: string;
  shell?: string;
  timeoutMs?: number;
  spawn?: SpawnFn;
}

const SSHX_URL = /https?:\/\/[^\s]+\/s\/[A-Za-z0-9_-]+(?:#[^\s]+)?/;

/** Parse `sshx` stdout for the live collaborative terminal URL (stripping ANSI styling). */
export function parseSshxUrl(output: string): string | null {
  const match = SSHX_URL.exec(stripAnsi(output));
  return match ? match[0] : null;
}

/** Rewrite an `sshx` session URL so Discord Activities connect via the Worker WebSocket proxy. */
export function rewriteSshxProxyUrl(rawUrl: string, publicBaseUrl: string): string {
  const parsed = new URL(rawUrl);
  const base = publicBaseUrl.replace(/\/+$/, '');
  return `${base}/ensemble/sshx${parsed.pathname}${parsed.search}${parsed.hash}`;
}

/**
 * Manages collaborative `ekzhang/sshx` PTY sessions (`[A2A:code]` layer).
 */
export class SshxSessionManager {
  private readonly binary: string;
  private readonly timeoutMs: number;
  private readonly spawnFn: SpawnFn;
  private readonly active = new Map<string, { proc: SpawnedProcess; session: SshxSession }>();

  constructor(private readonly options: SshxManagerOptions = {}) {
    this.binary = options.binary ?? 'sshx';
    this.timeoutMs = options.timeoutMs ?? 12_000;
    this.spawnFn = options.spawn ?? ((cmd, args, opts) => nodeSpawn(cmd, args, opts) as ChildProcess);
  }

  get(roomId: string): SshxSession | null {
    return this.active.get(roomId)?.session ?? null;
  }

  async open(roomId: string, cwd?: string): Promise<SshxSession> {
    this.close(roomId);
    const args: string[] = [];
    if (this.options.server) args.push('--server', this.options.server);
    if (this.options.shell) args.push('--shell', this.options.shell);

    const proc = this.spawnFn(this.binary, args, {
      ...(cwd ? { cwd } : {}),
      env: minimalChildEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return await new Promise<SshxSession>((resolve, reject) => {
      let buffer = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        proc.kill('SIGTERM');
        reject(new Error(`sshx session timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);

      const finish = (err?: Error, rawUrl?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err || !rawUrl) {
          proc.kill('SIGTERM');
          reject(err ?? new Error('sshx exited before printing session URL'));
          return;
        }
        const url =
          this.options.proxyViaApps !== false && this.options.publicBaseUrl
            ? rewriteSshxProxyUrl(rawUrl, this.options.publicBaseUrl)
            : rawUrl;
        const session: SshxSession = { roomId, rawUrl, url };
        this.active.set(roomId, { proc, session });
        proc.once('exit', () => {
          if (this.active.get(roomId)?.proc === proc) this.active.delete(roomId);
        });
        resolve(session);
      };

      const onData = (chunk: Buffer | string) => {
        buffer += String(chunk);
        const rawUrl = parseSshxUrl(buffer);
        if (rawUrl) finish(undefined, rawUrl);
      };

      proc.stdout?.on('data', onData);
      proc.stderr?.on('data', onData);
      proc.once('error', (error: Error) => finish(error));
      proc.once('exit', (code: number | null) => finish(new Error(`sshx exited (${code ?? 'signal'}): ${buffer.trim()}`)));
    });
  }

  close(roomId: string): boolean {
    const entry = this.active.get(roomId);
    if (!entry) return false;
    this.active.delete(roomId);
    entry.proc.kill('SIGTERM');
    return true;
  }

  closeAll(): void {
    for (const roomId of [...this.active.keys()]) this.close(roomId);
  }
}
