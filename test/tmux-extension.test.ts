import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { isTmuxKey, registerTmuxTool } from '../src/agent/tmux-extension.js';

type TmuxTool = {
  execute(
    toolCallId: string,
    params: Record<string, unknown>,
  ): Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
};

type FakeChild = EventEmitter & {
  pid: number;
  stdout: PassThrough;
  kill: (signal?: NodeJS.Signals) => boolean;
  unref: () => void;
};

const hasTmux = (() => {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

function fakeChild(pid: number): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = pid;
  child.stdout = new PassThrough();
  child.kill = vi.fn(() => true);
  child.unref = vi.fn();
  return child;
}

function tool(options: Parameters<typeof registerTmuxTool>[1] = {}): TmuxTool {
  let registered: TmuxTool | undefined;
  registerTmuxTool(
    {
      registerTool(definition) {
        registered = definition;
      },
    },
    options,
  );
  if (!registered) throw new Error('tmux tool was not registered');
  return registered;
}

function text(result: Awaited<ReturnType<TmuxTool['execute']>>): string {
  return result.content[0]?.text ?? '';
}

describe('tmux extension', () => {
  it('validates session names and sends tmux control keys without literal mode', async () => {
    const calls: string[][] = [];
    const registered = tool({
      label: 'test-label',
      invoke: async (args) => {
        calls.push(args);
        return '';
      },
    });
    const invalid = await registered.execute('invalid-session', { action: 'new', session: 'bad/name' });
    expect(invalid.isError).toBe(true);
    expect(calls).toEqual([]);

    expect(isTmuxKey('C-c')).toBe(true);
    expect(isTmuxKey('M-x')).toBe(true);
    expect(isTmuxKey('Enter')).toBe(true);
    expect(isTmuxKey('echo hi')).toBe(false);
    await registered.execute('control-key', { action: 'send', session: 'main', keys: 'C-c', enter: false });
    expect(calls[0]).toEqual(['send-keys', '-t', '=main:', 'C-c']);
    expect(calls[1]).toEqual(['capture-pane', '-p', '-J', '-t', '=main:', '-S', '-40']);
  });

  it('returns only the read-only sshx URL, writes an exact read-only attach script, and kills shares', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'disco-sshx-share-'));
    const sessionDir = join(directory, 'session');
    const calls: string[][] = [];
    const children: FakeChild[] = [];
    const spawnCalls: string[][] = [];
    const spawn = ((command: string, args: readonly string[]) => {
      expect(command).toBe('sshx');
      const child = fakeChild(20_000 + children.length);
      const output =
        children.length === 0
          ? 'Read-only link: https://sshx.io/s/test#reader-key Writable link: https://sshx.io/s/test#reader-key,editor-key\n'
          : 'https://sshx.io/s/test#reader-key,editor-key\n';
      children.push(child);
      queueMicrotask(() => child.stdout.end(output));
      spawnCalls.push([...args]);
      return child;
    }) as unknown as NonNullable<Parameters<typeof registerTmuxTool>[1]>['spawn'];
    const registered = tool({
      label: 'test-label',
      sessionDir,
      server: 'https://sshx.test',
      invoke: async (args) => {
        calls.push(args);
        return '';
      },
      spawn,
    });

    try {
      const first = await registered.execute('share-one', { action: 'share', session: 'main' });
      expect(text(first)).toBe('https://sshx.io/s/test#reader-key');
      expect(text(first)).not.toContain('editor-key');
      const scriptPath = join(sessionDir, 'sshx', 'main.sh');
      expect(readFileSync(scriptPath, 'utf8')).toBe(
        '#!/bin/sh\nexec tmux -L "$DISCO_TMUX_LABEL" attach -r -t \'=main\'\n',
      );
      expect(statSync(scriptPath).mode & 0o777).toBe(0o700);
      expect(readFileSync(join(sessionDir, 'sshx', 'main.pid'), 'utf8')).toBe('20000\n');
      expect(spawnCalls[0]).toEqual([
        '--quiet',
        '--enable-readers',
        '--name',
        'main',
        '--shell',
        scriptPath,
        '--server',
        'https://sshx.test',
      ]);
      expect(children[0]!.unref).toHaveBeenCalledOnce();

      const second = await registered.execute('share-two', { action: 'share', session: 'main' });
      expect(text(second)).toBe('https://sshx.io/s/test#reader-key');
      expect(children[0]!.kill).toHaveBeenCalledWith('SIGTERM');
      expect(readFileSync(join(sessionDir, 'sshx', 'main.pid'), 'utf8')).toBe('20001\n');

      await registered.execute('kill', { action: 'kill', session: 'main' });
      expect(children[1]!.kill).toHaveBeenCalledWith('SIGTERM');
      expect(existsSync(join(sessionDir, 'sshx', 'main.pid'))).toBe(false);
      expect(calls).toEqual([
        ['has-session', '-t', '=main'],
        ['has-session', '-t', '=main'],
        ['kill-session', '-t', '=main'],
      ]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('errors when sharing a missing tmux session', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'disco-sshx-missing-'));
    const spawn = vi.fn() as unknown as NonNullable<Parameters<typeof registerTmuxTool>[1]>['spawn'];
    const registered = tool({
      label: 'test-label',
      sessionDir: directory,
      invoke: async () => {
        throw new Error('session not found');
      },
      spawn,
    });
    try {
      const result = await registered.execute('missing', { action: 'share', session: 'absent' });
      expect(result.isError).toBe(true);
      expect(text(result)).toContain('session not found');
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.skipIf(!hasTmux)('runs new, send, read, list, and kill against a real tmux server', async () => {
    const label = `test-${Math.random().toString(16).slice(2, 10)}`;
    const work = mkdtempSync(join(tmpdir(), 'disco-tmux-'));
    const registered = tool({ label, cwd: work });
    const session = 'roundtrip';
    try {
      expect(text(await registered.execute('empty-list', { action: 'list' }))).toBe('[]');
      expect((await registered.execute('new', { action: 'new', session })).isError).toBeUndefined();
      const sent = await registered.execute('send', {
        action: 'send',
        session,
        keys: 'echo hi-$((1+1))',
      });
      expect(text(sent)).toContain('hi-2');
      expect(text(await registered.execute('read', { action: 'read', session, lines: 200 }))).toContain('hi-2');
      expect(text(await registered.execute('list', { action: 'list' }))).toBe('["roundtrip"]');
      expect((await registered.execute('kill', { action: 'kill', session })).isError).toBeUndefined();
      expect(text(await registered.execute('list', { action: 'list' }))).toBe('[]');
    } finally {
      try {
        execFileSync('tmux', ['-L', label, 'kill-server'], { stdio: 'ignore' });
      } catch {}
      rmSync(work, { recursive: true, force: true });
    }
  });

  it.skipIf(!hasTmux)('does not kill a prefix-matching session when the exact session is gone', async () => {
    const label = `test-${Math.random().toString(16).slice(2, 10)}`;
    const work = mkdtempSync(join(tmpdir(), 'disco-tmux-exact-'));
    const registered = tool({ label, cwd: work });
    try {
      execFileSync('tmux', ['-L', label, 'new-session', '-d', '-s', 'build-logs']);
      const killed = await registered.execute('kill-missing-build', { action: 'kill', session: 'build' });
      expect(killed.isError).toBe(true);
      expect(text(await registered.execute('list-after-kill', { action: 'list' }))).toBe('["build-logs"]');
      const names = execFileSync('tmux', ['-L', label, 'list-sessions', '-F', '#{session_name}'], { encoding: 'utf8' });
      expect(names.trim()).toBe('build-logs');
    } finally {
      try {
        execFileSync('tmux', ['-L', label, 'kill-server'], { stdio: 'ignore' });
      } catch {}
      rmSync(work, { recursive: true, force: true });
    }
  });
});
