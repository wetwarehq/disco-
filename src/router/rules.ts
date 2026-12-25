import type { Envelope } from '../envelope.js';
import type { BotConfig, FleetConfig } from '../fleet/config.js';

export interface Route {
  bot: BotConfig;
  model: string;
  specbases: string[];
  /** Folder name for the working tree. */
  workdir: string;
  /** Folder name for the Pi session: one per thread, else per channel. */
  session: string;
}

const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, '_');

/** Deterministic routing: channel -> bot/specbases/workdir, thread -> session. */
export function route(e: Envelope, fleet: FleetConfig, mentioned: boolean): Route | null {
  const bot = fleet.bots.find((b) => b.name === e.bot);
  if (!bot) return null;
  const binding = bot.channels.find((c) => c.channelId === e.parentChannelId || c.channelId === e.channelId);
  const isDm = e.guildId === null;
  if (!binding && !mentioned && !isDm && e.hops === 0) return null;
  if (binding && !binding.always && !mentioned && e.hops === 0) return null;
  return {
    bot,
    model: bot.model ?? fleet.defaults.model,
    specbases: binding?.specbases ?? fleet.defaults.specbases,
    workdir: safe(`${bot.name}-${binding?.workdir ?? e.parentChannelId}`),
    session: safe(`${bot.name}-${e.threadId ?? e.channelId}`),
  };
}
