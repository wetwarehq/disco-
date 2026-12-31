import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdirSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const MAX_OUTPUT_CHARS = 20_000;
const TMUX_KEY_NAMES = new Set(['Enter', 'Escape', 'Up', 'Down', 'Tab', 'BSpace']);

export function isTmuxKey(key) {
  return /^(C|M)-.$/.test(key) || TMUX_KEY_NAMES.has(key);
}

function tail(text) {
  return text.length > MAX_OUTPUT_CHARS ? text.slice(-MAX_OUTPUT_CHARS) : text;
}

function tmuxError(error, stderr) {
  const message = stderr?.trim() || error?.message || String(error);
  return new Error(tail(message));
}

function execTmux(label, args) {
  return new Promise((resolve, reject) => {
    execFile('tmux', ['-L', label, ...args], { maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(tmuxError(error, stderr));
      else resolve(stdout);
    });
  });
}

function noServer(error) {
  return /no server running|error connecting to .*no such file or directory/i.test(error.message ?? '');
}

function sessionNames(output) {
  return output
    .trim()
    .split('\n')
    .filter((name) => /^[A-Za-z0-9_-]{1,32}$/.test(name));
}

function atomicSnapshot(path, text) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, text, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    try {
      unlinkSync(temporary);
    } catch {}
  }
}

function validSession(session) {
  if (typeof session !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(session)) {
    throw new Error('session must match /^[A-Za-z0-9_-]{1,32}$/');
  }
  return session;
}

function textResult(text, isError = false) {
  return { content: [{ type: 'text', text: tail(text) }], details: {}, ...(isError ? { isError: true } : {}) };
}

export function registerTmuxTool(pi, options = {}) {
  const label = options.label ?? process.env.DISCO_TMUX_LABEL;
  const cwd = options.cwd ?? process.cwd();
  const snapshotDir = options.snapshotDir ?? process.env.DISCO_TMUX_SNAPSHOT_DIR;
  const invoke = options.invoke ?? ((args) => execTmux(label, args));
  let snapshotTimer;
  let refreshingSnapshots = false;

  async function refreshSnapshots() {
    if (!snapshotDir || refreshingSnapshots) return;
    refreshingSnapshots = true;
    try {
      let names;
      try {
        names = sessionNames(await invoke(['list-sessions', '-F', '#{session_name}']));
      } catch (error) {
        if (!noServer(error)) return;
        names = [];
      }
      mkdirSync(snapshotDir, { recursive: true, mode: 0o700 });
      const live = new Set(names);
      for (const entry of readdirSync(snapshotDir, { withFileTypes: true })) {
        const match = /^([A-Za-z0-9_-]{1,32})\.txt$/.exec(entry.name);
        if (entry.isFile() && match && !live.has(match[1])) {
          try {
            unlinkSync(join(snapshotDir, entry.name));
          } catch {}
        }
      }
      for (const name of names) {
        try {
          const pane = await invoke(['capture-pane', '-p', '-J', '-t', `=${name}:`, '-S', '-200']);
          atomicSnapshot(join(snapshotDir, `${name}.txt`), pane);
        } catch {
          try {
            unlinkSync(join(snapshotDir, `${name}.txt`));
          } catch {}
        }
      }
      if (names.length > 0 && !snapshotTimer) {
        snapshotTimer = setInterval(() => void refreshSnapshots(), 1000);
        snapshotTimer.unref?.();
      } else if (names.length === 0 && snapshotTimer) {
        clearInterval(snapshotTimer);
        snapshotTimer = undefined;
      }
    } catch {}
    finally {
      refreshingSnapshots = false;
    }
  }

  pi.registerTool({
    name: 'tmux',
    label: 'tmux',
    description:
      'Start and drive persistent terminal sessions. Sessions persist across turns on the host, but end with the turn in the Docker sandbox. For Ctrl or Meta keys (for example C-c), or tmux keys such as Enter, Escape, Up, Down, Tab, and BSpace, pass the key in `keys` and set `enter` to false.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['new', 'send', 'read', 'list', 'kill'] },
        session: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,32}$', default: 'main' },
        command: { type: 'string', description: 'Initial shell command for new.' },
        keys: { type: 'string', maxLength: 8000, description: 'Keystrokes for send.' },
        enter: { type: 'boolean', default: true },
        lines: { type: 'number', default: 200, minimum: 1, maximum: 2000 },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      let output;
      let failure;
      try {
        const session = validSession(params.session ?? 'main');
        switch (params.action) {
          case 'new': {
            const args = ['new-session', '-d', '-s', session, '-x', '200', '-y', '50', '-c', cwd];
            if (params.command !== undefined) {
              if (typeof params.command !== 'string') throw new Error('command must be a string');
              args.push(params.command);
            }
            await invoke(args);
            output = `Created tmux session ${session}`;
            break;
          }
          case 'send': {
            if (typeof params.keys !== 'string' || params.keys.length > 8000) {
              throw new Error('keys must be a string of at most 8000 characters');
            }
            await invoke([
              'send-keys',
              '-t',
              `=${session}:`,
              ...(isTmuxKey(params.keys) ? [] : ['-l']),
              params.keys,
            ]);
            if (params.enter !== false) await invoke(['send-keys', '-t', `=${session}:`, 'Enter']);
            await new Promise((resolve) => setTimeout(resolve, 500));
            output = await invoke(['capture-pane', '-p', '-J', '-t', `=${session}:`, '-S', '-40']);
            break;
          }
          case 'read': {
            const requestedLines = Number.isFinite(params.lines) ? Math.trunc(params.lines) : 200;
            const lines = Math.min(2000, Math.max(1, requestedLines));
            output = await invoke(['capture-pane', '-p', '-J', '-t', `=${session}:`, '-S', `-${lines}`]);
            break;
          }
          case 'list': {
            output = JSON.stringify(await listSessions());
            break;
          }
          case 'kill':
            await invoke(['kill-session', '-t', `=${session}`]);
            output = `Killed tmux session ${session}`;
            break;
          default:
            throw new Error(`unknown tmux action: ${params.action}`);
        }
      } catch (error) {
        failure = error.message || String(error);
      }
      await refreshSnapshots();
      return failure ? textResult(failure, true) : textResult(output.trimEnd());
    },
  });

  async function listSessions() {
    try {
      return sessionNames(await invoke(['list-sessions', '-F', '#{session_name}']));
    } catch (error) {
      if (noServer(error)) return [];
      throw error;
    }
  }
}

export default function tmuxExtension(pi) {
  registerTmuxTool(pi);
}
