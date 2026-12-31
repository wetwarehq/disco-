import { argon2, createCipheriv, randomUUID } from 'node:crypto';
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

const SSHX_SALT = 'This is a non-random salt for sshx.io, since we want to stretch the security of 83-bit keys!';
const SSHX_ROWS = 50;
const SSHX_COLS = 200;

function parseSshxUrl(output) {
  const match = /(https?:\/\/[^\s#]+)#([^,\s#]+),([^\s,#]+)/.exec(output.replace(ANSI_ESCAPE, ''));
  if (!match) return null;
  return { reader: `${match[1]}#${match[2]}`, key: match[2], password: match[3] };
}

export function sshxSocketUrl(reader) {
  const url = new URL(reader);
  const match = /^(.*)\/s\/([^/]+)$/.exec(url.pathname);
  if (!match) throw new Error('unexpected sshx session URL');
  url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';
  url.pathname = `${match[1]}/api/s/${match[2]}`;
  url.search = '';
  url.hash = '';
  return url.toString();
}

export function sshxZeros(secret) {
  return new Promise((resolve, reject) => {
    argon2(
      'argon2id',
      { message: secret, nonce: SSHX_SALT, parallelism: 1, tagLength: 16, memory: 19 * 1024, passes: 2 },
      (error, key) => {
        if (error) {
          reject(error);
          return;
        }
        const cipher = createCipheriv('aes-128-ctr', key, Buffer.alloc(16));
        resolve(new Uint8Array(Buffer.concat([cipher.update(Buffer.alloc(16)), cipher.final()])));
      },
    );
  });
}

function cborHead(out, major, value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('unsupported cbor value');
  if (value < 24) out.push((major << 5) | value);
  else if (value < 0x100) out.push((major << 5) | 24, value);
  else if (value < 0x10000) out.push((major << 5) | 25, value >> 8, value & 0xff);
  else if (value < 0x100000000) {
    out.push((major << 5) | 26, (value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
  } else throw new Error('unsupported cbor value');
}

export function cborEncode(value) {
  const out = [];
  const put = (item) => {
    if (item === null) out.push(0xf6);
    else if (typeof item === 'boolean') out.push(item ? 0xf5 : 0xf4);
    else if (typeof item === 'number') {
      if (item >= 0) cborHead(out, 0, item);
      else cborHead(out, 1, -1 - item);
    } else if (typeof item === 'string') {
      const bytes = Buffer.from(item, 'utf8');
      cborHead(out, 3, bytes.length);
      for (const byte of bytes) out.push(byte);
    } else if (item instanceof Uint8Array) {
      cborHead(out, 2, item.length);
      for (const byte of item) out.push(byte);
    } else if (Array.isArray(item)) {
      cborHead(out, 4, item.length);
      for (const entry of item) put(entry);
    } else if (typeof item === 'object') {
      const entries = Object.entries(item);
      cborHead(out, 5, entries.length);
      for (const [key, entry] of entries) {
        put(key);
        put(entry);
      }
    } else throw new Error('unsupported cbor value');
  };
  put(value);
  return Uint8Array.from(out);
}

export function cborDecode(input) {
  const data = input instanceof Uint8Array ? input : new Uint8Array(input);
  let offset = 0;
  const byte = () => {
    if (offset >= data.length) throw new Error('truncated cbor');
    return data[offset++];
  };
  const argument = (info) => {
    if (info < 24) return info;
    const size = { 24: 1, 25: 2, 26: 4, 27: 8 }[info];
    if (!size) throw new Error('unsupported cbor length');
    let value = 0n;
    for (let index = 0; index < size; index += 1) value = (value << 8n) | BigInt(byte());
    return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value;
  };
  const count = (info) => {
    const value = argument(info);
    if (typeof value !== 'number' || value > data.length - offset) throw new Error('invalid cbor length');
    return value;
  };
  const read = () => {
    const head = byte();
    const major = head >> 5;
    const info = head & 31;
    switch (major) {
      case 0:
        return argument(info);
      case 1: {
        const value = argument(info);
        return typeof value === 'bigint' ? -1n - value : -1 - value;
      }
      case 2:
      case 3: {
        const length = count(info);
        const bytes = data.subarray(offset, offset + length);
        offset += length;
        return major === 2 ? bytes.slice() : Buffer.from(bytes).toString('utf8');
      }
      case 4: {
        const length = count(info);
        const items = [];
        for (let index = 0; index < length; index += 1) items.push(read());
        return items;
      }
      case 5: {
        const length = count(info);
        const map = Object.create(null);
        for (let index = 0; index < length; index += 1) {
          const key = read();
          if (typeof key !== 'string' && typeof key !== 'number') throw new Error('unsupported cbor map key');
          map[String(key)] = read();
        }
        return map;
      }
      case 7:
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22 || info === 23) return null;
        throw new Error('unsupported cbor simple value');
      default:
        throw new Error('unsupported cbor type');
    }
  };
  const value = read();
  if (offset !== data.length) throw new Error('trailing cbor data');
  return value;
}

async function createSshxShell(share, connect, timeoutMs) {
  const [zeros, writeZeros] = await Promise.all([sshxZeros(share.key), sshxZeros(share.password)]);
  await new Promise((resolve, reject) => {
    let socket;
    let authenticated = false;
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket?.close();
      } catch {}
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => finish(new Error('sshx timed out before creating a terminal')), timeoutMs);
    const send = (message) => socket.send(cborEncode(message));
    try {
      socket = connect(sshxSocketUrl(share.reader));
      socket.binaryType = 'arraybuffer';
    } catch {
      finish(new Error('sshx terminal connection failed'));
      return;
    }
    socket.addEventListener('message', (event) => {
      let message;
      try {
        message = cborDecode(new Uint8Array(event.data));
      } catch {
        finish(new Error('sshx sent an invalid message'));
        return;
      }
      if (!message || typeof message !== 'object') return;
      try {
        if ('invalidAuth' in message) finish(new Error('sshx rejected the terminal key'));
        else if ('error' in message) finish(new Error('sshx refused to create a terminal'));
        else if ('hello' in message && !authenticated) {
          authenticated = true;
          send({ authenticate: [zeros, writeZeros] });
          send({ create: [0, 0] });
        } else if (authenticated && Array.isArray(message.shells) && message.shells.length > 0) {
          const sid = message.shells[0]?.[0];
          if (typeof sid === 'number') send({ move: [sid, { x: 0, y: 0, rows: SSHX_ROWS, cols: SSHX_COLS }] });
          finish();
        }
      } catch {
        finish(new Error('sshx terminal connection failed'));
      }
    });
    socket.addEventListener('error', () => finish(new Error('sshx terminal connection failed')));
    socket.addEventListener('close', () => finish(new Error('sshx closed before creating a terminal')));
  });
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
  const connect = options.connect ?? ((url) => new WebSocket(url));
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
      let parsed = false;
      const onData = (chunk) => {
        if (parsed) return;
        output = (output + String(chunk)).slice(-16_384);
        const share = parseSshxUrl(output);
        if (!share) return;
        parsed = true;
        output = '';
        clearTimeout(timer);
        child.stdout?.removeListener?.('data', onData);
        if (!Number.isSafeInteger(child.pid) || child.pid < 1) {
          finish(new Error('sshx did not provide a process id'));
          return;
        }
        createSshxShell(share, connect, 10_000).then(
          () => finish(undefined, share.reader),
          (error) => finish(error),
        );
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
              `#!/bin/sh\ntmux -L "$DISCO_TMUX_LABEL" attach -f read-only,ignore-size -t '=${session}'\nkill -TERM "$PPID"\n`,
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
