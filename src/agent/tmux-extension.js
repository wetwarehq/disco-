import { execFile } from 'node:child_process';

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
  const invoke = options.invoke ?? ((args) => execTmux(label, args));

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
      try {
        const session = validSession(params.session ?? 'main');
        let output;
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
              session,
              ...(isTmuxKey(params.keys) ? [] : ['-l']),
              params.keys,
            ]);
            if (params.enter !== false) await invoke(['send-keys', '-t', session, 'Enter']);
            await new Promise((resolve) => setTimeout(resolve, 500));
            output = await invoke(['capture-pane', '-p', '-J', '-t', session, '-S', '-40']);
            break;
          }
          case 'read': {
            const requestedLines = Number.isFinite(params.lines) ? Math.trunc(params.lines) : 200;
            const lines = Math.min(2000, Math.max(1, requestedLines));
            output = await invoke(['capture-pane', '-p', '-J', '-t', session, '-S', `-${lines}`]);
            break;
          }
          case 'list': {
            try {
              output = await invoke(['list-sessions', '-F', '#{session_name}']);
            } catch (error) {
              if (/no server running|error connecting to .*no such file or directory/i.test(error.message)) output = '';
              else throw error;
            }
            output = JSON.stringify(output.trim() ? output.trim().split('\n') : []);
            break;
          }
          case 'kill':
            await invoke(['kill-session', '-t', session]);
            output = `Killed tmux session ${session}`;
            break;
          default:
            throw new Error(`unknown tmux action: ${params.action}`);
        }
        return textResult(output.trimEnd());
      } catch (error) {
        return textResult(error.message || String(error), true);
      }
    },
  });
}

export default function tmuxExtension(pi) {
  registerTmuxTool(pi);
}
