import { HostError, type HostRecord } from './service.js';

export type HostDirective = { op: 'run'; command: string; keys: string[] } | { op: 'status'; id: string };

export const MAX_HOST_DIRECTIVES = 3;
const MAX_STATUS_OUTPUT = 1200;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseSingleDirective(raw: unknown): HostDirective | null {
  if (!isRecord(raw) || typeof raw.op !== 'string') return null;
  const op = raw.op.trim().toLowerCase();
  if (op === 'run') {
    if (typeof raw.command !== 'string' || !raw.command.trim()) return null;
    const keys = raw.keys ?? [];
    if (!Array.isArray(keys) || !keys.every((key): key is string => typeof key === 'string')) return null;
    return { op: 'run', command: raw.command.trim(), keys: keys.map((key) => key.trim()).filter(Boolean) };
  }
  if (op === 'status') {
    if (typeof raw.id !== 'string' || !raw.id.trim()) return null;
    return { op: 'status', id: raw.id.trim() };
  }
  return null;
}

export function formatHostTurnContext(): string {
  return [
    '# Host commands',
    'This user may request root shell commands on the machine Disco runs on. When they ask for one, emit a fenced `host` JSON block; Disco posts an approval card with the exact command, and it runs only after the user approves it with their passkey. Nothing runs when you emit the block, so never claim a command ran or invent its output.',
    'Use this only when the user asks you to do or check something on that machine (the host, server or box), in any wording; work out the command yourself. Never use it to answer questions that are not about that machine. Request only what was asked, one command per entry, at most 1500 characters.',
    'Supported operations:',
    '- `{"op":"run","command":"uptime"}`',
    '- `{"op":"run","command":"tailscale up --auth-key \\"$TAILSCALE_AUTH_KEY\\"","keys":["TAILSCALE_AUTH_KEY"]}` passes saved keys by name as environment variables; never write a key value in the command.',
    '- `{"op":"status","id":"<request id>"}` reports the state, exit code and output of a request made in this channel.',
    'Example:',
    '```host',
    '{"op":"run","command":"uptime"}',
    '```',
  ].join('\n');
}

export function parseHostDirectives(text: string): { visible: string; directives: HostDirective[]; malformed: number } {
  const directives: HostDirective[] = [];
  let matched = false;
  let malformed = 0;
  const lines = text.split(/\r?\n/);
  const kept: string[] = [];
  let outerFence: { char: '`' | '~'; length: number } | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (outerFence) {
      kept.push(line);
      if (new RegExp(`^[ \\t]{0,3}${outerFence.char}{${outerFence.length},}[ \\t]*$`).test(line)) outerFence = null;
      continue;
    }
    if (/^[ \t]{0,3}```host[ \t]*$/.test(line)) {
      const closeIdx = lines.findIndex((candidate, j) => j > i && /^[ \t]{0,3}```[ \t]*$/.test(candidate));
      if (closeIdx !== -1) {
        matched = true;
        try {
          const parsed: unknown = JSON.parse(lines.slice(i + 1, closeIdx).join('\n').trim());
          const items = Array.isArray(parsed) ? parsed : [parsed];
          if (items.length === 0) malformed += 1;
          for (const item of items) {
            if (directives.length >= MAX_HOST_DIRECTIVES) break;
            const directive = parseSingleDirective(item);
            if (directive) directives.push(directive);
            else malformed += 1;
          }
        } catch {
          malformed += 1;
        }
        i = closeIdx;
        continue;
      }
    }
    const fenceOpen = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceOpen) {
      const marker = fenceOpen[1]!;
      const char = marker[0] as '`' | '~';
      if (char === '~' || !line.slice(fenceOpen[0].length).includes('`')) {
        outerFence = { char, length: marker.length };
      }
    }
    kept.push(line);
  }

  if (!matched) return { visible: text, directives, malformed };
  return { visible: kept.join('\n').replace(/\n{3,}/g, '\n\n').trim(), directives, malformed };
}

export function formatHostStatus(record: HostRecord): string {
  const result = record.result;
  if (!result) return `Host command \`${record.id}\`: ${record.status}.`;
  const state = result.error
    ? `error: ${result.error}`
    : result.timedOut
      ? 'timed out'
      : result.signal
        ? `signal ${result.signal}`
        : `exit code ${result.code}`;
  const output = result.output.length > MAX_STATUS_OUTPUT ? `…${result.output.slice(-MAX_STATUS_OUTPUT)}` : result.output;
  return `Host command \`${record.id}\`: ${record.status} (${state}).\n\`\`\`text\n${output.replace(/```/g, '`\u200b``')}\n\`\`\``;
}

export async function executeHostDirectives(
  host: {
    request: (channelId: string, command: string, keys: string[]) => Promise<HostRecord>;
    status: (id: string) => HostRecord | undefined;
  },
  directives: HostDirective[],
  options: { channelId: string; log?: (message: string, extra: object) => void },
): Promise<string[]> {
  const outputs: string[] = [];
  for (const directive of directives) {
    try {
      if (directive.op === 'status') {
        const record = host.status(directive.id);
        outputs.push(record ? formatHostStatus(record) : `Host request \`${directive.id}\` was not found.`);
        continue;
      }
      const record = await host.request(options.channelId, directive.command, directive.keys);
      outputs.push(`Host command requested (\`${record.id}\`). It runs only after passkey approval on the card.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      options.log?.('host directive failed', { op: directive.op, error: message });
      outputs.push(error instanceof HostError ? `Host command refused: ${message}` : 'Host command request failed.');
    }
  }
  return outputs;
}
