import { randomUUID } from 'node:crypto';
import { execFile, spawn as nodeSpawn } from 'node:child_process';
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';

const MAX_OUTPUT_CHARS = 20_000;
const TMUX_KEY_NAMES = new Set(['Enter', 'Escape', 'Up', 'Down', 'Tab', 'BSpace']);
const ANSI_ESCAPE = /\x1b\[[0-9;]*[a-zA-Z]/g;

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

function writeFileNoFollow(path, content, mode = 0o600) {
  let descriptor;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = fstatSync(descriptor);
    if (info.isFile() && (info.mode & 0o777) === mode && readFileSync(descriptor, 'utf8') === content) return;
  } catch {} finally {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {}
    }
  }
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, content, { flag: 'wx', mode });
    renameSync(temporary, path);
  } finally {
    try {
      unlinkSync(temporary);
    } catch {}
  }
}

function readPid(path) {
  let descriptor;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (!fstatSync(descriptor).isFile()) return undefined;
    const value = readFileSync(descriptor, 'utf8').trim();
    if (!/^[1-9]\d*$/.test(value)) return undefined;
    const pid = Number(value);
    return Number.isSafeInteger(pid) ? pid : undefined;
  } catch {
    return undefined;
  } finally {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {}
    }
  }
}

function isSshxProcess(pid, scriptPath) {
  try {
    const args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    const shellIndex = args.indexOf('--shell');
    return basename(args[0] ?? '') === 'sshx' && shellIndex >= 0 && args[shellIndex + 1] === scriptPath;
  } catch {
    return false;
  }
}

function parseSshxReaderUrl(output) {
  const clean = output.replace(ANSI_ESCAPE, '');
  const labelled = /(?:Read-only link|Reader(?: link| URL)?|Viewer(?: link| URL)?):\s*(https?:\/\/[^\s]+)/i.exec(
    clean,
  );
  if (labelled) return labelled[1]?.replace(/[),.;]+$/, '') ?? null;
  const url = /https?:\/\/[^\s]+/.exec(clean)?.[0]?.replace(/[),.;]+$/, '');
  if (!url) return null;
  const fragment = url.indexOf('#');
  const editorKey = url.indexOf(',', fragment);
  return fragment >= 0 && editorKey > fragment + 1 ? url.slice(0, editorKey) : null;
}

function textResult(text, isError = false) {
  return { content: [{ type: 'text', text: tail(text) }], details: {}, ...(isError ? { isError: true } : {}) };
}

export function registerTmuxTool(pi, options = {}) {
  const label = options.label ?? process.env.DISCO_TMUX_LABEL;
  const cwd = options.cwd ?? process.cwd();
  const sessionDir = options.sessionDir ?? process.env.DISCO_SESSION_DIR;
  const sshxServer = options.server ?? process.env.DISCO_SSHX_SERVER;
  const invoke = options.invoke ?? ((args) => execTmux(label, args));
  const spawnSshx = options.spawn ?? nodeSpawn;
  const activeShares = new Map();

  function sharePaths(session) {
    const directory = join(sessionDir, 'sshx');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!lstatSync(directory).isDirectory()) throw new Error('sshx session directory must be a directory');
    return {
      scriptPath: join(directory, `${session}.sh`),
      pidPath: join(directory, `${session}.pid`),
    };
  }

  function stopShare(session, paths) {
    const child = activeShares.get(session);
    if (child) {
      try {
        child.kill('SIGTERM');
      } catch {}
      activeShares.delete(session);
    } else {
      const pid = readPid(paths.pidPath);
      if (pid && isSshxProcess(pid, paths.scriptPath)) {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {}
      }
    }
    try {
      unlinkSync(paths.pidPath);
    } catch {}
  }

  function startShare(session, paths) {
    const args = ['--quiet', '--enable-readers', '--name', session, '--shell', paths.scriptPath];
    if (sshxServer) args.push('--server', sshxServer);
    const env = {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      HOME: process.env.HOME ?? '/tmp',
      DISCO_TMUX_LABEL: label,
      ...(process.env.TERM ? { TERM: process.env.TERM } : {}),
      ...(process.env.TMUX_TMPDIR ? { TMUX_TMPDIR: process.env.TMUX_TMPDIR } : {}),
    };
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawnSshx('sshx', args, {
          detached: true,
          env,
          stdio: ['ignore', 'pipe', 'ignore'],
        });
      } catch {
        reject(new Error('sshx failed to start'));
        return;
      }
      let output = '';
      let settled = false;
      const finish = (error, url) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stdout?.removeListener?.('data', onData);
        if (error) {
          try {
            child.kill('SIGTERM');
          } catch {}
          reject(error);
        } else {
          try {
            writeFileNoFollow(paths.pidPath, `${child.pid}\n`);
            activeShares.set(session, child);
            child.stdout?.unref?.();
            child.unref?.();
            resolve(url);
          } catch {
            try {
              child.kill('SIGTERM');
            } catch {}
            reject(new Error('sshx share could not be recorded'));
          }
        }
      };
      const onData = (chunk) => {
        output = (output + String(chunk)).slice(-16_384);
        const url = parseSshxReaderUrl(output);
        if (!url) return;
        if (!Number.isSafeInteger(child.pid) || child.pid < 1) {
          finish(new Error('sshx did not provide a process id'));
          return;
        }
        finish(undefined, url);
      };
      const timer = setTimeout(() => finish(new Error('sshx timed out before publishing a reader URL')), 12_000);
      child.stdout?.on('data', onData);
      child.once?.('error', () => finish(new Error('sshx failed to start')));
      child.once?.('exit', () => finish(new Error('sshx exited before publishing a reader URL')));
    });
  }

  pi.registerTool({
    name: 'tmux',
    label: 'tmux',
    description:
      'Start and drive persistent terminal sessions. The `share` action returns a read-only sshx link for humans; humans steer through normal Discord messages. Sessions persist across turns on the host, but end with the turn in the Docker sandbox. For Ctrl or Meta keys (for example C-c), or tmux keys such as Enter, Escape, Up, Down, Tab, and BSpace, pass the key in `keys` and set `enter` to false.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['new', 'send', 'read', 'list', 'kill', 'share'] },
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
            const requested = typeof params.lines === 'number' && Number.isFinite(params.lines) ? params.lines : 200;
            const lines = Math.max(1, Math.min(2000, Math.floor(requested)));
            output = await invoke(['capture-pane', '-p', '-J', '-t', `=${session}:`, '-S', `-${lines}`]);
            break;
          }
          case 'list': {
            try {
              output = JSON.stringify(sessionNames(await invoke(['list-sessions', '-F', '#{session_name}'])));
            } catch (error) {
              if (!noServer(error)) throw error;
              output = '[]';
            }
            break;
          }
          case 'kill': {
            if (!label) throw new Error('tmux label is required');
            try {
              await invoke(['kill-session', '-t', `=${session}`]);
            } finally {
              if (sessionDir) stopShare(session, sharePaths(session));
            }
            output = `Killed tmux session ${session}`;
            break;
          }
          case 'share': {
            if (!label) throw new Error('tmux label is required');
            if (!sessionDir) throw new Error('DISCO_SESSION_DIR is required to share a session');
            const paths = sharePaths(session);
            stopShare(session, paths);
            await invoke(['has-session', '-t', `=${session}`]);
            writeFileNoFollow(
              paths.scriptPath,
              `#!/bin/sh\nexec tmux -L "$DISCO_TMUX_LABEL" attach -r -t '=${session}'\n`,
              0o700,
            );
            output = await startShare(session, paths);
            break;
          }
          default:
            throw new Error(`unknown tmux action: ${params.action}`);
        }
      } catch (error) {
        failure = error.message || String(error);
      }
      return failure ? textResult(failure, true) : textResult(output.trimEnd());
    },
  });
}

function validSession(session) {
  if (typeof session !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(session)) {
    throw new Error('session must match /^[A-Za-z0-9_-]{1,32}$/');
  }
  return session;
}

export default function tmuxExtension(pi) {
  registerTmuxTool(pi);
}
