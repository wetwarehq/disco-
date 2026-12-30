import type { Envelope } from '../envelope.js';
import type { BackgroundRsiService } from './background-rsi.js';
import { normalizeGitHubPath, normalizeGitHubRepo } from './github.js';
import type { ImproveResult, ImproveService, ImproveThreadOpener } from './improve.js';

export type ImproveDirective =
  | {
      op: 'run';
      mode: 'introspect' | 'apply';
      repo?: string;
      goal?: string;
      pathPrefix?: string;
      dialect?: string;
    }
  | { op: 'status'; repo?: string }
  | { op: 'loss'; repo?: string };

export const MAX_IMPROVE_DIRECTIVES = 3;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function optionalString(value: unknown, maxLength: number): string | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) return null;
  return trimmed;
}

function parseRepo(value: unknown): string | undefined | null {
  const raw = optionalString(value, 200);
  if (raw === undefined || raw === null) return raw;
  return normalizeGitHubRepo(raw);
}

function parseSingleDirective(raw: unknown): ImproveDirective | null {
  if (!isRecord(raw) || typeof raw.op !== 'string') return null;
  const op = raw.op.trim().toLowerCase().replace(/_/g, '-');
  const repo = parseRepo(raw.repo ?? raw.repository);
  if (repo === null) return null;

  if (op === 'status' || op === 'loss') {
    return { op, ...(repo ? { repo } : {}) };
  }

  const mode =
    op === 'apply'
      ? 'apply'
      : op === 'introspect'
        ? 'introspect'
        : op === 'run' || op === 'improve'
          ? raw.mode === undefined
            ? 'introspect'
            : raw.mode === 'apply' || raw.mode === 'introspect'
              ? raw.mode
              : null
          : null;
  if (!mode) return null;

  const goal = optionalString(raw.goal, 2000);
  if (goal === null) return null;
  const rawPath = optionalString(raw.pathPrefix ?? raw.path, 200);
  if (rawPath === null) return null;
  const pathPrefix = rawPath === undefined ? undefined : normalizeGitHubPath(rawPath);
  if (rawPath !== undefined && pathPrefix === null) return null;
  const dialect = optionalString(raw.dialect, 32);
  if (dialect === null) return null;

  return {
    op: 'run',
    mode,
    ...(repo ? { repo } : {}),
    ...(goal ? { goal } : {}),
    ...(pathPrefix ? { pathPrefix } : {}),
    ...(dialect ? { dialect } : {}),
  };
}

export function formatImproveTurnContext(options: { defaultRepo?: string; repos?: string[] } = {}): string {
  const repoNote = options.repos?.length
    ? ` Configured repositories: ${options.repos.join(', ')}.`
    : options.defaultRepo
      ? ` Default repository: ${options.defaultRepo}.`
      : '';
  return [
    '# Improve (recursive self-improvement)',
    `Improve is connected.${repoNote} When the user asks to inspect or improve the codebase, emit a fenced \`improve\` JSON block; the host executes it and appends the live result.`,
    'Introspection only analyzes and reports. Apply uses the existing preflight/build flow; never claim a change was applied unless the host reports it started.',
    'Supported operations:',
    '- `{"op":"introspect","repo":"owner/repo","goal":"Inspect the highest-impact improvement"}`',
    '- `{"op":"apply","repo":"owner/repo","goal":"Implement the verified improvement"}`',
    '- `{"op":"run","mode":"introspect|apply","repo":"owner/repo","goal":"...","pathPrefix":"src","dialect":"ts"}`',
    '- `{"op":"status","repo":"owner/repo"}` / `{"op":"loss","repo":"owner/repo"}` for background RSI status and loss.',
    'Example:',
    '```improve',
    '{"op":"introspect","goal":"Find a minimal improvement with no new dependency cycles or taint regressions"}',
    '```',
  ].join('\n');
}

export function parseImproveDirectives(text: string): {
  visible: string;
  directives: ImproveDirective[];
  malformed: number;
} {
  const directives: ImproveDirective[] = [];
  let matched = false;
  let malformed = 0;
  const lines = text.split(/\r?\n/);
  const kept: string[] = [];
  let outerFence: { char: '`' | '~'; length: number } | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (outerFence) {
      kept.push(line);
      const closeMatch = new RegExp(`^[ \\t]{0,3}${outerFence.char}{${outerFence.length},}[ \\t]*$`).exec(line);
      if (closeMatch) outerFence = null;
      continue;
    }

    if (/^[ \t]{0,3}```improve[ \t]*$/.test(line)) {
      let closeIdx = -1;
      for (let j = i + 1; j < lines.length; j += 1) {
        if (/^[ \t]{0,3}```[ \t]*$/.test(lines[j]!)) {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx !== -1) {
        matched = true;
        const body = lines.slice(i + 1, closeIdx).join('\n');
        try {
          const parsed: unknown = JSON.parse(body.trim());
          const items = Array.isArray(parsed)
            ? parsed
            : isRecord(parsed) && Array.isArray(parsed.ops)
              ? parsed.ops
              : [parsed];
          if (items.length === 0) {
            malformed += 1;
          } else {
            for (const item of items) {
              if (directives.length >= MAX_IMPROVE_DIRECTIVES) break;
              const directive = parseSingleDirective(item);
              if (directive) directives.push(directive);
              else malformed += 1;
            }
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

const MAX_CHAT_MLIR = 1500;

function formatResult(result: ImproveResult, mode: 'introspect' | 'apply', repo?: string, dialect?: string): string {
  if (result.status === 'ok') {
    const summary = `${result.report}\n\nLattice: \`${result.dahRoot}\`; cycles: ${result.cycles}; taint findings: ${result.taintFindings}.`;
    if (!dialect || !result.mlir) return summary;
    const mlir =
      result.mlir.length > MAX_CHAT_MLIR ? `${result.mlir.slice(0, MAX_CHAT_MLIR)}\n// … truncated` : result.mlir;
    return `${summary}\n\n\`${dialect}\` dialect:\n\`\`\`mlir\n${mlir.replace(/```/g, '`\u200b``')}\n\`\`\``;
  }
  if (result.status === 'started') return `Improve ${mode} started${repo ? ` for \`${repo}\`` : ''}.`;
  if (result.status === 'busy') return 'Improve is busy; try again after the current run finishes.';
  if (result.status === 'unconfigured') return 'Improve is not configured for this request.';
  if (result.status === 'disallowed') {
    return `Repository is not allowed. Allowed repositories: ${result.allowed.join(', ') || '(none)'}.`;
  }
  if (result.status === 'temp') return 'Improve apply is unavailable for temporary or voice turns.';
  return `Improve request failed: ${result.error}`;
}

export async function executeImproveDirectives(
  improve: Pick<ImproveService, 'run'>,
  directives: ImproveDirective[],
  options: {
    envelope: Envelope;
    username: string;
    channelId: string;
    rsi?: Pick<BackgroundRsiService, 'status'> | null;
    openThread?: ImproveThreadOpener;
    log?: (message: string, extra: object) => void;
  },
): Promise<string[]> {
  const outputs: string[] = [];
  for (const directive of directives) {
    try {
      if (directive.op === 'status' || directive.op === 'loss') {
        if (!options.rsi) {
          outputs.push('Background RSI status is unavailable.');
          continue;
        }
        const status = options.rsi.status(directive.repo);
        if (directive.op === 'status') {
          outputs.push(`Background RSI status: ${JSON.stringify(status)}`);
        } else {
          const fields = {
            repo: directive.repo ?? status.lastSnapshot?.repo,
            loss: status.lastSnapshot?.loss ?? null,
            abstraction: status.abstraction,
          };
          outputs.push(`Background RSI loss: ${JSON.stringify(fields)}`);
        }
        continue;
      }
      const result = await improve.run(
        {
          ...(directive.goal ? { goal: directive.goal } : {}),
          ...(directive.repo ? { repo: directive.repo } : {}),
          mode: directive.mode,
          ...(directive.pathPrefix ? { pathPrefix: directive.pathPrefix } : {}),
          ...(directive.dialect ? { dialect: directive.dialect } : {}),
          username: options.username,
          channelId: options.channelId,
          envelope: options.envelope,
        },
        directive.mode === 'apply' ? options.openThread : undefined,
      );
      outputs.push(formatResult(result, directive.mode, directive.repo, directive.dialect));
    } catch (error) {
      options.log?.('improve directive failed', {
        op: directive.op,
        error: error instanceof Error ? error.message : String(error),
      });
      outputs.push(`Improve error: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return outputs;
}
