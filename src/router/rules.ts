import type { Envelope } from '../envelope.js';
import type { HarnessName } from '../agent/harness.js';
import type { BotConfig, FleetConfig, PersonaConfig } from '../fleet/config.js';
import { capEffort, effortOf, type Effort } from './effort.js';
import { taskOf, type Task } from './task.js';

export interface Route {
  bot: BotConfig;
  persona?: PersonaConfig;
  harness: HarnessName;
  task: Task;
  model: string;
  effort: Effort;
  fallback?: string;
  specbases: string[];
  /** Folder name for the working tree. */
  workdir: string;
  /** Folder name for the agent session: one per thread, else per channel. */
  session: string;
}

const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, '_');

/** Deterministic routing: channel -> bot/specbases/workdir, thread -> session. */
export function route(e: Envelope, fleet: FleetConfig, mentioned: boolean): Route | null {
  const bot = fleet.bots.find((b) => b.name === e.bot);
  if (!bot) return null;
  const persona = e.persona === undefined ? undefined : bot.personas?.find((p) => p.name === e.persona);
  if (e.persona !== undefined && !persona) return null;
  const binding = bot.channels.find((c) => c.channelId === e.parentChannelId || c.channelId === e.channelId);
  const isDm = e.guildId === null;
  if (!binding && !mentioned && !isDm && e.hops === 0) return null;
  if (binding && !binding.always && !mentioned && e.hops === 0) return null;
  const rawTask = e.task ?? persona?.task ?? taskOf(e.text);
  const task =
    e.ephemeral && !persona && !e.task && (rawTask === 'simulation' || rawTask === 'representation')
      ? 'conversation'
      : rawTask;
  const pinnedModel = binding?.model ?? persona?.model ?? bot.model;
  const model = pinnedModel ?? bot.models?.[task] ?? fleet.defaults.models?.[task] ?? fleet.defaults.model;
  const pinnedEffort = [binding?.effort, persona?.effort, bot.effort, fleet.defaults.effort].find(
    (value): value is Effort => value !== undefined && value !== 'auto',
  );
  const effort = capEffort(pinnedEffort ?? effortOf(e, task), fleet.defaults.maxEffort ?? 'max');
  const configuredFallback =
    pinnedModel === undefined ? bot.fallbacks?.[task] ?? fleet.defaults.fallbacks?.[task] : undefined;
  return {
    bot,
    ...(persona ? { persona } : {}),
    harness: persona?.harness ?? binding?.harness ?? bot.harness ?? fleet.defaults.harness ?? 'pi',
    task,
    model,
    effort,
    fallback: configuredFallback === model ? undefined : configuredFallback,
    specbases: persona?.specbases ?? binding?.specbases ?? fleet.defaults.specbases,
    workdir: safe(`${bot.name}-${binding?.workdir ?? e.parentChannelId}`),
    session: safe(`${bot.name}-${persona ? `${persona.name}-` : ''}${e.threadId ?? e.channelId}`),
  };
}
