import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isTmuxKey, registerTmuxTool } from '../src/agent/tmux-extension.js';

type TmuxTool = {
  execute(
    toolCallId: string,
    params: Record<string, unknown>,
  ): Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
};

const hasTmux = (() => {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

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

  it.skipIf(!hasTmux)('runs new, send, read, list, and kill against a real tmux server', async () => {
    const label = randomBytes(6).toString('hex');
    const work = mkdtempSync(join(tmpdir(), 'disco-tmux-'));
    const snapshots = join(work, 'snapshots');
    const registered = tool({ label, cwd: work, snapshotDir: snapshots });
    const session = 'roundtrip';
    try {
      expect(text(await registered.execute('empty-list', { action: 'list' }))).toBe('[]');
      expect((await registered.execute('new', { action: 'new', session })).isError).toBeUndefined();
      expect(readFileSync(join(snapshots, `${session}.txt`), 'utf8')).toBeDefined();
      const sent = await registered.execute('send', {
        action: 'send',
        session,
        keys: 'echo hi-$((1+1))',
      });
      expect(text(sent)).toContain('hi-2');
      expect(readFileSync(join(snapshots, `${session}.txt`), 'utf8')).toContain('hi-2');
      expect(text(await registered.execute('read', { action: 'read', session, lines: 200 }))).toContain('hi-2');
      expect(text(await registered.execute('list', { action: 'list' }))).toBe('["roundtrip"]');
      expect((await registered.execute('kill', { action: 'kill', session })).isError).toBeUndefined();
      expect(existsSync(join(snapshots, `${session}.txt`))).toBe(false);
      expect(text(await registered.execute('list', { action: 'list' }))).toBe('[]');
    } finally {
      try {
        execFileSync('tmux', ['-L', label, 'kill-server'], { stdio: 'ignore' });
      } catch {}
      rmSync(work, { recursive: true, force: true });
    }
  });

  it.skipIf(!hasTmux)('does not kill a prefix-matching session when the exact session is gone', async () => {
    const label = randomBytes(6).toString('hex');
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
