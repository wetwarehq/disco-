import { readFileSync } from 'node:fs';

export interface ChannelBinding {
  /** Discord channel id (threads inherit their parent's binding). */
  channelId: string;
  /** Specbases (`owner/repo`) the bot may read for this channel. */
  specbases?: string[];
  /** Working folder name under DATA_DIR/work; defaults to the channel id. */
  workdir?: string;
  /** Reply to every message, not only mentions. */
  always?: boolean;
}

export interface BotConfig {
  name: string;
  /** Name of the env var holding this bot's Discord token. */
  tokenEnv: string;
  role: string;
  model?: string;
  channels: ChannelBinding[];
}

export interface FleetConfig {
  bots: BotConfig[];
  defaults: { model: string; specbases: string[]; linearTeam: string | null };
  /** Max Pi runs across the whole fleet. */
  concurrency: number;
}

export interface Runtime {
  dataDir: string;
  githubToken?: string;
  linearApiKey?: string;
  openrouterApiKey?: string;
  classifierModel?: string;
  /** Docker image that runs Pi; when unset Pi runs on the host. */
  sandboxImage?: string;
  piBin: string;
  sttModel: string;
  ttsModel: string;
  ttsVoice: string;
  ttsUrl?: string;
  ttsKey?: string;
  ttsUrlVoice: string;
}

export function parseFleet(raw: unknown): FleetConfig {
  const r = raw as Partial<FleetConfig> & { defaults?: Partial<FleetConfig['defaults']> };
  if (!Array.isArray(r.bots) || r.bots.length === 0) throw new Error('fleet: "bots" must be a non-empty array');
  const names = new Set<string>();
  for (const b of r.bots) {
    if (!b.name || !b.tokenEnv) throw new Error('fleet: every bot needs "name" and "tokenEnv"');
    if (names.has(b.name)) throw new Error(`fleet: duplicate bot "${b.name}"`);
    names.add(b.name);
    b.channels ??= [];
    b.role ??= '';
  }
  return {
    bots: r.bots,
    defaults: {
      model: r.defaults?.model ?? 'openrouter/prime-intellect/intellect-4',
      specbases: r.defaults?.specbases ?? [],
      linearTeam: r.defaults?.linearTeam ?? null,
    },
    concurrency: r.concurrency ?? 2,
  };
}

export function loadFleet(path: string): FleetConfig {
  return parseFleet(JSON.parse(readFileSync(path, 'utf8')));
}

export function loadRuntime(env: NodeJS.ProcessEnv = process.env): Runtime {
  return {
    dataDir: env.DATA_DIR ?? './data',
    githubToken: env.GITHUB_TOKEN,
    linearApiKey: env.LINEAR_API_KEY,
    openrouterApiKey: env.OPENROUTER_API_KEY,
    classifierModel: env.CLASSIFIER_MODEL,
    sandboxImage: env.PI_SANDBOX_IMAGE,
    piBin: env.PI_BIN ?? 'pi',
    sttModel: env.STT_MODEL ?? 'cohere/transcribe-2-nano',
    ttsModel: env.TTS_MODEL ?? 'elevenlabs/eleven-v3',
    ttsVoice: env.TTS_VOICE ?? 'Jessica',
    ttsUrl: env.TTS_URL?.replace(/\/+$/, ''),
    ttsKey: env.TTS_KEY,
    ttsUrlVoice: env.TTS_URL_VOICE ?? 'conversational_a',
  };
}
