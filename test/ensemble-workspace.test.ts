import { describe, expect, it, vi } from 'vitest';
import { EnsembleManager } from '../src/ensemble/rooms.js';
import {
  DockerWorkspaceProvider,
  FirecrackerWorkspaceProvider,
  createWorkspaceProvider,
  type ExecFileFn,
} from '../src/ensemble/workspace.js';

describe('Firecracker (ssh-hypervisor) & Docker workspace providers [/A]', () => {
  it('provisions, executes with scoped env, and destroys Firecracker microVMs via SSH', async () => {
    const calls: Array<{ file: string; args: readonly string[]; input?: string }> = [];
    const execFile: ExecFileFn = vi.fn(async (file, args, options) => {
      calls.push({ file, args, input: options.input });
      const tokenMatch = options.input?.match(/disco-ready-[0-9a-f]+/);
      return { stdout: tokenMatch ? `${tokenMatch[0]}\n` : 'ok\n', stderr: '', exitCode: 0 };
    });
    const provider = new FirecrackerWorkspaceProvider({
      host: 'kvm.getwetware.xyz',
      port: 2222,
      keyPath: '/etc/disco/hypervisor_ed25519',
      knownHostsPath: '/etc/disco/known_hosts',
      execFile,
    });
    expect(provider.isAvailable()).toBe(true);

    const handle = await provider.provision({ roomId: 'ens-fc1', name: 'fc-ens-fc1' });
    expect(handle.backend).toBe('firecracker');
    expect(handle.endpoint).toBe('ssh://fc-ens-fc1@kvm.getwetware.xyz:2222');
    expect(calls[0]?.file).toBe('ssh');
    expect(calls[0]?.args).toContain('-T');
    expect(calls[0]?.args).toContain('StrictHostKeyChecking=yes');
    expect(calls[0]?.input).toContain('disco-ready-');

    const res = await provider.exec(handle, 'echo hi', { OPENROUTER_API_KEY: 'sk-test' });
    expect(res.exitCode).toBe(0);
    expect(calls[1]?.input).toContain("OPENROUTER_API_KEY='sk-test'");
    expect(calls[1]?.input).toContain('exit $?');

    await provider.destroy(handle);
    expect(calls[2]?.input).toContain('poweroff || true');
  });

  it('rejects boots that exit 0 without echoing the readiness token and preserves unique IDs for long room IDs', async () => {
    const failingBoot: ExecFileFn = vi.fn(async () => ({ stdout: 'hypervisor rejected boot\n', stderr: '', exitCode: 0 }));
    const failProvider = new FirecrackerWorkspaceProvider({ host: 'kvm.getwetware.xyz', execFile: failingBoot });
    await expect(failProvider.provision({ roomId: 'ens-fail' })).rejects.toThrow(/failed to boot microVM/);

    const okBoot: ExecFileFn = vi.fn(async (_f, _a, opts) => {
      const m = opts.input?.match(/disco-ready-[0-9a-f]+/);
      return { stdout: m ? `${m[0]}\n` : '', stderr: '', exitCode: 0 };
    });
    const okProvider = new FirecrackerWorkspaceProvider({ host: 'kvm.getwetware.xyz', execFile: okBoot });
    const a = await okProvider.provision({ roomId: 'ens-very-long-shared-prefix-room-identifier-alpha' });
    const b = await okProvider.provision({ roomId: 'ens-very-long-shared-prefix-room-identifier-beta' });
    expect(a.id).not.toBe(b.id);
  });

  it('requires /dev/kvm for localhost Firecracker and falls back to Docker', () => {
    const fallback = createWorkspaceProvider({
      preferredBackend: 'firecracker',
      sshHypervisorHost: '127.0.0.1',
      dockerImage: 'disco-pi',
      kvmAvailable: () => false,
    });
    expect(fallback).toBeInstanceOf(DockerWorkspaceProvider);
    expect(fallback?.backend).toBe('docker');

    const remote = createWorkspaceProvider({
      preferredBackend: 'firecracker',
      sshHypervisorHost: 'kvm.getwetware.xyz',
      dockerImage: 'disco-pi',
      kvmAvailable: () => false,
    });
    expect(remote).toBeInstanceOf(FirecrackerWorkspaceProvider);
    expect(remote?.backend).toBe('firecracker');
  });

  it('persists workspaceId on EnsembleManager and destroys workspace on close', async () => {
    const execFile: ExecFileFn = vi.fn(async (_f, _a, opts) => {
      const m = opts.input?.match(/disco-ready-[0-9a-f]+/);
      return { stdout: m ? `${m[0]}\n` : 'cid\n', stderr: '', exitCode: 0 };
    });
    const provider = new FirecrackerWorkspaceProvider({ host: 'kvm.getwetware.xyz', execFile });
    const manager = new EnsembleManager({
      dbPath: ':memory:',
      publicBaseUrl: 'https://apps.getwetware.xyz',
      workspaces: provider,
    });
    manager.create({ channelId: '100', createdBy: 'mc', roomId: 'ens-vm1' });

    const { room, workspace } = await manager.provisionWorkspace('ens-vm1');
    expect(room.workspaceId).toBe(`firecracker:${workspace.id}`);
    expect(execFile).toHaveBeenCalledTimes(1);

    manager.close('ens-vm1');
    expect(execFile).toHaveBeenCalledTimes(2);
    manager.closeDb();
  });
});
