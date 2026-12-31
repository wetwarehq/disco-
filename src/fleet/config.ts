import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { openBaoConfigFromEnv, type OpenBaoConfig } from '../keystore/openbao.js';
import { HARNESSES, type HarnessName } from '../agent/harness.js';
import type { SheafConfig } from '../sheaf/types.js';
import { feedLabel, type UpdatesConfig } from '../updates/types.js';
import type { EnsembleConfig } from '../ensemble/types.js';
import type { MemoryConfig } from '../memory/types.js';
import type { SerializedPin } from '../lattice/core.js';
import type { TasteConfig } from '../taste/index.js';
import { EFFORTS, type Effort } from '../router/effort.js';
import type { Task } from '../router/task.js';

import type { AutoInvestConfig } from '../tools/wallet/autoinvest/index.js';
import { validateChains, type ChainConfig } from '../tools/wallet/chains.js';

export interface KeysIntegrationConfig {
  /** Discord user IDs that may save keys from the Activity; nobody when empty. */
  allowedUsers?: string[];
  /** Discord application ID that owns the Activity. */
  clientId?: string;
}

export interface WalletIntegrationConfig {
  /** Discord user IDs that may use /wallet; nobody when empty. Add a bot's ID to let it request payments. */
  allowedUsers?: string[];
  /** Cap per x402 payment or autoinvest run, in USD (default 50). */
  maxPaymentUsd?: number;
  /** Cap per rolling 24 hours, in USD (default 50). */
  maxDailyUsd?: number;
  /** Buys allowlisted tickers with USDC through `/wallet autoinvest`; off without targets. */
  autoinvest?: AutoInvestConfig;
  /** Extra chains for `/wallet balance` and `/wallet receive`, beside the built-in ones. */
  chains?: Record<string, ChainConfig>;
}

export interface HostPasskeyConfig {
  /** HTTPS origin that hosts the approval Activity page. */
  origin?: string;
  /** WebAuthn relying-party hostname; must match or parent the origin hostname. */
  rpId?: string;
}

export interface HostIntegrationConfig {
  /** Discord user IDs that may approve host commands; nobody when empty. */
  allowedUsers: string[];
  /** Unix socket for the privileged host runner. */
  socket?: string;
  /** WebAuthn policy for host command approval. */
  passkey?: HostPasskeyConfig;
}

export type TaskModels = Partial<Record<Task, string>>;
export const DEFAULT_SPEC_OWNERS = ['wetwarehq', 'wetwareorg'] as const;
type LegacyTaskModels = TaskModels & { research?: string };
export type VideoModel = string | string[];
export interface VideoModels {
  producer: string;
  photoreal: VideoModel;
  pseudoreal: VideoModel;
  anime: VideoModel;
}
type FleetInput = Omit<Partial<FleetConfig>, 'bots' | 'defaults'> & {
  bots?: (Omit<BotConfig, 'models'> & { models?: LegacyTaskModels })[];
  defaults?: Omit<Partial<FleetConfig['defaults']>, 'models' | 'video'> & {
    models?: LegacyTaskModels;
    video?: Partial<VideoModels>;
  };
};

function normalizeModels(models: LegacyTaskModels | undefined): TaskModels | undefined {
  if (!models) return undefined;
  const { research, ...normalized } = models;
  if (normalized.conversation === undefined && research !== undefined) normalized.conversation = research;
  return normalized;
}

export interface ChannelBinding {
  /** Discord channel id (threads inherit their parent's binding). */
  channelId: string;
  model?: string;
  effort?: Effort | 'auto';
  harness?: HarnessName;
  /** Specbases (`owner/repo`) the bot may read for this channel. */
  specbases?: string[];
  /** Working folder name under DATA_DIR/work; defaults to the channel id. */
  workdir?: string;
  /** Reply to every message, not only mentions. */
  always?: boolean;
}

export interface PersonaConfig {
  name: string;
  displayName?: string;
  avatarUrl?: string;
  role: string;
  task?: Task;
  model?: string;
  effort?: Effort | 'auto';
  harness?: HarnessName;
  specbases?: string[];
}

export interface BotConfig {
  name: string;
  /** Name of the env var holding this bot's Discord token. */
  tokenEnv: string;
  role: string;
  model?: string;
  effort?: Effort | 'auto';
  models?: TaskModels;
  fallbacks?: TaskModels;
  harness?: HarnessName;
  channels: ChannelBinding[];
  personas?: PersonaConfig[];
}

export interface LumaIntegrationConfig {
  eventsChannelId?: string;
  calendarId?: string;
  defaultTimezone?: string;
}

export interface ImproveIntegrationConfig {
  enabled?: boolean;
  defaultRepo?: string;
  repos?: string[];
  intervalMinutes?: number;
  autoApply?: boolean;
  allowIncomplete?: boolean;
  lossThreshold?: number;
  maxRefinementRounds?: number;
  velocityWindowTicks?: number;
  stallTicks?: number;
  cooldownMinutes?: number;
  maxPrsPerDay?: number;
  maxFiles?: number;
  maxFileBytes?: number;
  researchModel?: string;
  engineeringModel?: string;
}

export interface RecurseIntegrationConfig {
  enabled?: boolean;
  source?: 'antigravity' | 'prime-intellect' | 'agora';
  researchModel?: string;
  engineeringModel?: string;
}

export interface FleetConfig {
  bots: BotConfig[];
  pins?: SerializedPin[];
  integrations?: {
    specOwners?: string[];
    linear?: { eventsChannelId?: string; users?: Record<string, string> };
    github?: { eventsChannelId?: string; repos?: string[] };
    luma?: LumaIntegrationConfig;
    ensemble?: EnsembleConfig;
    memory?: MemoryConfig;
    sheaf?: Partial<SheafConfig>;
    updates?: UpdatesConfig;
    wallet?: WalletIntegrationConfig;
    host?: HostIntegrationConfig;
    keys?: KeysIntegrationConfig;
    improve?: ImproveIntegrationConfig;
    taste?: TasteConfig;
    recurse?: RecurseIntegrationConfig;
  };
  defaults: {
    model: string;
    effort?: Effort | 'auto';
    maxEffort?: Effort;
    models?: TaskModels;
    fallbacks?: TaskModels;
    video: VideoModels;
    specbases: string[];
    linearTeam: string | null;
    harness?: HarnessName;
  };
  /** Max agent runs across the whole fleet. */
  concurrency: number;
}

export interface Runtime {
  dataDir: string;
  waterPath: string;
  githubToken?: string;
  githubWebhookSecret?: string;
  linearApiKey?: string;
  linearWebhookSecret?: string;
  lumaApiKey?: string;
  lumaCalendarId?: string;
  lumaWebhookSecret?: string;
  openrouterApiKey?: string;
  alphaxivApiKey?: string;
  abliterationApiKey?: string;
  abliterationModel?: string;
  ledgerSigningKey?: string;
  xBearerToken?: string;
  xOAuth2ClientId?: string;
  xOAuth2ClientSecret?: string;
  xOAuthTokenUrl?: string;
  hookToken?: string;
  discordClientSecret?: string;
  rubricsIssue: string;
  klingApiKey?: string;
  openartToken?: string;
  openartBin?: string;
  openartHome?: string;
  httpToken?: string;
  httpPort: number;
  httpHost: string;
  appsUrl: string;
  appsToken?: string;
  rustpadUrl?: string;
  boreServer?: string;
  boreSecret?: string;
  sshxServer?: string;
  sshHypervisorHost?: string;
  sshHypervisorPort?: number;
  sshHypervisorKey?: string;
  sshHypervisorKnownHosts?: string;
  keystoreFile: string;
  openbao?: OpenBaoConfig;
  setupCodeFile: string;
  secretsFile: string;
  classifierModel?: string;
  /** Docker image that runs the selected harness; when unset it runs on the host. */
  sandboxImage?: string;
  frontendSandboxImage?: string;
  piBin: string;
  agyBin: string;
  agyBaseUrl: string;
  sttModel: string;
  ttsModel: string;
  ttsVoice: string;
  ttsUrl?: string;
  ttsKey?: string;
  ttsUrlVoice: string;
  discoWalletEvmKey?: string;
  discoWalletSolanaKey?: string;
  walletConnectProjectId?: string;
  walletConnectOrigin?: string;
}

export function parseFleet(raw: unknown): FleetConfig {
  const r = raw as FleetInput;
  const inputBots = r.bots;
  if (!Array.isArray(inputBots) || inputBots.length === 0) throw new Error('fleet: "bots" must be a non-empty array');
  validatePins(r.pins);
  if (r.integrations !== undefined && (!r.integrations || typeof r.integrations !== 'object' || Array.isArray(r.integrations))) {
    throw new Error('fleet: "integrations" must be an object');
  }
  const specOwners = r.integrations?.specOwners;
  if (
    specOwners !== undefined &&
    (!Array.isArray(specOwners) || specOwners.some((owner) => !isGitHubLogin(owner)))
  ) {
    throw new Error('fleet: "integrations.specOwners" must contain GitHub logins');
  }
  const linearIntegration = r.integrations?.linear;
  if (
    linearIntegration !== undefined &&
    (!linearIntegration || typeof linearIntegration !== 'object' || Array.isArray(linearIntegration))
  ) {
    throw new Error('fleet: "integrations.linear" must be an object');
  }
  const eventsChannelId = linearIntegration?.eventsChannelId;
  if (eventsChannelId !== undefined && (typeof eventsChannelId !== 'string' || !/^\d+$/.test(eventsChannelId))) {
    throw new Error('fleet: "integrations.linear.eventsChannelId" must contain only digits');
  }
  const linearUsers = linearIntegration?.users;
  if (
    linearUsers !== undefined &&
    (!linearUsers ||
      typeof linearUsers !== 'object' ||
      Array.isArray(linearUsers) ||
      Object.values(linearUsers).some((value) => typeof value !== 'string'))
  ) {
    throw new Error('fleet: "integrations.linear.users" must be an object of string values');
  }
  const githubIntegration = r.integrations?.github;
  if (
    githubIntegration !== undefined &&
    (!githubIntegration || typeof githubIntegration !== 'object' || Array.isArray(githubIntegration))
  ) {
    throw new Error('fleet: "integrations.github" must be an object');
  }
  const githubEventsChannelId = githubIntegration?.eventsChannelId;
  if (
    githubEventsChannelId !== undefined &&
    (typeof githubEventsChannelId !== 'string' || !/^\d+$/.test(githubEventsChannelId))
  ) {
    throw new Error('fleet: "integrations.github.eventsChannelId" must contain only digits');
  }
  const githubRepos = githubIntegration?.repos;
  if (githubRepos !== undefined && (!Array.isArray(githubRepos) || githubRepos.some((repo) => !isGitHubRepo(repo)))) {
    throw new Error('fleet: "integrations.github.repos" must contain owner/repo values');
  }
  const ensembleIntegration = r.integrations?.ensemble;
  if (
    ensembleIntegration !== undefined &&
    (!ensembleIntegration || typeof ensembleIntegration !== 'object' || Array.isArray(ensembleIntegration))
  ) {
    throw new Error('fleet: "integrations.ensemble" must be an object');
  }
  if (
    ensembleIntegration?.maxRooms !== undefined &&
    (!Number.isInteger(ensembleIntegration.maxRooms) || ensembleIntegration.maxRooms < 1 || ensembleIntegration.maxRooms > 64)
  ) {
    throw new Error('fleet: "integrations.ensemble.maxRooms" must be an integer between 1 and 64');
  }
  if (
    ensembleIntegration?.roomTtlMs !== undefined &&
    (!Number.isInteger(ensembleIntegration.roomTtlMs) || ensembleIntegration.roomTtlMs < 60_000)
  ) {
    throw new Error('fleet: "integrations.ensemble.roomTtlMs" must be an integer >= 60000');
  }
  if (
    ensembleIntegration?.workspaceBackend !== undefined &&
    ensembleIntegration.workspaceBackend !== 'docker' &&
    ensembleIntegration.workspaceBackend !== 'firecracker'
  ) {
    throw new Error('fleet: "integrations.ensemble.workspaceBackend" must be "docker" or "firecracker"');
  }
  const lumaIntegration = r.integrations?.luma;
  if (
    lumaIntegration !== undefined &&
    (!lumaIntegration || typeof lumaIntegration !== 'object' || Array.isArray(lumaIntegration))
  ) {
    throw new Error('fleet: "integrations.luma" must be an object');
  }
  if (
    lumaIntegration?.eventsChannelId !== undefined &&
    (typeof lumaIntegration.eventsChannelId !== 'string' || !/^\d{17,20}$/.test(lumaIntegration.eventsChannelId))
  ) {
    throw new Error('fleet: "integrations.luma.eventsChannelId" must be a Discord channel ID');
  }
  if (
    lumaIntegration?.calendarId !== undefined &&
    (typeof lumaIntegration.calendarId !== 'string' || !lumaIntegration.calendarId.trim())
  ) {
    throw new Error('fleet: "integrations.luma.calendarId" must be a non-empty string');
  }
  if (
    lumaIntegration?.defaultTimezone !== undefined &&
    (typeof lumaIntegration.defaultTimezone !== 'string' || !lumaIntegration.defaultTimezone.trim())
  ) {
    throw new Error('fleet: "integrations.luma.defaultTimezone" must be a non-empty IANA timezone');
  }
  const memoryIntegration = r.integrations?.memory;
  if (
    memoryIntegration !== undefined &&
    (!memoryIntegration || typeof memoryIntegration !== 'object' || Array.isArray(memoryIntegration))
  ) {
    throw new Error('fleet: "integrations.memory" must be an object');
  }
  if (
    memoryIntegration?.dreaming !== undefined &&
    memoryIntegration.dreaming !== 'dynamic' &&
    memoryIntegration.dreaming !== 'instant'
  ) {
    throw new Error('fleet: "integrations.memory.dreaming" must be "dynamic" or "instant"');
  }
  const updatesIntegration = r.integrations?.updates;
  if (updatesIntegration !== undefined) {
    if (!updatesIntegration || typeof updatesIntegration !== 'object' || Array.isArray(updatesIntegration)) {
      throw new Error('fleet: "integrations.updates" must be an object');
    }
    if (updatesIntegration.enabled !== undefined && typeof updatesIntegration.enabled !== 'boolean') {
      throw new Error('fleet: "integrations.updates.enabled" must be a boolean');
    }
    if (updatesIntegration.feeds !== undefined) {
      if (!Array.isArray(updatesIntegration.feeds) || updatesIntegration.feeds.length > 100) {
        throw new Error('fleet: "integrations.updates.feeds" must be an array of at most 100 feeds');
      }
      const feedIds = new Set<string>();
      for (const feed of updatesIntegration.feeds) {
        let protocol = '';
        try {
          protocol = new URL((feed as { url?: unknown } | null)?.url as string).protocol;
        } catch {
          protocol = '';
        }
        if (!feed || typeof feed !== 'object' || (protocol !== 'https:' && protocol !== 'http:')) {
          throw new Error('fleet: each "integrations.updates.feeds" entry needs an http(s) "url"');
        }
        if (feed.id !== undefined && (typeof feed.id !== 'string' || !feed.id.trim() || feed.id.length > 64)) {
          throw new Error('fleet: "integrations.updates.feeds[].id" must be a non-empty string of at most 64 characters');
        }
        if (
          feed.topics !== undefined &&
          (!Array.isArray(feed.topics) || feed.topics.some((topic) => typeof topic !== 'string' || !topic.trim()))
        ) {
          throw new Error('fleet: "integrations.updates.feeds[].topics" must be an array of non-empty strings');
        }
        const feedId = (feed.id ?? feedLabel(feed.url)).trim();
        if (updatesIntegration.enabled !== false && feedIds.has(feedId)) {
          throw new Error(`fleet: "integrations.updates.feeds" has duplicate feed id "${feedId}"; give each feed a unique "id"`);
        }
        feedIds.add(feedId);
      }
    }
    const range = (name: 'pollMinutes' | 'retentionDays', min: number, max: number) => {
      const value = updatesIntegration[name];
      if (value !== undefined && (!Number.isInteger(value) || value < min || value > max)) {
        throw new Error(`fleet: "integrations.updates.${name}" must be an integer between ${min} and ${max}`);
      }
    };
    range('pollMinutes', 5, 1440);
    range('retentionDays', 1, 365);
    const minScore = updatesIntegration.minScore;
    if (minScore !== undefined && (typeof minScore !== 'number' || !(minScore >= 0 && minScore <= 1))) {
      throw new Error('fleet: "integrations.updates.minScore" must be a number between 0 and 1');
    }
    if (updatesIntegration.model !== undefined && (typeof updatesIntegration.model !== 'string' || !updatesIntegration.model.trim())) {
      throw new Error('fleet: "integrations.updates.model" must be a non-empty string');
    }
  }
  const sheafIntegration = r.integrations?.sheaf;
  if (
    sheafIntegration !== undefined &&
    (!sheafIntegration || typeof sheafIntegration !== 'object' || Array.isArray(sheafIntegration))
  ) {
    throw new Error('fleet: "integrations.sheaf" must be an object');
  }
  if (sheafIntegration?.enabled !== undefined && typeof sheafIntegration.enabled !== 'boolean') {
    throw new Error('fleet: "integrations.sheaf.enabled" must be a boolean');
  }
  if (
    sheafIntegration?.stalkDim !== undefined &&
    (!Number.isInteger(sheafIntegration.stalkDim) || sheafIntegration.stalkDim < 2 || sheafIntegration.stalkDim > 32)
  ) {
    throw new Error('fleet: "integrations.sheaf.stalkDim" must be an integer between 2 and 32');
  }
  if (
    sheafIntegration?.mapType !== undefined &&
    sheafIntegration.mapType !== 'bundle' &&
    sheafIntegration.mapType !== 'diag' &&
    sheafIntegration.mapType !== 'general'
  ) {
    throw new Error('fleet: "integrations.sheaf.mapType" must be "bundle", "diag", or "general"');
  }
  if (
    sheafIntegration?.orthMap !== undefined &&
    sheafIntegration.orthMap !== 'cayley' &&
    sheafIntegration.orthMap !== 'householder' &&
    sheafIntegration.orthMap !== 'euler'
  ) {
    throw new Error('fleet: "integrations.sheaf.orthMap" must be "cayley", "householder", or "euler"');
  }
  if (
    sheafIntegration?.scope !== undefined &&
    sheafIntegration.scope !== 'channel' &&
    sheafIntegration.scope !== 'guild'
  ) {
    throw new Error('fleet: "integrations.sheaf.scope" must be "channel" or "guild"');
  }
  if (
    sheafIntegration?.steps !== undefined &&
    (!Number.isInteger(sheafIntegration.steps) || sheafIntegration.steps < 1 || sheafIntegration.steps > 16)
  ) {
    throw new Error('fleet: "integrations.sheaf.steps" must be an integer between 1 and 16');
  }
  if (
    sheafIntegration?.maxNeighbors !== undefined &&
    (!Number.isInteger(sheafIntegration.maxNeighbors) || sheafIntegration.maxNeighbors < 1 || sheafIntegration.maxNeighbors > 16)
  ) {
    throw new Error('fleet: "integrations.sheaf.maxNeighbors" must be an integer between 1 and 16');
  }
  const keysIntegration = r.integrations?.keys;
  if (
    keysIntegration !== undefined &&
    (!keysIntegration || typeof keysIntegration !== 'object' || Array.isArray(keysIntegration))
  ) {
    throw new Error('fleet: "integrations.keys" must be an object');
  }
  if (
    keysIntegration?.allowedUsers !== undefined &&
    (!Array.isArray(keysIntegration.allowedUsers) ||
      keysIntegration.allowedUsers.some((id) => typeof id !== 'string' || !/^\d+$/.test(id)))
  ) {
    throw new Error('fleet: "integrations.keys.allowedUsers" must contain Discord user IDs (digits)');
  }
  if (
    keysIntegration?.clientId !== undefined &&
    (typeof keysIntegration.clientId !== 'string' || !/^\d+$/.test(keysIntegration.clientId))
  ) {
    throw new Error('fleet: "integrations.keys.clientId" must be a Discord application ID (digits)');
  }
  const walletIntegration = r.integrations?.wallet;
  if (
    walletIntegration !== undefined &&
    (!walletIntegration || typeof walletIntegration !== 'object' || Array.isArray(walletIntegration))
  ) {
    throw new Error('fleet: "integrations.wallet" must be an object');
  }
  if (
    walletIntegration?.allowedUsers !== undefined &&
    (!Array.isArray(walletIntegration.allowedUsers) ||
      walletIntegration.allowedUsers.some((id) => typeof id !== 'string' || !/^\d+$/.test(id)))
  ) {
    throw new Error('fleet: "integrations.wallet.allowedUsers" must contain Discord user IDs (digits)');
  }
  for (const key of ['maxPaymentUsd', 'maxDailyUsd'] as const) {
    const value = walletIntegration?.[key];
    if (value !== undefined && !(typeof value === 'number' && Number.isFinite(value) && value > 0)) {
      throw new Error(`fleet: "integrations.wallet.${key}" must be a positive number`);
    }
  }
  validateAutoInvest(walletIntegration?.autoinvest, walletIntegration?.maxPaymentUsd ?? 50);
  validateChains(walletIntegration?.chains);
  const hostIntegration = r.integrations?.host;
  if (
    hostIntegration !== undefined &&
    (!hostIntegration || typeof hostIntegration !== 'object' || Array.isArray(hostIntegration))
  ) {
    throw new Error('fleet: "integrations.host" must be an object');
  }
  if (
    hostIntegration !== undefined &&
    (!Array.isArray(hostIntegration.allowedUsers) ||
      hostIntegration.allowedUsers.some((id) => typeof id !== 'string' || !/^\d+$/.test(id)))
  ) {
    throw new Error('fleet: "integrations.host.allowedUsers" must contain Discord user IDs (digits)');
  }
  if (
    hostIntegration?.socket !== undefined &&
    (typeof hostIntegration.socket !== 'string' || !hostIntegration.socket.trim())
  ) {
    throw new Error('fleet: "integrations.host.socket" must be a non-empty string');
  }
  const hostPasskey = hostIntegration?.passkey;
  if (hostPasskey !== undefined && (!hostPasskey || typeof hostPasskey !== 'object' || Array.isArray(hostPasskey))) {
    throw new Error('fleet: "integrations.host.passkey" must be an object');
  }
  const hostOrigin = hostPasskey?.origin ?? 'https://apps.getwetware.xyz';
  let hostOriginUrl: URL;
  try {
    if (typeof hostOrigin !== 'string' || !hostOrigin.trim()) throw new Error('invalid origin');
    hostOriginUrl = new URL(hostOrigin.trim());
  } catch {
    throw new Error('fleet: "integrations.host.passkey.origin" must be an HTTPS origin');
  }
  if (hostOriginUrl.protocol !== 'https:' || hostOriginUrl.origin !== hostOrigin.trim()) {
    throw new Error('fleet: "integrations.host.passkey.origin" must be an HTTPS origin');
  }
  const hostRpId = hostPasskey?.rpId ?? 'apps.getwetware.xyz';
  const normalizedRpId = typeof hostRpId === 'string' ? hostRpId.trim().toLowerCase() : '';
  if (
    !/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(
      normalizedRpId,
    ) ||
    (hostOriginUrl.hostname !== normalizedRpId && !hostOriginUrl.hostname.endsWith(`.${normalizedRpId}`))
  ) {
    throw new Error('fleet: "integrations.host.passkey.rpId" must be the origin hostname or a parent domain');
  }
  const tasteIntegration = r.integrations?.taste;
  validateTaste(tasteIntegration);
  const improveIntegration = r.integrations?.improve;
  if (
    improveIntegration !== undefined &&
    (!improveIntegration || typeof improveIntegration !== 'object' || Array.isArray(improveIntegration))
  ) {
    throw new Error('fleet: "integrations.improve" must be an object');
  }
  if (
    improveIntegration?.enabled !== undefined &&
    typeof improveIntegration.enabled !== 'boolean'
  ) {
    throw new Error('fleet: "integrations.improve.enabled" must be a boolean');
  }
  if (
    improveIntegration?.defaultRepo !== undefined &&
    (typeof improveIntegration.defaultRepo !== 'string' || !isGitHubRepo(improveIntegration.defaultRepo))
  ) {
    throw new Error('fleet: "integrations.improve.defaultRepo" must be a GitHub owner/repo');
  }
  if (
    improveIntegration?.repos !== undefined &&
    (!Array.isArray(improveIntegration.repos) || improveIntegration.repos.some((repo) => !isGitHubRepo(repo)))
  ) {
    throw new Error('fleet: "integrations.improve.repos" must contain GitHub owner/repo values');
  }
  if (improveIntegration?.autoApply !== undefined && typeof improveIntegration.autoApply !== 'boolean') {
    throw new Error('fleet: "integrations.improve.autoApply" must be a boolean');
  }
  if (improveIntegration?.allowIncomplete !== undefined && typeof improveIntegration.allowIncomplete !== 'boolean') {
    throw new Error('fleet: "integrations.improve.allowIncomplete" must be a boolean');
  }
  if (
    improveIntegration?.lossThreshold !== undefined &&
    (typeof improveIntegration.lossThreshold !== 'number' ||
      !Number.isFinite(improveIntegration.lossThreshold) ||
      improveIntegration.lossThreshold < 0 ||
      improveIntegration.lossThreshold > 1)
  ) {
    throw new Error('fleet: "integrations.improve.lossThreshold" must be a number between 0 and 1');
  }
  const intervalMinutes = improveIntegration?.intervalMinutes;
  if (
    intervalMinutes !== undefined &&
    !(Number.isInteger(intervalMinutes) && intervalMinutes >= 1 && intervalMinutes <= 35_791)
  ) {
    throw new Error('fleet: "integrations.improve.intervalMinutes" must be an integer from 1 to 35791');
  }
  for (const key of ['maxRefinementRounds', 'velocityWindowTicks', 'stallTicks'] as const) {
    const value = improveIntegration?.[key];
    if (value !== undefined && !(Number.isInteger(value) && value > 0)) {
      throw new Error(`fleet: "integrations.improve.${key}" must be a positive integer`);
    }
  }
  for (const key of ['cooldownMinutes', 'maxPrsPerDay'] as const) {
    const value = improveIntegration?.[key];
    if (value !== undefined && !(Number.isInteger(value) && value >= 0)) {
      throw new Error(`fleet: "integrations.improve.${key}" must be a non-negative integer`);
    }
  }
  const velocityWindowTicks = improveIntegration?.velocityWindowTicks ?? 6;
  const stallTicks = improveIntegration?.stallTicks ?? 3;
  if (stallTicks < 2) {
    throw new Error('fleet: "integrations.improve.stallTicks" must be at least 2');
  }
  if (stallTicks > velocityWindowTicks) {
    throw new Error('fleet: "integrations.improve.stallTicks" must not exceed velocityWindowTicks');
  }
  for (const key of ['maxFiles', 'maxFileBytes'] as const) {
    const value = improveIntegration?.[key];
    if (value !== undefined && !(typeof value === 'number' && Number.isInteger(value) && value > 0)) {
      throw new Error(`fleet: "integrations.improve.${key}" must be a positive integer`);
    }
  }
  for (const key of ['researchModel', 'engineeringModel'] as const) {
    const value = improveIntegration?.[key];
    if (value !== undefined && (typeof value !== 'string' || !value.trim())) {
      throw new Error(`fleet: "integrations.improve.${key}" must be a non-empty string`);
    }
  }
  const recurseIntegration = r.integrations?.recurse;
  if (
    recurseIntegration !== undefined &&
    (!recurseIntegration || typeof recurseIntegration !== 'object' || Array.isArray(recurseIntegration))
  ) {
    throw new Error('fleet: "integrations.recurse" must be an object');
  }
  if (recurseIntegration?.enabled !== undefined && typeof recurseIntegration.enabled !== 'boolean') {
    throw new Error('fleet: "integrations.recurse.enabled" must be a boolean');
  }
  if (
    recurseIntegration?.source !== undefined &&
    !['antigravity', 'prime-intellect', 'agora'].includes(recurseIntegration.source)
  ) {
    throw new Error('fleet: "integrations.recurse.source" must be antigravity, prime-intellect, or agora');
  }
  for (const key of ['researchModel', 'engineeringModel'] as const) {
    const value = recurseIntegration?.[key];
    if (value !== undefined && (typeof value !== 'string' || !value.trim())) {
      throw new Error(`fleet: "integrations.recurse.${key}" must be a non-empty string`);
    }
  }
  const integrations = {
    specOwners: specOwners ?? [...DEFAULT_SPEC_OWNERS],
    ...(eventsChannelId !== undefined || linearUsers !== undefined
      ? {
          linear: {
            ...(eventsChannelId !== undefined ? { eventsChannelId } : {}),
            ...(linearUsers !== undefined ? { users: linearUsers } : {}),
          },
        }
      : {}),
    ...(githubEventsChannelId !== undefined || githubRepos !== undefined
      ? {
          github: {
            ...(githubEventsChannelId !== undefined ? { eventsChannelId: githubEventsChannelId } : {}),
            ...(githubRepos !== undefined ? { repos: githubRepos } : {}),
          },
        }
      : {}),
    ...(lumaIntegration !== undefined ? { luma: lumaIntegration } : {}),
    ...(ensembleIntegration !== undefined ? { ensemble: ensembleIntegration } : {}),
    ...(memoryIntegration !== undefined ? { memory: memoryIntegration } : {}),
    ...(sheafIntegration !== undefined ? { sheaf: sheafIntegration } : {}),
    ...(updatesIntegration !== undefined ? { updates: updatesIntegration } : {}),
    ...(walletIntegration !== undefined ? { wallet: walletIntegration } : {}),
    ...(hostIntegration !== undefined
      ? {
          host: {
            allowedUsers: [...hostIntegration.allowedUsers],
            socket: hostIntegration.socket?.trim() || '/run/disco-host/host.sock',
            passkey: { origin: hostOrigin.trim(), rpId: normalizedRpId },
          },
        }
      : {}),
    ...(keysIntegration !== undefined ? { keys: keysIntegration } : {}),
    ...(improveIntegration !== undefined ? { improve: improveIntegration } : {}),
    ...(tasteIntegration !== undefined ? { taste: tasteIntegration } : {}),
    ...(recurseIntegration !== undefined ? { recurse: recurseIntegration } : {}),
  };
  const validateHarness = (value: unknown) => {
    if (value !== undefined && !HARNESSES.includes(value as HarnessName)) {
      throw new Error(`fleet: invalid harness "${String(value)}"`);
    }
  };
  const validateEffort = (value: unknown, allowAuto = true) => {
    if (value !== undefined && !EFFORTS.includes(value as Effort) && !(allowAuto && value === 'auto')) {
      throw new Error(`fleet: invalid effort "${String(value)}"`);
    }
  };
  validateHarness(r.defaults?.harness);
  validateEffort(r.defaults?.effort);
  validateEffort(r.defaults?.maxEffort, false);
  validateProviderModels(r.defaults?.video?.producer, /^openrouter\//, 'video', false);
  for (const [provider, model] of Object.entries(r.defaults?.video ?? {})) {
    if (provider !== 'producer') validateProviderModels(model, /^(?:openrouter|kling|openart)\//, 'video');
  }
  const bots: BotConfig[] = inputBots.map((bot) => ({
    ...bot,
    role: bot.role ?? '',
    channels: bot.channels ?? [],
    models: normalizeModels(bot.models),
  }));
  const names = new Set<string>();
  for (const b of bots) {
    if (!b.name || !b.tokenEnv) throw new Error('fleet: every bot needs "name" and "tokenEnv"');
    if (names.has(b.name)) throw new Error(`fleet: duplicate bot "${b.name}"`);
    names.add(b.name);
    validateHarness(b.harness);
    validateEffort(b.effort);
    for (const channel of b.channels) {
      validateHarness(channel.harness);
      validateEffort(channel.effort);
    }
    const personaNames = new Set<string>();
    const displayNames = new Set<string>();
    for (const persona of b.personas ?? []) {
      if (!persona || typeof persona.name !== 'string' || !/^[a-z0-9-]{1,32}$/.test(persona.name)) {
        throw new Error(`fleet: invalid persona name "${String(persona?.name)}" for bot "${b.name}"`);
      }
      if (personaNames.has(persona.name)) throw new Error(`fleet: duplicate persona "${persona.name}" for bot "${b.name}"`);
      personaNames.add(persona.name);
      if (persona.displayName !== undefined && typeof persona.displayName !== 'string') {
        throw new Error(`fleet: invalid display name for persona "${persona.name}" on bot "${b.name}"`);
      }
      const displayName = persona.displayName ?? persona.name;
      if (displayNames.has(displayName)) {
        throw new Error(`fleet: duplicate persona display name "${displayName}" for bot "${b.name}"`);
      }
      displayNames.add(displayName);
      validateHarness(persona.harness);
      validateEffort(persona.effort);
    }
  }
  const configuredModels = normalizeModels(r.defaults?.models);
  return {
    bots,
    ...(r.pins === undefined ? {} : { pins: r.pins }),
    integrations,
    defaults: {
      model: r.defaults?.model ?? 'openrouter/prime-intellect/intellect-4',
      effort: r.defaults?.effort,
      maxEffort: r.defaults?.maxEffort ?? 'max',
      models: {
        conversation: configuredModels?.conversation ?? 'openrouter/~google/gemini-helium-latest',
        planning: configuredModels?.planning ?? 'openrouter/~google/gemini-neon-latest',
        engineering: configuredModels?.engineering ?? 'openrouter/~moonshotai/kimi-latest',
        simulation: configuredModels?.simulation ?? 'openrouter/~openai/gpt-astra-latest',
        representation: configuredModels?.representation ?? 'openrouter/~anthropic/claude-opus-latest',
      },
      fallbacks: {
        planning: 'openrouter/~x-ai/grok-latest',
        ...r.defaults?.fallbacks,
      },
      video: {
        producer: r.defaults?.video?.producer ?? 'openrouter/~anthropic/claude-opus-latest',
        photoreal: r.defaults?.video?.photoreal ?? ['openart/muse-video-2', 'openrouter/meta/muse-video-2'],
        pseudoreal: r.defaults?.video?.pseudoreal ?? ['openart/happywan', 'openrouter/alibaba/happywan'],
        anime: r.defaults?.video?.anime ?? ['openart/kling-4-5-preview', 'kling/kling-4.5-preview'],
      },
      specbases: r.defaults?.specbases ?? [],
      linearTeam: r.defaults?.linearTeam ?? null,
      harness: r.defaults?.harness,
    },
    concurrency: r.concurrency ?? 2,
  };
}

export function loadFleet(path: string): FleetConfig {
  return parseFleet(JSON.parse(readFileSync(path, 'utf8')));
}

function validatePins(value: unknown): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) throw new Error('fleet: "pins" must be an array');
  for (const [index, pin] of value.entries()) {
    const nonempty = (text: unknown) => typeof text === 'string' && text.trim().length > 0;
    if (
      !pin || typeof pin !== 'object' || Array.isArray(pin) ||
      !nonempty(pin.id) || !nonempty(pin.description) ||
      (pin.source !== 'human' && pin.source !== 'system') ||
      (pin.forbidSubstring !== undefined && !nonempty(pin.forbidSubstring)) ||
      (pin.forbidTool !== undefined && !nonempty(pin.forbidTool)) ||
      (pin.forbidSubstring === undefined && pin.forbidTool === undefined)
    ) {
      throw new Error(`fleet: invalid pin at "pins[${index}]"`);
    }
  }
}

function isGitHubLogin(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 39 && /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(value);
}

export function isGitHubRepo(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const parts = value.split('/');
  if (parts.length !== 2) return false;
  const [owner, repo] = parts;
  return Boolean(
    owner &&
      owner.length <= 39 &&
      /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(owner) &&
      repo &&
      repo !== '.' &&
      repo !== '..' &&
      repo.length <= 100 &&
      /^[A-Za-z0-9_.-]+$/.test(repo),
  );
}

function validateProviderModels(value: unknown, prefix: RegExp, kind: string, allowArray = true): void {
  if (value === undefined) return;
  if (!allowArray && Array.isArray(value)) throw new Error(`fleet: invalid ${kind} model "${String(value)}"`);
  const models = Array.isArray(value) ? value : [value];
  if (models.length === 0 || models.some((model) => typeof model !== 'string' || !prefix.test(model))) {
    throw new Error(`fleet: invalid ${kind} model "${String(value)}"`);
  }
}

export function loadRuntime(env: NodeJS.ProcessEnv = process.env): Runtime {
  const dataDir = env.DATA_DIR ?? './data';
  return {
    dataDir,
    waterPath: env.WATER_PATH?.trim() || '/opt/disco/vendor/water',
    githubToken: env.GITHUB_TOKEN,
    githubWebhookSecret: env.GITHUB_WEBHOOK_SECRET,
    linearApiKey: env.LINEAR_API_KEY,
    linearWebhookSecret: env.LINEAR_WEBHOOK_SECRET,
    lumaApiKey: env.LUMA_API_KEY,
    lumaCalendarId: env.LUMA_CALENDAR_ID?.trim() || undefined,
    lumaWebhookSecret: env.LUMA_WEBHOOK_SECRET,
    openrouterApiKey: env.OPENROUTER_API_KEY,
    alphaxivApiKey: env.ALPHAXIV_API_KEY,
    abliterationApiKey: env.ABLITERATION_API_KEY,
    abliterationModel: env.ABLITERATION_MODEL?.trim() || undefined,
    ledgerSigningKey: env.LEDGER_SIGNING_KEY,
    xBearerToken: env.X_BEARER_TOKEN,
    xOAuth2ClientId: env.X_OAUTH2_CLIENT_ID?.trim() || undefined,
    xOAuth2ClientSecret: env.X_OAUTH2_CLIENT_SECRET?.trim() || undefined,
    xOAuthTokenUrl: env.X_OAUTH_TOKEN_URL?.trim() || undefined,
    hookToken: env.HOOK_TOKEN,
    discordClientSecret: env.DISCORD_CLIENT_SECRET_DISCO?.trim() || undefined,
    rubricsIssue: env.RUBRICS_ISSUE ?? 'WET-198',
    klingApiKey: env.KLING_API_KEY,
    openartToken: env.OPENART_TOKEN,
    openartBin: env.OPENART_BIN || 'openart',
    openartHome: env.OPENART_HOME || join(dataDir, 'openart'),
    httpToken: env.HTTP_TOKEN,
    httpPort: env.HTTP_PORT ? Number(env.HTTP_PORT) : 8787,
    httpHost: env.HTTP_HOST || '127.0.0.1',
    appsUrl: env.APPS_URL?.replace(/\/+$/, '') || 'https://apps.getwetware.xyz',
    appsToken: env.APPS_PUBLISH_TOKEN,
    rustpadUrl: env.RUSTPAD_URL?.replace(/\/+$/, ''),
    boreServer: env.BORE_SERVER?.trim() || undefined,
    boreSecret: env.BORE_SECRET || undefined,
    sshxServer: env.SSHX_SERVER?.replace(/\/+$/, ''),
    sshHypervisorHost: env.SSH_HYPERVISOR_HOST?.trim() || undefined,
    sshHypervisorPort: env.SSH_HYPERVISOR_PORT ? Number(env.SSH_HYPERVISOR_PORT) : 2222,
    sshHypervisorKey: env.SSH_HYPERVISOR_KEY?.trim() || undefined,
    sshHypervisorKnownHosts: env.SSH_HYPERVISOR_KNOWN_HOSTS?.trim() || undefined,
    keystoreFile: env.KEYSTORE_FILE || join(dataDir, 'keystore.sealed'),
    openbao: openBaoConfigFromEnv(env),
    setupCodeFile: env.SETUP_CODE_FILE ?? join(dataDir, 'setup-code'),
    secretsFile: env.SECRETS_FILE ?? join(dataDir, 'secrets.env'),
    classifierModel: env.CLASSIFIER_MODEL,
    sandboxImage: env.PI_SANDBOX_IMAGE,
    frontendSandboxImage: env.FRONTEND_SANDBOX_IMAGE || env.PI_SANDBOX_IMAGE,
    piBin: env.PI_BIN ?? 'pi',
    agyBin: env.AGY_BIN ?? 'agy',
    agyBaseUrl: env.AGY_BASE_URL ?? 'https://openrouter.ai/api',
    sttModel: env.STT_MODEL ?? 'cohere/transcribe-2-nano',
    ttsModel: env.TTS_MODEL ?? 'elevenlabs/eleven-v3',
    ttsVoice: env.TTS_VOICE ?? 'Jessica',
    ttsUrl: env.TTS_URL?.replace(/\/+$/, ''),
    ttsKey: env.TTS_KEY,
    ttsUrlVoice: env.TTS_URL_VOICE ?? 'conversational_a',
    discoWalletEvmKey: env.DISCO_WALLET_EVM_KEY,
    discoWalletSolanaKey: env.DISCO_WALLET_SOLANA_KEY,
    walletConnectProjectId: env.WALLETCONNECT_PROJECT_ID?.trim() || undefined,
    walletConnectOrigin: env.WALLET_CONNECT_ORIGIN?.replace(/\/+$/, ''),
  };
}

function validateAutoInvest(config: unknown, maxPaymentUsd: number): void {
  if (config === undefined) return;
  const at = 'fleet: "integrations.wallet.autoinvest';
  const isObject = (value: unknown): value is Record<string, unknown> =>
    Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  if (!isObject(config)) throw new Error(`${at}" must be an object`);
  const within = (key: string, min: number, max: number) => {
    const value = config[key];
    if (value !== undefined && !(Number.isInteger(value) && (value as number) >= min && (value as number) <= max)) {
      throw new Error(`${at}.${key}" must be an integer between ${min} and ${max}`);
    }
  };
  within('maxHops', 1, 5);
  within('maxSlippageBps', 10, 500);
  within('maxPriceImpactBps', 1, 1000);
  if (config.channel !== undefined && !(typeof config.channel === 'string' && /^\d+$/.test(config.channel))) {
    throw new Error(`${at}.channel" must be a Discord channel ID (digits)`);
  }
  const payouts = config.payoutAddresses;
  if (
    payouts !== undefined &&
    !(Array.isArray(payouts) && payouts.length <= 10 && payouts.every((address) => typeof address === 'string' && /^0x[0-9a-fA-F]{40}$/.test(address)))
  ) {
    throw new Error(`${at}.payoutAddresses" must be a list of up to 10 EVM addresses`);
  }
  const chains = ['base', 'polygon', 'ethereum', 'bsc', 'solana'];
  if (config.rpcUrls !== undefined) {
    if (!isObject(config.rpcUrls)) throw new Error(`${at}.rpcUrls" must be an object`);
    for (const [chain, url] of Object.entries(config.rpcUrls)) {
      if (!chains.includes(chain) || typeof url !== 'string' || !/^https:\/\/\S+$/.test(url)) {
        throw new Error(`${at}.rpcUrls" must map ${chains.join(', ')} to https URLs`);
      }
    }
  }
  if (config.targets === undefined) return;
  if (!isObject(config.targets)) throw new Error(`${at}.targets" must be an object`);
  for (const [ticker, target] of Object.entries(config.targets)) {
    const here = `${at}.targets.${ticker}`;
    if (!/^[A-Z0-9]{1,12}$/.test(ticker) || ticker === 'USDC') {
      throw new Error(`${here}" must be an upper-case ticker other than USDC`);
    }
    if (!isObject(target) || typeof target.chain !== 'string' || !chains.includes(target.chain)) {
      throw new Error(`${here}.chain" must be one of ${chains.join(', ')}`);
    }
    const address = target.chain === 'solana' ? /^[1-9A-HJ-NP-Za-km-z]{32,44}$/ : /^0x[0-9a-fA-F]{40}$/;
    if (typeof target.address !== 'string' || !address.test(target.address)) {
      throw new Error(`${here}.address" must be a token address on ${target.chain}`);
    }
    if (!(Number.isInteger(target.decimals) && (target.decimals as number) >= 0 && (target.decimals as number) <= 36)) {
      throw new Error(`${here}.decimals" must be an integer between 0 and 36`);
    }
    if (target.auto === undefined) continue;
    const auto = target.auto;
    if (
      !isObject(auto) ||
      !(typeof auto.budgetUsd === 'number' && auto.budgetUsd > 0 && auto.budgetUsd <= maxPaymentUsd) ||
      !(typeof auto.everyHours === 'number' && auto.everyHours >= 1 && auto.everyHours <= 24 * 365)
    ) {
      throw new Error(`${here}.auto" needs budgetUsd (above 0, at most maxPaymentUsd) and everyHours (at least 1)`);
    }
  }
}

function validateTaste(taste: TasteConfig | undefined): void {
  if (taste === undefined) return;
  if (!taste || typeof taste !== 'object' || Array.isArray(taste)) {
    throw new Error('fleet: "integrations.taste" must be an object');
  }
  if (
    taste.critics !== undefined &&
    (!Array.isArray(taste.critics) || taste.critics.some((id) => typeof id !== 'string' || !/^\d+$/.test(id)))
  ) {
    throw new Error('fleet: "integrations.taste.critics" must contain Discord user IDs (digits)');
  }
  if (taste.options !== undefined) {
    if (!taste.options || typeof taste.options !== 'object' || Array.isArray(taste.options)) {
      throw new Error('fleet: "integrations.taste.options" must be an object');
    }
    for (const [medium, count] of Object.entries(taste.options)) {
      if (!['image', 'video', 'emote'].includes(medium) || (count !== 2 && count !== 4)) {
        throw new Error('fleet: "integrations.taste.options" must set image, video or emote to 2 or 4');
      }
    }
  }
  const { maxDailyRenders } = taste;
  if (maxDailyRenders !== undefined && (!Number.isInteger(maxDailyRenders) || maxDailyRenders < 1)) {
    throw new Error('fleet: "integrations.taste.maxDailyRenders" must be a positive integer');
  }
}
