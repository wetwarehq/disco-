import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Runtime } from '../fleet/config.js';
import { spawnCommand, type AgentRun, type Command } from './run.js';

export function agyModel(model: string): string {
  return model.replace(/^openrouter\//, '');
}

export function agyCommand(rt: Runtime, run: AgentRun, timeoutMs: number): Command {
  const work = run.workPath ?? resolve(rt.dataDir, 'work', run.workdir);
  const session = run.sessionPath ?? resolve(rt.dataDir, 'sessions', run.session);
  const home = join(session, 'agy-home');
  const gemini = join(home, '.gemini');
  const settingsDir = join(gemini, 'antigravity-cli');
  mkdirSync(work, { recursive: true });
  mkdirSync(join(gemini, 'config'), { recursive: true });
  mkdirSync(settingsDir, { recursive: true });
  const agentsPath = join(gemini, 'config', 'AGENTS.md');
  if (!existsSync(agentsPath) || readFileSync(agentsPath, 'utf8') !== run.prompt.system) {
    writeFileSync(agentsPath, run.prompt.system);
  }
  const settingsPath = join(settingsDir, 'settings.json');
  if (!existsSync(settingsPath)) writeFileSync(settingsPath, JSON.stringify({ enableTelemetry: false }));

  const model = agyModel(run.model);
  const settings = JSON.stringify({
    modelProvider: 'gemini',
    customModelsConfig: {
      customModels: {
        m: {
          modelName: `gemini-api://${model}`,
          label: model,
          toolFormatterType: 'TOOL_FORMATTER_TYPE_NONE',
        },
      },
    },
  });
  const effort = run.effort === 'off' || run.effort === 'minimal' ? 'low' : run.effort;
  const agyArgs = [
    ...(effort !== undefined ? ['--effort', effort] : []),
    '-p', run.prompt.user,
    '--model', 'm',
    '--settings', settings,
    ...(!run.ephemeral ? ['--continue'] : []),
    '--dangerously-skip-permissions',
    '--no-server',
    '--output-format', 'json',
    '--print-timeout', `${Math.floor(timeoutMs / 1000)}s`,
  ];
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    GEMINI_API_KEY: rt.openrouterApiKey,
    GOOGLE_GEMINI_BASE_URL: rt.agyBaseUrl,
  };
  if (!rt.sandboxImage) return { cmd: rt.agyBin, args: agyArgs, env, cwd: work };
  return {
    cmd: 'docker',
    args: [
      'run', '--rm', '-i',
      '--memory', '2g', '--cpus', '1.5', '--pids-limit', '512',
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--user', `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
      '-w', '/workspace',
      '--entrypoint', 'agy',
      '-e', 'HOME=/agyhome',
      '-e', 'GEMINI_API_KEY',
      '-e', 'GOOGLE_GEMINI_BASE_URL',
      '-v', `${work}:/workspace`,
      '-v', `${home}:/agyhome`,
      rt.sandboxImage,
      ...agyArgs,
    ],
    env,
    cwd: work,
  };
}

export function parseAgy(stdout: string): string {
  let result: { status?: unknown; response?: unknown; error?: unknown } | undefined;
  for (const line of stdout.trim().split(/\r?\n/).reverse()) {
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        result = parsed as typeof result;
        break;
      }
    } catch {}
  }
  if (!result) throw new Error('agy: invalid JSON output');
  if (result.status === 'SUCCESS' && typeof result.response === 'string' && result.response.trim()) {
    return result.response.trim();
  }
  const reason =
    typeof result.error === 'string' && result.error.trim()
      ? result.error.trim()
      : typeof result.status === 'string' && result.status
        ? result.status
        : 'empty response';
  throw new Error(`agy: ${reason}`);
}

export async function runAgy(rt: Runtime, run: AgentRun, timeoutMs = 30 * 60_000): Promise<string> {
  const stdout = await spawnCommand(agyCommand(rt, run, timeoutMs), 'agy', run.signal, timeoutMs, run.onActivity);
  return parseAgy(stdout);
}
