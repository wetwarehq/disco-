import { execFile as nodeExecFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import type { WorkspaceBackend } from './types.js';

export interface WorkspaceSpec {
  roomId: string;
  name?: string;
}

export interface WorkspaceHandle {
  id: string;
  backend: WorkspaceBackend;
  endpoint: string;
  createdAt: number;
}

export interface WorkspaceExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface WorkspaceProvider {
  readonly backend: WorkspaceBackend;
  isAvailable(): boolean;
  provision(spec: WorkspaceSpec): Promise<WorkspaceHandle>;
  exec(handle: WorkspaceHandle, command: string, env?: Record<string, string>): Promise<WorkspaceExecResult>;
  destroy(handle: WorkspaceHandle): Promise<void>;
}

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: { timeout?: number; maxBuffer?: number; input?: string },
) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

const defaultExecFile: ExecFileFn = (file, args, options) =>
  new Promise((resolve) => {
    const child = nodeExecFile(
      file,
      [...args],
      { timeout: options.timeout ?? 60_000, maxBuffer: options.maxBuffer ?? 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ stdout: String(stdout), stderr: String(stderr), exitCode: 0 });
          return;
        }
        const code = typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1;
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? err.message), exitCode: code });
      },
    );
    if (options.input !== undefined && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(options.input);
    }
  });

const SAFE_ID = /^[a-z0-9][a-z0-9-]{2,48}$/;

function buildWorkspaceId(prefix: string, roomId: string, explicitName?: string): string {
  if (explicitName) {
    const clean = explicitName.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
    return SAFE_ID.test(clean) ? clean : `${prefix}-${randomBytes(4).toString('hex')}`;
  }
  const slug = roomId.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 24);
  const suffix = randomBytes(4).toString('hex');
  const candidate = slug ? `${prefix}-${slug}-${suffix}` : `${prefix}-${suffix}`;
  return SAFE_ID.test(candidate) ? candidate : `${prefix}-${suffix}`;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function hasKvm(kvmPath = '/dev/kvm'): boolean {
  return existsSync(kvmPath);
}

export interface FirecrackerProviderOptions {
  host: string;
  port?: number;
  keyPath?: string;
  knownHostsPath?: string;
  sshBin?: string;
  timeoutMs?: number;
  execFile?: ExecFileFn;
  kvmAvailable?: () => boolean;
}

/**
 * Provisions Firecracker Linux microVMs through `ekzhang/ssh-hypervisor` (`[/A]` layer).
 * Each SSH user maps to an isolated microVM on the KVM-capable hypervisor host.
 */
export class FirecrackerWorkspaceProvider implements WorkspaceProvider {
  readonly backend: WorkspaceBackend = 'firecracker';
  private readonly port: number;
  private readonly sshBin: string;
  private readonly timeoutMs: number;
  private readonly execFile: ExecFileFn;
  private readonly kvmAvailable: () => boolean;

  constructor(private readonly options: FirecrackerProviderOptions) {
    this.port = options.port ?? 2222;
    this.sshBin = options.sshBin ?? 'ssh';
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.execFile = options.execFile ?? defaultExecFile;
    this.kvmAvailable = options.kvmAvailable ?? (() => hasKvm());
  }

  isAvailable(): boolean {
    if (!this.options.host.trim()) return false;
    const isLocal = this.options.host === '127.0.0.1' || this.options.host === 'localhost';
    return isLocal ? this.kvmAvailable() : true;
  }

  private sshArgs(vmId: string): string[] {
    // Upstream ssh-hypervisor always opens a guest shell rather than handling SSH exec
    // requests, so we connect with `-T` and feed commands via stdin.
    const args = [
      '-T',
      '-p',
      String(this.port),
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=10',
      '-o',
      this.options.knownHostsPath ? 'StrictHostKeyChecking=yes' : 'StrictHostKeyChecking=accept-new',
    ];
    if (this.options.knownHostsPath) {
      args.push('-o', `UserKnownHostsFile=${this.options.knownHostsPath}`);
    }
    if (this.options.keyPath) {
      args.push('-i', this.options.keyPath);
    }
    args.push(`${vmId}@${this.options.host}`);
    return args;
  }

  async provision(spec: WorkspaceSpec): Promise<WorkspaceHandle> {
    if (!this.isAvailable()) {
      throw new Error('firecracker: ssh-hypervisor host is unavailable (check SSH_HYPERVISOR_HOST and /dev/kvm)');
    }
    const id = buildWorkspaceId('fc', spec.roomId, spec.name);
    const readyToken = `disco-ready-${randomBytes(6).toString('hex')}`;
    const probe = await this.execFile(this.sshBin, this.sshArgs(id), {
      timeout: this.timeoutMs,
      input: `printf '%s\\n' ${readyToken}\nexit 0\n`,
    });
    if (probe.exitCode !== 0 || !probe.stdout.includes(readyToken)) {
      throw new Error(`firecracker: failed to boot microVM ${id}: ${probe.stderr.trim() || `exit ${probe.exitCode}`}`);
    }
    return {
      id,
      backend: 'firecracker',
      endpoint: `ssh://${id}@${this.options.host}:${this.port}`,
      createdAt: Date.now(),
    };
  }

  async exec(handle: WorkspaceHandle, command: string, env: Record<string, string> = {}): Promise<WorkspaceExecResult> {
    // Only forward explicitly permitted keys (never daemon Discord/GitHub/Linear tokens).
    const exports = Object.entries(env)
      .filter(([k]) => /^[A-Z_][A-Z0-9_]*$/.test(k))
      .map(([k, v]) => `${k}=${shellQuote(v)}`)
      .join(' ');
    const remote = exports ? `env ${exports} sh -lc ${shellQuote(command)}` : `sh -lc ${shellQuote(command)}`;
    return await this.execFile(this.sshBin, this.sshArgs(handle.id), {
      timeout: this.timeoutMs,
      input: `${remote}\nexit $?\n`,
    });
  }

  async destroy(handle: WorkspaceHandle): Promise<void> {
    await this.execFile(this.sshBin, this.sshArgs(handle.id), {
      timeout: 10_000,
      input: 'poweroff || true\nexit 0\n',
    });
  }
}

export interface DockerProviderOptions {
  image: string;
  dockerBin?: string;
  timeoutMs?: number;
  execFile?: ExecFileFn;
}

/**
 * Fallback workspace provider using the existing `disco-pi` Docker sandbox image
 * when Firecracker/KVM is unavailable.
 */
export class DockerWorkspaceProvider implements WorkspaceProvider {
  readonly backend: WorkspaceBackend = 'docker';
  private readonly dockerBin: string;
  private readonly timeoutMs: number;
  private readonly execFile: ExecFileFn;

  constructor(private readonly options: DockerProviderOptions) {
    this.dockerBin = options.dockerBin ?? 'docker';
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.execFile = options.execFile ?? defaultExecFile;
  }

  isAvailable(): boolean {
    return Boolean(this.options.image.trim());
  }

  async provision(spec: WorkspaceSpec): Promise<WorkspaceHandle> {
    const id = buildWorkspaceId('dk', spec.roomId, spec.name);
    const res = await this.execFile(
      this.dockerBin,
      ['run', '-d', '--rm', '--name', id, '--entrypoint', 'sleep', this.options.image, '7200'],
      { timeout: this.timeoutMs },
    );
    if (res.exitCode !== 0) {
      throw new Error(`docker: failed to start workspace ${id}: ${res.stderr.trim() || `exit ${res.exitCode}`}`);
    }
    return {
      id,
      backend: 'docker',
      endpoint: `docker://${id}`,
      createdAt: Date.now(),
    };
  }

  async exec(handle: WorkspaceHandle, command: string, env: Record<string, string> = {}): Promise<WorkspaceExecResult> {
    const args = ['exec'];
    for (const [k, v] of Object.entries(env)) {
      if (/^[A-Z_][A-Z0-9_]*$/.test(k)) args.push('-e', `${k}=${v}`);
    }
    args.push(handle.id, 'sh', '-lc', command);
    return await this.execFile(this.dockerBin, args, { timeout: this.timeoutMs });
  }

  async destroy(handle: WorkspaceHandle): Promise<void> {
    await this.execFile(this.dockerBin, ['rm', '-f', handle.id], { timeout: 10_000 });
  }
}

export interface CreateWorkspaceProviderOptions {
  preferredBackend?: WorkspaceBackend;
  sshHypervisorHost?: string;
  sshHypervisorPort?: number;
  sshHypervisorKey?: string;
  sshHypervisorKnownHosts?: string;
  dockerImage?: string;
  execFile?: ExecFileFn;
  kvmAvailable?: () => boolean;
}

/**
 * Selects Firecracker (`ssh-hypervisor`) when requested and available,
 * transparently falling back to Docker (`disco-pi`) on hosts without KVM.
 */
export function createWorkspaceProvider(options: CreateWorkspaceProviderOptions): WorkspaceProvider | null {
  const fc = options.sshHypervisorHost
    ? new FirecrackerWorkspaceProvider({
        host: options.sshHypervisorHost,
        port: options.sshHypervisorPort,
        keyPath: options.sshHypervisorKey,
        knownHostsPath: options.sshHypervisorKnownHosts,
        execFile: options.execFile,
        kvmAvailable: options.kvmAvailable,
      })
    : null;
  const docker = options.dockerImage
    ? new DockerWorkspaceProvider({ image: options.dockerImage, execFile: options.execFile })
    : null;

  if (options.preferredBackend === 'docker') {
    return docker?.isAvailable() ? docker : fc?.isAvailable() ? fc : null;
  }
  if (fc?.isAvailable()) return fc;
  if (docker?.isAvailable()) return docker;
  return null;
}
