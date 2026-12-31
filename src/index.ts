import { clipPage } from './apps/clip-page.js';
import { TasteService } from './taste/index.js';
import { createLimiter } from './taste/options.js';
import { createLabeller } from './taste/alpha.js';
import { TasteShadow } from './taste/shadow.js';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { WalletService } from './tools/wallet/index.js';
import { HostService, type HostRecord } from './host/service.js';
import { createWalletConnectClient } from './tools/wallet/walletconnect.js';
import type { Server } from 'node:http';
import { join, resolve } from 'node:path';
import { cleanEphemeralDirs, runHarness, stopThreadTerminals, withFallback } from './agent/harness.js';
import { removeThreadBoxes } from './agent/pi.js';
import { ephemeralFrontendResponse, isFrontend, saveSnapshot, withFrontendSandbox } from './apps/frontend.js';
import { publishPromptBook as publishPromptBookApp } from './apps/prompt-book.js';
import { appHash, publishApp, setChannelApp } from './apps/publish.js';
import { BotClient } from './discord/gateway.js';
import { formatGuildEmojisContext, parseEmoteDirectives } from './discord/emote.js';
import {
  executeDiscordDirectives,
  formatDiscordTurnContext,
  parseDiscordDirectives,
} from './discord/discord-directives.js';
import { compactReply, overflowsDiscord, replyPage } from './discord/compact.js';
import { createReplySummarizer } from './discord/reply-chain.js';
import {
  stepForTask,
  stepFromOutput,
  type Telemeter,
  type TelemetryStep,
  withThinkingReroll,
} from './discord/telemetry.js';
import { threadName } from './discord/thread-name.js';
import { delegate, type Envelope } from './envelope.js';
import { EnsembleManager, ensembleTurnContext } from './ensemble/rooms.js';
import { createWorkspaceProvider } from './ensemble/workspace.js';
import { MemoryService } from './memory/index.js';
import { loadFleet, loadRuntime } from './fleet/config.js';
import { compilePins } from './lattice/core.js';
import { ContextGate } from './fleet/worker.js';
import { GitHubReader } from './context/github.js';
import { ThreadSheafService } from './sheaf/index.js';
import { SheafStore } from './sheaf/store.js';
import { resolveFeeds, UpdateLoopService } from './updates/index.js';
import { UpdatesStore } from './updates/store.js';
import { KeySessions } from './http/activity-keys.js';
import { ActivityHostRateLimit } from './http/activity-host.js';
import { createHttpServer, type AnswerResult } from './http/server.js';
import { SETUP_KEYS } from './http/setup.js';
import { applyKeystore, privateKeyPath } from './keystore/store.js';
import { openBaoConfigFromEnv } from './keystore/openbao.js';
import { Queue, type Job } from './queue/queue.js';
import { parseDelegations } from './router/delegate.js';
import { route, type Route } from './router/rules.js';
import {
  check as analyzeCheck,
  confirm as analyzeConfirm,
  explain as analyzeExplain,
  type AnalyzeRunners,
} from './tools/analyze.js';
import {
  germinateNotebook,
  publishNotebook,
  type AnalyseInput,
  type AnalyseRunOptions,
  type PublishedNotebook,
} from './tools/analyse.js';
import { makeImages, stripMidjourneyFlags, type ImageInput } from './tools/image.js';
import { generateEmojis, type EmoteGenInput } from './tools/emote-gen.js';
import { GitHubBuilds, runGit, runGitBuffer } from './tools/build.js';
import { LinearClient } from './tools/linear.js';
import { LinearOps } from './tools/linear-ops.js';
import {
  executeLinearDirectives,
  formatLinearTurnContext,
  parseLinearDirectives,
} from './tools/linear-directives.js';
import { planLinearWrites } from './tools/linear-intent.js';
import { LumaApiError, LumaClient, LumaResolveError } from './tools/luma.js';
import { XClient } from './tools/x.js';
import { executeHostDirectives, formatHostTurnContext, parseHostDirectives } from './host/directives.js';
import { executeXDirectives, formatXTurnContext, parseXDirectives } from './tools/x-directives.js';
import { GitHubClient } from './tools/github.js';
import {
  executeGitHubDirectives,
  formatGitHubTurnContext,
  parseGitHubDirectives,
} from './tools/github-directives.js';
import {
  executeImproveDirectives,
  formatImproveTurnContext,
  parseImproveDirectives,
} from './tools/improve-directives.js';
import {
  formatEventsTurnContext,
  parseEventsDirectives,
  runEventsCommand,
  type EventsCommandInput,
} from './tools/events.js';
import { research, type ResearchOptions } from './tools/research.js';
import { investigate } from './tools/investigate.js';
import { RubricRegistry, resolveTarget, scoreRubric, type RubricResult } from './tools/rubrics.js';
import { makeVideo, makeVideos, type VideoInput } from './tools/video.js';
import { parseUrl } from './tools/parse-run.js';
import { RollStoryService, narrateRollFrame } from './tools/roll-story.js';
import { requestRollStagings, repairRollStagingPhysics } from './tools/roll-staging.js';
import { runWaterRoll, runWaterVocabulary, type WaterRollInput } from './tools/water-roll.js';
import { RecurseService } from './tools/recurse.js';
import {
  DEFAULT_RSI_ENGINEERING_MODEL,
  DEFAULT_RSI_RESEARCH_MODEL,
  ImproveService,
} from './tools/improve.js';
import { BackgroundRsiService } from './tools/background-rsi.js';

const keystore = await applyKeystore(process.env);
const rt = loadRuntime();
const fleet = loadFleet(process.env.FLEET_CONFIG ?? './fleet.json');
const rsiPins = compilePins(fleet.pins ?? []);
mkdirSync(rt.dataDir, { recursive: true });
cleanEphemeralDirs(rt.dataDir);
const queue = new Queue(join(rt.dataDir, 'disco.db'));
const walletService = new WalletService({
  dbPath: join(rt.dataDir, 'wallet.db'),
  allowedUsers: fleet.integrations?.wallet?.allowedUsers,
  payments: {
    evmKey: rt.discoWalletEvmKey,
    maxPaymentUsd: fleet.integrations?.wallet?.maxPaymentUsd,
    maxDailyUsd: fleet.integrations?.wallet?.maxDailyUsd,
    downloadDir: join(rt.dataDir, 'wallet-downloads'),
  },
  autoinvest: fleet.integrations?.wallet?.autoinvest,
  solanaKey: rt.discoWalletSolanaKey,
  chains: fleet.integrations?.wallet?.chains,
  createClient: createWalletConnectClient({
    projectId: rt.walletConnectProjectId,
    origin: rt.walletConnectOrigin ?? 'https://getwetware.xyz',
  }),
});
void walletService
  .restore()
  .catch((error) => log('wallet restore failed', { error: error instanceof Error ? error.message : String(error) }));
const workspaceProvider = createWorkspaceProvider({
  preferredBackend: fleet.integrations?.ensemble?.workspaceBackend,
  sshHypervisorHost: rt.sshHypervisorHost,
  sshHypervisorPort: rt.sshHypervisorPort,
  sshHypervisorKey: rt.sshHypervisorKey,
  sshHypervisorKnownHosts: rt.sshHypervisorKnownHosts,
  dockerImage: rt.sandboxImage,
});
const ensemble = new EnsembleManager({
  dbPath: join(rt.dataDir, 'ensemble.db'),
  config: fleet.integrations?.ensemble,
  publicBaseUrl: rt.appsUrl,
  rustpadUrl: rt.rustpadUrl,
  boreServer: rt.boreServer,
  boreSecret: rt.boreSecret,
  sshxServer: rt.sshxServer,
  workspaces: workspaceProvider,
});
const publishEnsembleSurface = rt.appsToken
  ? async (dir: string, roomId: string, channelId?: string) => {
      const hash = appHash(dir);
      if (!hash) throw new Error('ensemble surface missing index.html');
      const published = await publishApp(rt, `ensemble-${roomId}`, dir, hash);
      if (channelId && /^\d{17,20}$/.test(channelId)) {
        await setChannelApp(rt, channelId, published.id);
      }
      return { id: published.id, url: published.url };
    }
  : null;
const sheafService = new ThreadSheafService({
  store: new SheafStore(join(rt.dataDir, 'sheaf.db')),
  config: fleet.integrations?.sheaf,
  openrouterApiKey: rt.openrouterApiKey,
});
const memoryService =
  fleet.integrations?.memory?.enabled === false
    ? null
    : new MemoryService({
        dbPath: join(rt.dataDir, 'memory.db'),
        config: fleet.integrations?.memory,
        ...(rt.openrouterApiKey ? { openrouterApiKey: rt.openrouterApiKey } : {}),
        defaultModel:
          fleet.integrations?.memory?.model ??
          (fleet.defaults.models?.conversation ?? fleet.defaults.model).replace(/^openrouter\//, ''),
      });
const updatesConfig = fleet.integrations?.updates;
const updatesService =
  updatesConfig?.enabled === false
    ? null
    : new UpdateLoopService({
        store: new UpdatesStore(join(rt.dataDir, 'updates.db')),
        feeds: resolveFeeds(updatesConfig, fleet.integrations?.github?.repos),
        config: updatesConfig,
        ...(rt.openrouterApiKey ? { openrouterApiKey: rt.openrouterApiKey } : {}),
        model:
          updatesConfig?.model ??
          (fleet.defaults.models?.conversation ?? fleet.defaults.model).replace(/^openrouter\//, ''),
        log: (message, fields) => log(message, fields),
      });
const gate = new ContextGate(rt, fleet, fetch, sheafService, memoryService);
const linearClient = rt.linearApiKey ? new LinearClient(rt.linearApiKey) : null;
const githubClient = rt.githubToken ? new GitHubClient(rt.githubToken) : null;
const xClient =
  rt.xOAuth2ClientId && rt.xOAuth2ClientSecret
    ? new XClient({
        clientId: rt.xOAuth2ClientId,
        clientSecret: rt.xOAuth2ClientSecret,
        tokenUrl: rt.xOAuthTokenUrl,
      })
    : null;
const lumaConfig = fleet.integrations?.luma;
const lumaClient = rt.lumaApiKey
  ? new LumaClient(rt.lumaApiKey, {
      calendarId: lumaConfig?.calendarId ?? rt.lumaCalendarId,
      defaultTimezone: lumaConfig?.defaultTimezone,
    })
  : null;
const eventsModel = (fleet.defaults.models?.conversation ?? fleet.defaults.model).replace(/^openrouter\//, '');
const eventsRunner = lumaClient
  ? (input: EventsCommandInput) =>
      runEventsCommand(input, {
        luma: lumaClient,
        ...(rt.openrouterApiKey ? { openrouterApiKey: rt.openrouterApiKey, model: eventsModel } : {}),
        ...(rt.xBearerToken ? { xBearerToken: rt.xBearerToken } : {}),
      })
  : null;
const researchModel = fleet.defaults.models?.planning ?? fleet.defaults.model;
const researchRunner = rt.openrouterApiKey
  ? (subject: string, options?: ResearchOptions) =>
      research(subject, {
        apiKey: rt.openrouterApiKey!,
        model: researchModel,
        alphaxivApiKey: rt.alphaxivApiKey,
        parse: parseUrl,
      }, options)
  : null;
const investigateRunner = rt.abliterationApiKey
  ? (subject: string, options?: ResearchOptions) =>
      investigate(subject, {
        apiKey: rt.abliterationApiKey!,
        model: rt.abliterationModel ?? 'arlen-1',
        alphaxivApiKey: rt.alphaxivApiKey,
      }, options)
  : null;
const analyzeRunners: AnalyzeRunners | null = rt.openrouterApiKey
  ? {
      explain: (target) =>
        analyzeExplain(target, {
          apiKey: rt.openrouterApiKey!,
          model: fleet.defaults.models?.conversation ?? fleet.defaults.model,
          ...(rt.githubToken ? { githubToken: rt.githubToken } : {}),
          ...(rt.xBearerToken ? { xBearerToken: rt.xBearerToken } : {}),
          ...(linearClient ? { linear: linearClient } : {}),
          parse: parseUrl,
        }),
      check: (target) => {
        const workDir = join(rt.dataDir, 'tmp');
        mkdirSync(workDir, { recursive: true });
        return analyzeCheck(target, {
          apiKey: rt.openrouterApiKey!,
          model: fleet.defaults.models?.engineering ?? fleet.defaults.model,
          ...(rt.githubToken ? { githubToken: rt.githubToken } : {}),
          ...(linearClient ? { linear: linearClient } : {}),
          parse: parseUrl,
          workDir,
        });
      },
      confirm: (claim, options) =>
        analyzeConfirm(
          claim,
          {
            apiKey: rt.openrouterApiKey!,
            model: researchModel,
            ...(rt.alphaxivApiKey ? { alphaxivApiKey: rt.alphaxivApiKey } : {}),
            parse: parseUrl,
          },
          options,
        ),
    }
  : null;
const nameThreadRunner = rt.openrouterApiKey
  ? (subject: string) =>
      threadName(subject, {
        apiKey: rt.openrouterApiKey!,
        model: fleet.defaults.models?.conversation ?? fleet.defaults.model,
      })
  : null;
const replySummarizer = rt.openrouterApiKey
  ? createReplySummarizer({
      apiKey: rt.openrouterApiKey,
      model: fleet.defaults.models?.conversation ?? fleet.defaults.model,
    })
  : null;
const waterRollRunner = (input: WaterRollInput) => runWaterRoll(input, { waterPath: rt.waterPath });
const rollConversationModel = (fleet.defaults.models?.conversation ?? fleet.defaults.model).replace(
  /^openrouter\//,
  '',
);
const rollNarrator = rt.openrouterApiKey
  ? (events: Parameters<typeof narrateRollFrame>[0]) =>
      narrateRollFrame(events, {
        apiKey: rt.openrouterApiKey!,
        model: rollConversationModel,
      })
  : async () => {
      throw new Error('OPENROUTER_API_KEY is unavailable.');
    };
const rubricRegistry = linearClient
  ? new RubricRegistry({ linear: linearClient, issue: rt.rubricsIssue })
  : null;
const listRubrics = rubricRegistry ? () => rubricRegistry.list() : null;
const rubricRunner =
  rubricRegistry && linearClient && rt.openrouterApiKey
    ? async (name: string, input: string): Promise<RubricResult | null> => {
        const rubric = await rubricRegistry.get(name);
        if (!rubric) return null;
        const target = await resolveTarget(input, {
          githubToken: rt.githubToken,
          linear: linearClient,
          parse: parseUrl,
        });
        return scoreRubric(rubric, target, {
          apiKey: rt.openrouterApiKey!,
          model: fleet.defaults.models?.planning ?? fleet.defaults.model,
        });
      }
    : null;
const rubricAccess =
  rubricRunner && listRubrics
    ? { run: rubricRunner, list: listRubrics }
    : null;
const stop = new AbortController();
const threadRuns = new Map<string, Set<AbortController>>();
const stoppingDeletedThreads = new Set<string>();
let httpServer: Server | undefined;
const log = (msg: string, extra: object = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), msg, ...extra }));
let updateHostCard: ((record: HostRecord) => Promise<void>) | undefined;
if (fleet.integrations?.host && !rt.appsToken) {
  log('host commands disabled: APPS_PUBLISH_TOKEN is not set');
}
const hostService = fleet.integrations?.host && rt.appsToken
  ? new HostService(fleet.integrations.host.allowedUsers, {
      origin: fleet.integrations.host.passkey?.origin,
      rpId: fleet.integrations.host.passkey?.rpId,
      onFinished: (record) => updateHostCard?.(record),
      log: (event, fields) => log(event, fields),
    })
  : null;
const firstBotName = fleet.bots[0]!.name;
const linearOps = linearClient
  ? new LinearOps(linearClient, {
      users: fleet.integrations?.linear?.users,
      eventsChannelId: fleet.integrations?.linear?.eventsChannelId,
      notify: (channelId, content) => bots.get(firstBotName)!.notify(channelId, content),
      log: (msg, extra) => log(msg, extra),
    })
  : null;
const linearPlan = rt.openrouterApiKey
  ? (request: string, context: { today: string; requester: string }, validationText: string) =>
      planLinearWrites(request, {
        apiKey: rt.openrouterApiKey!,
        model: fleet.defaults.models?.conversation ?? fleet.defaults.model,
        today: context.today,
        requester: context.requester,
      }, validationText)
  : null;
const githubBuilds = new GitHubBuilds({
  runtime: rt,
  fleet,
  gate,
  git: runGit,
  gitBuffer: runGitBuffer,
  fetchFn: fetch,
  runAgent: (workPath, prompt, options) =>
    withFallback(
      (model) =>
        runHarness(
          {
            ...rt,
            githubToken: undefined,
            githubWebhookSecret: undefined,
            ledgerSigningKey: undefined,
            discoWalletEvmKey: undefined,
            discoWalletSolanaKey: undefined,
            sandboxImage: rt.frontendSandboxImage!,
          },
          options.harness,
          {
            workdir: options.workdir,
            workPath,
            session: options.session,
            model,
            effort: options.effort,
            prompt,
            signal: stop.signal,
          },
        ),
      options.model,
      options.fallback,
      stop.signal,
      (error) =>
        log('build model fallback', {
          task: 'engineering',
          from: options.model,
          to: options.fallback,
          error: error instanceof Error ? error.message : String(error),
        }),
    ),
  notify: (channelId, content) => bots.get(firstBotName)!.notify(channelId, content),
  log: (msg, extra) => log(msg, extra),
});
const rsiResearchModel = fleet.integrations?.improve?.researchModel ?? DEFAULT_RSI_RESEARCH_MODEL;
const rsiEngineeringModel = fleet.integrations?.improve?.engineeringModel ?? DEFAULT_RSI_ENGINEERING_MODEL;
const recurseResearchModel = fleet.integrations?.recurse?.researchModel ?? DEFAULT_RSI_RESEARCH_MODEL;
const recurseEngineeringModel = fleet.integrations?.recurse?.engineeringModel ?? DEFAULT_RSI_ENGINEERING_MODEL;
const notifyLinearNoticeboard =
  linearClient && fleet.defaults.linearTeam
    ? async (title: string, description: string) => {
        void linearClient
          .createIssue({
            teamKey: fleet.defaults.linearTeam!,
            title,
            description,
          })
          .catch((error) =>
            log('linear noticeboard failed', {
              error: error instanceof Error ? error.message : String(error),
            }),
          );
      }
    : undefined;
const recurseRunner =
  rt.openrouterApiKey && analyzeRunners
    ? new RecurseService({
        githubToken: rt.githubToken,
        apiKey: rt.openrouterApiKey,
        ledgerSigningKey: rt.ledgerSigningKey,
        researchModel: recurseResearchModel,
        pins: rsiPins,
        engineeringModel: recurseEngineeringModel,
        conversationModel: fleet.defaults.models?.conversation ?? fleet.defaults.model,
        alphaxivApiKey: rt.alphaxivApiKey,
        fetchFn: fetch,
        parse: parseUrl,
        builds: githubBuilds,
        check: analyzeRunners.check,
        ...(notifyLinearNoticeboard ? { notifyLinear: notifyLinearNoticeboard } : {}),
        log: (message, extra) => log(message, extra),
        ...(nameThreadRunner ? { nameThread: nameThreadRunner } : {}),
      })
    : null;
const improveRunner = new ImproveService({
  githubToken: rt.githubToken,
  apiKey: rt.openrouterApiKey,
  researchModel: rsiResearchModel,
  pins: rsiPins,
  engineeringModel: rsiEngineeringModel,
  conversationModel: fleet.defaults.models?.conversation ?? fleet.defaults.model,
  ...(fleet.integrations?.improve?.defaultRepo ? { defaultRepo: fleet.integrations.improve.defaultRepo } : {}),
  ...(fleet.integrations?.improve?.maxFiles ? { maxFiles: fleet.integrations.improve.maxFiles } : {}),
  ...(fleet.integrations?.improve?.maxFileBytes ? { maxFileBytes: fleet.integrations.improve.maxFileBytes } : {}),
  ...(fleet.integrations?.improve?.maxRefinementRounds
    ? { maxRefinementRounds: fleet.integrations.improve.maxRefinementRounds }
    : {}),
  fetchFn: fetch,
  builds: githubBuilds,
  ...(analyzeRunners ? { check: analyzeRunners.check } : {}),
  ...(notifyLinearNoticeboard ? { notifyLinear: notifyLinearNoticeboard } : {}),
  log: (msg, extra) => log(msg, extra),
});

const taste = new TasteService({
  dbPath: join(rt.dataDir, 'taste.db'),
  ...(fleet.integrations?.taste ? { config: fleet.integrations.taste } : {}),
});
const clipLimit = createLimiter(4);

const speech = rt.openrouterApiKey
  ? {
      apiKey: rt.openrouterApiKey,
      sttModel: rt.sttModel,
      ttsModel: rt.ttsModel,
      ttsVoice: rt.ttsVoice,
      ttsUrl: rt.ttsUrl,
      ttsKey: rt.ttsKey,
      ttsUrlVoice: rt.ttsUrlVoice,
  }
  : null;
const publishVideo = rt.appsToken
  ? async (bytes: Buffer) => {
      const appDir = join(rt.dataDir, 'tmp', `video-${randomUUID()}`);
      mkdirSync(appDir, { recursive: true });
      try {
        writeFileSync(
          join(appDir, 'index.html'),
          '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Disco video</title><style>body{margin:0;background:#111;color:#fff;min-height:100dvh;display:grid;place-items:center}video{width:100%;max-height:100dvh}</style></head><body><video controls playsinline src="./video.mp4"></video></body></html>',
        );
        writeFileSync(join(appDir, 'video.mp4'), bytes);
        const hash = appHash(appDir);
        if (!hash) throw new Error('video app is missing index.html');
        return await publishApp(rt, 'disco-video', appDir, hash);
      } finally {
        rmSync(appDir, { recursive: true, force: true });
      }
  }
  : null;
const publishReply = rt.appsToken
  ? async (text: string) => {
      const appDir = join(rt.dataDir, 'tmp', `reply-${randomUUID()}`);
      mkdirSync(appDir, { recursive: true });
      try {
        writeFileSync(join(appDir, 'index.html'), replyPage(text));
        const hash = appHash(appDir);
        if (!hash) throw new Error('reply app is missing index.html');
        return await publishApp(rt, 'disco-reply', appDir, hash);
      } finally {
        rmSync(appDir, { recursive: true, force: true });
      }
    }
  : null;
/** Clips go up one by one because a set can exceed the per-app size limit; the page plays them by path. */
const publishVideos = publishVideo
  ? async (clips: { label: string; bytes: Buffer }[]) => {
      const urls: string[] = [];
      for (const clip of clips) urls.push(new URL('video.mp4', (await publishVideo(clip.bytes)).url).pathname);
      const appDir = join(rt.dataDir, 'tmp', `videos-${randomUUID()}`);
      mkdirSync(appDir, { recursive: true });
      try {
        writeFileSync(join(appDir, 'index.html'), clipPage(clips.map((clip, index) => ({ label: clip.label, url: urls[index]! }))));
        const hash = appHash(appDir);
        if (!hash) throw new Error('video app is missing index.html');
        return await publishApp(rt, 'disco-videos', appDir, hash);
      } finally {
        rmSync(appDir, { recursive: true, force: true });
      }
    }
  : null;
const createPromptBook = rt.appsToken
  ? async (input: {
      bot: string;
      channelId: string;
      prompts: string[];
      style: 'photoreal' | 'pseudoreal' | 'anime';
      medium?: 'image' | 'video';
    }) => {
      const { book, token } = queue.createPromptBook(input);
      return publishPromptBookApp(rt, { id: book.id, token });
    }
  : null;
const videoRunner = rt.openrouterApiKey
  ? (input: VideoInput) =>
      makeVideo(input, {
        apiKey: rt.openrouterApiKey!,
        klingApiKey: rt.klingApiKey,
        models: fleet.defaults.video,
        openartBin: rt.openartBin,
        openartHome: rt.openartHome,
        openartToken: rt.openartToken,
      })
  : null;
const videosRunner = rt.openrouterApiKey
  ? (input: VideoInput) =>
      makeVideos(input, {
        apiKey: rt.openrouterApiKey!,
        klingApiKey: rt.klingApiKey,
        models: fleet.defaults.video,
        openartBin: rt.openartBin,
        openartHome: rt.openartHome,
        openartToken: rt.openartToken,
        signal: stop.signal,
        count: taste.count('video'),
        limit: clipLimit,
      })
  : null;
const imagesRunner = rt.openrouterApiKey
  ? (input: ImageInput) =>
      makeImages(input, {
        apiKey: rt.openrouterApiKey!,
        producerModel: fleet.defaults.video.producer,
        signal: stop.signal,
        count: taste.count('image'),
      })
  : null;
const analyseRunner: ((input: AnalyseInput, opts?: AnalyseRunOptions) => Promise<PublishedNotebook>) | null =
  rt.appsToken && rt.openrouterApiKey
    ? async (input, opts) => {
        const result = await germinateNotebook(input, {
          apiKey: rt.openrouterApiKey!,
          model: fleet.defaults.models?.engineering ?? fleet.defaults.model,
          fallbackModel: fleet.defaults.models?.conversation ?? 'openrouter/~google/gemini-helium-latest',
          ...(opts?.onProgress ? { onProgress: opts.onProgress } : {}),
          ...(rt.githubToken ? { githubToken: rt.githubToken } : {}),
          ...(linearClient ? { linear: linearClient } : {}),
          parse: parseUrl,
        });
        try {
          await opts?.onProgress?.('publishing');
        } catch {
          // Progress updates are best-effort.
        }
        return publishNotebook(rt, result.spec);
      }
    : null;

const generateEmoteRunner = rt.openrouterApiKey
  ? (input: EmoteGenInput) =>
      generateEmojis(input, {
        count: taste.count('emote'),
        apiKey: rt.openrouterApiKey!,
        tulipModel: rollConversationModel,
        signal: stop.signal,
      })
  : null;

const bots = new Map(
  fleet.bots.map((b) => {
    const rollStory = new RollStoryService({
      water: waterRollRunner,
      narrate: rollNarrator,
      ...(rt.openrouterApiKey
        ? {
            vocabulary: () => runWaterVocabulary({ waterPath: rt.waterPath }),
            stage: (
              concept: string,
              vocabulary: Parameters<typeof requestRollStagings>[1],
            ) =>
              requestRollStagings(concept, vocabulary, {
                apiKey: rt.openrouterApiKey!,
                model: rollConversationModel,
              }),
            repair: (
              concept: string,
              staging: Parameters<typeof repairRollStagingPhysics>[1],
              physics: string,
              error: string,
              unread: string[],
              vocabulary: Parameters<typeof repairRollStagingPhysics>[5],
              stagings: Parameters<typeof repairRollStagingPhysics>[6],
            ) =>
              repairRollStagingPhysics(concept, staging, physics, error, unread, vocabulary, stagings, {
                apiKey: rt.openrouterApiKey!,
                model: rollConversationModel,
              }),
            stagingModel: rollConversationModel,
          }
        : {}),
    });
    const bot = new BotClient(
      b,
      (e, mentioned) => {
        if (!route(e, fleet, mentioned)) return;
        if (queue.enqueue(e)) pump();
      },
      speech,
      (err) => log('voice error', { bot: b.name, error: err instanceof Error ? err.message : String(err) }),
      rt.appsUrl,
      videosRunner,
      imagesRunner,
      publishVideos,
      (channelId, appId) => setChannelApp(rt, channelId, appId),
      linearClient
        ? {
            client: linearClient,
            teamKey: fleet.defaults.linearTeam,
            ...(linearOps ? { ops: linearOps } : {}),
            ...(linearPlan ? { plan: linearPlan } : {}),
          }
        : null,
      githubBuilds,
      researchRunner,
      b.name === firstBotName ? rubricAccess : null,
      analyzeRunners,
      nameThreadRunner,
      b.name === firstBotName,
      parseUrl,
      rollStory,
      queue,
      (e) => route(e, fleet, false) !== null,
      createPromptBook,
      analyseRunner,
      walletService,
      replySummarizer,
      memoryService,
      lumaClient,
      generateEmoteRunner,
      updatesService,
      investigateRunner,
      eventsRunner,
      taste,
      hostService,
    );
    bot.onThreadDeleted((id) => void stopDeletedThread(id));
    return [b.name, bot] as const;
  }),
);
if (hostService) {
  updateHostCard = async (record) => {
    for (const [botName, bot] of bots) {
      try {
        if (await bot.editHostRequest(record)) return;
      } catch (error) {
        log('host card update failed', {
          bot: botName,
          requestId: record.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  };
}
const rsiGitHub = rt.githubToken ? new GitHubReader(rt.githubToken) : null;
const backgroundRsi = new BackgroundRsiService({
  improve: improveRunner,
  recurse: recurseRunner,
  openImproveThread: (channelId, name, header, spec, mlir) =>
    bots.get(firstBotName)!.startImproveThread(channelId, name, header, spec, mlir),
  openRecurseThread: (channelId, name, header, spec) =>
    bots.get(firstBotName)!.startRecurseThread(channelId, name, header, spec),
  channelId: fleet.integrations?.github?.eventsChannelId,
  botName: firstBotName,
  dbPath: join(rt.dataDir, 'rsi.db'),
  ...(rsiGitHub ? { checkPrOutcome: (prUrl: string) => rsiGitHub.checkPrOutcome(prUrl) } : {}),
  config: {
    enabled: fleet.integrations?.improve?.enabled ?? true,
    repos: fleet.integrations?.improve?.repos,
    intervalMinutes: fleet.integrations?.improve?.intervalMinutes,
    autoApply: fleet.integrations?.improve?.autoApply,
    allowIncomplete: fleet.integrations?.improve?.allowIncomplete,
    lossThreshold: fleet.integrations?.improve?.lossThreshold,
    maxRefinementRounds: fleet.integrations?.improve?.maxRefinementRounds,
    velocityWindowTicks: fleet.integrations?.improve?.velocityWindowTicks,
    stallTicks: fleet.integrations?.improve?.stallTicks,
    cooldownMinutes: fleet.integrations?.improve?.cooldownMinutes,
    maxPrsPerDay: fleet.integrations?.improve?.maxPrsPerDay,
    recurse: fleet.integrations?.recurse,
  },
  log: (message, extra) => log(message, extra),
});
if (fleet.integrations?.improve?.enabled !== false) backgroundRsi.start();

async function deliverText(
  job: Job,
  text: string,
  from: number,
  onSent: (n: number) => void,
  telemeter?: Telemeter,
): Promise<void> {
  const e = job.envelope;
  const bot = bots.get(e.bot)!;
  const persona = e.persona === undefined ? undefined : bot.bot.personas?.find((p) => p.name === e.persona);
  if (persona) {
    if (telemeter) await telemeter.clear();
    await bot.deliverAs(persona, e.channelId, e.threadId, job.rowid, text, from, onSent);
  } else {
    await bot.deliver(e.threadId ?? e.channelId, job.rowid, text, from, onSent, undefined, telemeter);
  }
}

async function deliver(job: Job, text: string, from: number, telemeter?: Telemeter): Promise<void> {
  await deliverText(job, text, from, (n) => queue.markSent(job.rowid, n), telemeter);
  queue.done(job.rowid);
  const e = job.envelope;
  if (!e.ephemeral && !e.privateThread && !e.voice && e.guildId) {
    void sheafService.updateThread(e, text).catch((err) => {
      log('sheaf update failed', {
        thread: e.threadId ?? e.channelId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }
}

async function answer(
  e: Envelope,
  r: Route,
  opts: { delegate?: boolean; onStatus?: (step: TelemetryStep) => void; signal?: AbortSignal } = {},
): Promise<AnswerResult> {
  if (!opts.onStatus) return answerInner(e, r, opts);
  const reroll = withThinkingReroll(opts.onStatus);
  try {
    return await answerInner(e, r, { ...opts, onStatus: reroll.onStatus });
  } finally {
    reroll.stop();
  }
}

async function answerInner(
  e: Envelope,
  r: Route,
  opts: { delegate?: boolean; onStatus?: (step: TelemetryStep) => void; signal?: AbortSignal } = {},
): Promise<AnswerResult> {
  log('task model selected', { bot: r.bot.name, session: r.session, task: r.task, model: r.model, effort: r.effort });
  const emit = (step: TelemetryStep) => opts.onStatus?.(step);
  const onActivity = opts.onStatus
    ? (chunk: string) => {
        const next = stepFromOutput(chunk);
        if (next) opts.onStatus?.(next);
      }
    : undefined;
  emit({ emoji: '📖', verb: 'Reading' });
  const emojiBot = bots.get(e.bot);
  const emoteContext =
    e.guildId && emojiBot
      ? await emojiBot
          .listGuildEmojis(e.guildId)
          .then((emojis) => [formatGuildEmojisContext(emojis)])
          .catch(() => [])
      : [];
  if (e.ephemeral) {
    const frontendResponse = ephemeralFrontendResponse(r.task);
    if (frontendResponse) return { text: frontendResponse };
    const prompt = await gate.prompt(e, r, {
      delegate: false,
      ...(emoteContext.length ? { turnContext: emoteContext } : {}),
    });
    emit(stepForTask(r.task));
    const text = await withFallback(
      (model) =>
        runHarness(rt, r.harness, {
          workdir: r.workdir,
          session: r.session,
          model,
          effort: r.effort,
          prompt,
          signal: opts.signal ?? stop.signal,
          ephemeral: true,
          ...(r.task === 'engineering' ? { terminal: true } : {}),
          onActivity,
        }),
      r.model,
      r.fallback,
      opts.signal ?? stop.signal,
      () => {
        emit({ emoji: '⚡', verb: 'Retrying' });
        log('model fallback', {
          bot: r.bot.name,
          session: r.session,
          task: r.task,
          from: r.model,
          to: r.fallback,
        });
      },
    );
    return { text };
  }
  const activeRoom = e.ensembleRoomId
    ? ensemble.get(e.ensembleRoomId)
    : ensemble.findByChannel(e.parentChannelId, e.threadId);
  let padText: string | undefined;
  if (activeRoom && activeRoom.status === 'active') {
    if (e.persona) ensemble.attach(activeRoom.id, e.persona);
    if (ensemble.hasRustpad()) {
      try {
        padText = (await ensemble.readPad(activeRoom.id)).text;
      } catch (error) {
        log('ensemble pad read failed', {
          room: activeRoom.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  const roomContext = activeRoom && activeRoom.status === 'active' ? [ensembleTurnContext(activeRoom, padText)] : [];
  const eventsContext =
    eventsRunner && lumaClient && !e.ephemeral ? [formatEventsTurnContext(lumaClient.defaultTimezone)] : [];
  const linearContext =
    linearOps && !e.ephemeral && e.userId !== 'http' ? [formatLinearTurnContext(fleet.defaults.linearTeam)] : [];
  const xContext = xClient && !e.ephemeral && e.userId !== 'http' ? [formatXTurnContext()] : [];
  const githubContext =
    githubClient && !e.ephemeral && e.userId !== 'http'
      ? [formatGitHubTurnContext(fleet.integrations?.github?.repos)]
      : [];
  const discordContext =
    e.guildId && !e.ephemeral && e.userId !== 'http'
      ? [
          formatDiscordTurnContext({
            guildId: e.guildId,
            channelId: e.channelId,
            messageId: e.messageId,
            ...(e.threadId ? { threadId: e.threadId } : {}),
          }),
        ]
      : [];
  const improveContext =
    rt.openrouterApiKey && !e.ephemeral && e.userId !== 'http' && !isFrontend(r.task)
      ? [
          formatImproveTurnContext({
            defaultRepo: fleet.integrations?.improve?.defaultRepo,
            repos: fleet.integrations?.improve?.repos,
          }),
        ]
      : [];
  const hostContext = hostAllowed(e) ? [formatHostTurnContext()] : [];
  if (isFrontend(r.task)) {
    const frontendResult = await withFrontendSandbox(rt, r.workdir, async ({ workPath, appDir }) => {
      let beforeHash: string | null = null;
      try {
        beforeHash = appHash(appDir);
      } catch (error) {
        log('app hash failed', { workdir: r.workdir, error: error instanceof Error ? error.message : String(error) });
      }
      const prompt = await gate.prompt(e, r, {
        delegate: opts.delegate,
        turnContext: [
          'This turn runs in a temporary sandbox. Only ./public-app/ is kept for the next turn; everything else is discarded.',
          ...roomContext,
          ...emoteContext,
          ...eventsContext,
          ...linearContext,
          ...xContext,
          ...githubContext,
          ...discordContext,
        ],
      });
      emit(stepForTask(r.task));
      const text = await withFallback(
        (model) =>
          runHarness({ ...rt, sandboxImage: rt.frontendSandboxImage! }, r.harness, {
            workdir: r.workdir,
            workPath,
            session: r.session,
            model,
            effort: r.effort,
            prompt,
            signal: opts.signal ?? stop.signal,
            onActivity,
          }),
        r.model,
        r.fallback,
        opts.signal ?? stop.signal,
        (error) => {
          emit({ emoji: '⚡', verb: 'Retrying' });
          log('model fallback', {
            bot: r.bot.name,
            session: r.session,
            task: r.task,
            from: r.model,
            to: r.fallback,
            error: error instanceof Error ? error.message : String(error),
          });
        },
      );
      let afterHash: string | null = null;
      try {
        afterHash = appHash(appDir);
      } catch (error) {
        log('app hash failed', { workdir: r.workdir, error: error instanceof Error ? error.message : String(error) });
      }
      if (afterHash !== null && afterHash !== beforeHash) {
        try {
          saveSnapshot(rt, r.workdir, appDir);
        } catch (error) {
          log('app snapshot failed', {
            workdir: r.workdir,
            error: error instanceof Error ? error.message : String(error),
          });
          return { text };
        }
        if (rt.appsToken) {
          try {
            emit({ emoji: '📦', verb: 'Publishing' });
            const published = await publishApp(rt, r.workdir, appDir, afterHash);
            return { text, app: { id: published.id, url: published.url } };
          } catch (error) {
            log('app publish failed', { workdir: r.workdir, error: error instanceof Error ? error.message : String(error) });
          }
        }
      }
      return { text };
    });
    if (frontendResult === null) {
      log('frontend sandbox missing', { bot: r.bot.name, session: r.session, task: r.task });
      return {
        text: 'Frontend generation is disabled: it only runs inside the sandbox, and no sandbox image is configured.',
      };
    }
    return frontendResult;
  }

  const appDir = join(rt.dataDir, 'work', r.workdir, 'public-app');
  let beforeHash: string | null = null;
  if (rt.appsToken) {
    try {
      beforeHash = appHash(appDir);
    } catch (error) {
      log('app hash failed', { workdir: r.workdir, error: error instanceof Error ? error.message : String(error) });
    }
  }
  const turnContext = [
    ...roomContext,
    ...emoteContext,
    ...eventsContext,
    ...linearContext,
    ...xContext,
    ...githubContext,
    ...discordContext,
    ...improveContext,
    ...hostContext,
  ];
  const prompt = await gate.prompt(e, r, {
    delegate: opts.delegate,
    ...(turnContext.length ? { turnContext } : {}),
  });
  emit(stepForTask(r.task));
  const text = await withFallback(
    (model) =>
      runHarness(rt, r.harness, {
        workdir: r.workdir,
        session: r.session,
        model,
        effort: r.effort,
        prompt,
        signal: opts.signal ?? stop.signal,
        ...(r.task === 'engineering' ? { terminal: true } : {}),
        onActivity,
      }),
    r.model,
    r.fallback,
    opts.signal ?? stop.signal,
    (error) => {
      emit({ emoji: '⚡', verb: 'Retrying' });
      log('model fallback', {
        bot: r.bot.name,
        session: r.session,
        task: r.task,
        from: r.model,
        to: r.fallback,
        error: error instanceof Error ? error.message : String(error),
      });
    },
  );
  if (rt.appsToken) {
    try {
      const afterHash = appHash(appDir);
      if (afterHash !== null && afterHash !== beforeHash) {
        emit({ emoji: '📦', verb: 'Publishing' });
        const published = await publishApp(rt, r.workdir, appDir, afterHash);
        return { text, app: { id: published.id, url: published.url } };
      }
    } catch (error) {
      log('app publish failed', { workdir: r.workdir, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { text };
}

async function applyLinearDirectives(
  text: string,
  e: Envelope,
): Promise<{ visible: string; outputs: string[] }> {
  if (!linearOps || e.ephemeral || e.userId === 'http') return { visible: text, outputs: [] };
  const parsed = parseLinearDirectives(text);
  if (parsed.malformed > 0) {
    log('linear directive malformed', { bot: e.bot, count: parsed.malformed });
  }
  if (parsed.directives.length === 0) return { visible: parsed.visible, outputs: [] };
  const actor = { name: e.userName, discordId: e.userId };
  const outputs = await executeLinearDirectives(linearOps, actor, parsed.directives, {
    defaultTeamKey: fleet.defaults.linearTeam,
    log: (msg, extra) => log(msg, { bot: e.bot, ...extra }),
  });
  return { visible: parsed.visible, outputs };
}

async function applyXDirectives(
  text: string,
  e: Envelope,
  signal?: AbortSignal,
): Promise<{ visible: string; outputs: string[] }> {
  if (!xClient || e.ephemeral || e.userId === 'http') return { visible: text, outputs: [] };
  const parsed = parseXDirectives(text);
  if (parsed.malformed > 0) {
    log('x directive malformed', { bot: e.bot, count: parsed.malformed });
  }
  if (parsed.directives.length === 0) return { visible: parsed.visible, outputs: [] };
  const outputs = await executeXDirectives(xClient, parsed.directives, {
    log: (msg, extra) => log(msg, { bot: e.bot, ...extra }),
    signal,
  });
  return { visible: parsed.visible, outputs };
}

async function applyGitHubDirectives(
  text: string,
  e: Envelope,
): Promise<{ visible: string; outputs: string[] }> {
  if (!githubClient || e.ephemeral || e.userId === 'http') return { visible: text, outputs: [] };
  const parsed = parseGitHubDirectives(text);
  if (parsed.malformed > 0) {
    log('github directive malformed', { bot: e.bot, count: parsed.malformed });
  }
  if (parsed.directives.length === 0) return { visible: parsed.visible, outputs: [] };
  const outputs = await executeGitHubDirectives(githubClient, parsed.directives, {
    log: (msg, extra) => log(msg, { bot: e.bot, ...extra }),
  });
  return { visible: parsed.visible, outputs };
}

async function applyDiscordDirectives(
  text: string,
  e: Envelope,
  bot: BotClient,
): Promise<{ visible: string; outputs: string[] }> {
  if (!e.guildId || e.ephemeral || e.userId === 'http') return { visible: text, outputs: [] };
  const parsed = parseDiscordDirectives(text);
  if (parsed.malformed > 0) {
    log('discord directive malformed', { bot: e.bot, count: parsed.malformed });
  }
  if (parsed.directives.length === 0) return { visible: parsed.visible, outputs: [] };
  const outputs = await executeDiscordDirectives(bot, parsed.directives, {
    guildId: e.guildId,
    userId: e.userId,
    channelId: e.threadId ?? e.channelId,
  });
  return { visible: parsed.visible, outputs };
}

async function applyImproveDirectives(
  text: string,
  e: Envelope,
  bot: BotClient,
): Promise<{ visible: string; outputs: string[] }> {
  if (!rt.openrouterApiKey || e.ephemeral || e.userId === 'http') return { visible: text, outputs: [] };
  const parsed = parseImproveDirectives(text);
  if (parsed.malformed > 0) {
    log('improve directive malformed', { bot: e.bot, count: parsed.malformed });
  }
  if (parsed.directives.length === 0) return { visible: parsed.visible, outputs: [] };
  const outputs = await executeImproveDirectives(improveRunner, parsed.directives, {
    envelope: e,
    username: e.userName,
    channelId: e.channelId,
    rsi: backgroundRsi,
    openThread: (name, header, spec, mlir) =>
      bots.get(firstBotName)!.startImproveThread(e.channelId, name, header, spec, mlir),
    log: (msg, extra) => log(msg, { bot: e.bot, ...extra }),
  });
  return { visible: parsed.visible, outputs };
}

function hostAllowed(e: Envelope): boolean {
  return Boolean(hostService && e.guildId && !e.ephemeral && e.userId !== 'http' && hostService.isAllowed(e.userId));
}

async function applyHostDirectives(text: string, e: Envelope): Promise<{ visible: string; outputs: string[] }> {
  if (!hostService) return { visible: text, outputs: [] };
  const parsed = parseHostDirectives(text);
  if (!hostAllowed(e)) return { visible: parsed.visible, outputs: [] };
  if (parsed.malformed > 0) log('host directive malformed', { bot: e.bot, count: parsed.malformed });
  const outputs = await executeHostDirectives(
    {
      request: (channelId, command, keys) => bots.get(firstBotName)!.requestHost(channelId, command, keys),
      status: (id) => {
        const record = hostService.get(id);
        return record?.channelId === (e.threadId ?? e.channelId) ? record : undefined;
      },
    },
    parsed.directives,
    { channelId: e.threadId ?? e.channelId, log: (msg, extra) => log(msg, { bot: e.bot, ...extra }) },
  );
  return { visible: parsed.visible, outputs };
}

async function stopDeletedThreadAgents(threadId: string): Promise<number> {
  if (rt.sandboxImage) return (await removeThreadBoxes(threadId)).length;
  await stopThreadTerminals(resolve(rt.dataDir, 'sessions'), threadId);
  return 0;
}

async function run(job: Job): Promise<void> {
  const e = job.envelope;
  const threadStop = new AbortController();
  const signal = AbortSignal.any([stop.signal, threadStop.signal]);
  if (e.threadId) {
    let runs = threadRuns.get(e.threadId);
    if (!runs) {
      runs = new Set();
      threadRuns.set(e.threadId, runs);
    }
    runs.add(threadStop);
  }
  const bot = bots.get(e.bot)!;
  // Ingress already decided to answer; here the route only resolves bindings.
  const r = route(e, fleet, true)!;
  const targetChannel = e.threadId ?? e.channelId;
  const typing = setInterval(() => void bot.typing(targetChannel).catch(() => {}), 8000);
  void bot.typing(targetChannel).catch(() => {});
  const telemeter = bot.createTelemeter(targetChannel, e.messageId);
  void telemeter.start({ emoji: '📖', verb: 'Reading' });
  const failDeletedThreadRun = async () => {
    queue.fail(job.rowid, 'thread deleted');
    log('job stopped: thread deleted', { id: e.id, threadId: e.threadId });
    if (!e.threadId) return;
    try {
      await stopDeletedThreadAgents(e.threadId);
    } catch (error) {
      log('thread deletion cleanup failed', {
        threadId: e.threadId,
        step: 'terminals',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
  try {
    const result = await answer(e, r, {
      delegate: !e.ephemeral,
      signal,
      onStatus: (step) => telemeter.update(step),
    });
    if (threadStop.signal.aborted) {
      await failDeletedThreadRun();
      return;
    }
    const parsed = !e.ephemeral && e.persona === undefined && r.bot.personas?.length
      ? parseDelegations(result.text, r.bot.personas)
      : { visible: result.text, delegations: [] };
    const emoted = parseEmoteDirectives(parsed.visible);
    const eventsParsed =
      eventsRunner && !e.ephemeral
        ? parseEventsDirectives(emoted.visible)
        : { visible: emoted.visible, directives: [] };
    const eventOutputs: string[] = [];
    if (eventsRunner && eventsParsed.directives.length > 0) {
      for (const directive of eventsParsed.directives) {
        try {
          const eventRes = await eventsRunner({
            ...directive,
            allowAutoRetrieve: true,
            scrape: true,
            allowWrites: !e.ephemeral,
            requester: e.userName,
          });
          if (eventRes.ephemeral) {
            eventOutputs.push('Private event/guest details can only be viewed ephemerally via `/events`.');
          } else if (eventRes.output.trim()) {
            eventOutputs.push(eventRes.output.trim());
          }
        } catch (error) {
          const msg =
            error instanceof LumaResolveError || error instanceof LumaApiError
              ? error.message
              : 'Luma event request failed.';
          log('events directive failed', {
            bot: e.bot,
            error: error instanceof Error ? error.message : String(error),
          });
          eventOutputs.push(`Luma error: ${msg}`);
        }
      }
    }
    const linearApplied = await applyLinearDirectives(eventsParsed.visible, e);
    const xApplied = await applyXDirectives(linearApplied.visible, e, signal);
    const githubApplied = await applyGitHubDirectives(xApplied.visible, e);
    const discordApplied = await applyDiscordDirectives(githubApplied.visible, e, bot);
    const improveApplied = !isFrontend(r.task)
      ? await applyImproveDirectives(discordApplied.visible, e, bot)
      : { visible: discordApplied.visible, outputs: [] };
    const hostApplied = await applyHostDirectives(improveApplied.visible, e);
    const visible = [
      hostApplied.visible,
      ...eventOutputs,
      ...linearApplied.outputs,
      ...xApplied.outputs,
      ...githubApplied.outputs,
      ...discordApplied.outputs,
      ...improveApplied.outputs,
      ...hostApplied.outputs,
    ]
      .filter(Boolean)
      .join('\n\n');
    let text = !e.ephemeral && result.app ? `${visible}\n\nApp: ${result.app.url}` : visible;
    let replyApp: { id: string; url: string } | null = null;
    if (
      publishReply &&
      e.guildId &&
      !e.ephemeral &&
      !e.voice &&
      !e.privateThread &&
      e.userId !== 'http' &&
      overflowsDiscord(text)
    ) {
      try {
        if (!(await bot.isPublicChannel(e.guildId, e.threadId ?? e.channelId))) throw new Error('channel is not public');
        replyApp = await publishReply(text);
        text = compactReply(text, replyApp.url);
      } catch (error) {
        log('reply compaction failed', { bot: e.bot, error: error instanceof Error ? error.message : String(error) });
      }
    }
    queue.setResponse(job.rowid, text);
    clearInterval(typing);
    if (e.voice && visible) void bot.say(e.channelId, visible, e.ephemeral);
    let appliedDirectives = 0;
    if (emoted.directives.length && e.messageId) {
      for (const directive of emoted.directives) {
        try {
          if (directive.kind === 'react') {
            await bot.reactToMessage(e.channelId, e.messageId, directive.emoji);
          } else {
            await bot.unreactFromMessage(e.channelId, e.messageId, directive.emoji);
          }
          appliedDirectives += 1;
        } catch (error) {
          log('emote directive failed', {
            bot: e.bot,
            kind: directive.kind,
            emoji: directive.emoji,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
    if (text.trim() || emoted.directives.length === 0) {
      await deliver(job, text, 0, telemeter);
    } else if (appliedDirectives > 0) {
      await telemeter.clear();
      queue.done(job.rowid);
    } else {
      const fallback = 'Could not apply the requested emoji reaction to this message.';
      queue.setResponse(job.rowid, fallback);
      await deliver(job, fallback, 0, telemeter);
    }
    if (memoryService && !e.ephemeral) {
      void memoryService
        .ingestTurn({
          userId: e.userId,
          channelId: e.channelId,
          turnId: e.id,
          userName: e.userName,
          userText: e.text,
          assistantText: visible,
          ephemeral: e.ephemeral,
        })
        .catch((error) => {
          log('memory ingest failed', {
            id: e.id,
            error: error instanceof Error ? error.message : String(error),
          });
        });
    }
    let activeRoom = e.ephemeral
      ? null
      : (e.ensembleRoomId ? ensemble.get(e.ensembleRoomId) : ensemble.findByChannel(e.parentChannelId, e.threadId));
    const hadActiveRoom = Boolean(activeRoom && activeRoom.status === 'active');
    if (!e.ephemeral && parsed.delegations.length > 0 && ensemble.isEnabled()) {
      try {
        activeRoom = ensemble.ensureRoom({
          channelId: e.parentChannelId,
          threadId: e.threadId,
          topic: e.text.slice(0, 300),
          createdBy: e.bot,
        });
        if (activeRoom && !hadActiveRoom) {
          log('ensemble room auto-started', { room: activeRoom.id, bot: e.bot, channel: e.parentChannelId });
        }
      } catch (error) {
        log('ensemble background room failed', { error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (activeRoom && activeRoom.status === 'active' && ensemble.hasRustpad()) {
      if (parsed.delegations.length > 0) {
        const handoff = parsed.delegations.map((d) => `- ${d.persona}: ${d.text.slice(0, 300)}`).join('\n');
        await ensemble.appendPad(activeRoom.id, `Delegations:\n${handoff}`, e.bot).catch((error) => {
          log('ensemble pad append failed', {
            room: activeRoom!.id,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      } else if (e.persona && visible.trim()) {
        await ensemble.appendPad(activeRoom.id, visible.slice(0, 1500), e.persona).catch((error) => {
          log('ensemble pad append failed', {
            room: activeRoom!.id,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
    }
    const delegatedSource =
      activeRoom && activeRoom.status === 'active' && !e.ensembleRoomId
        ? { ...e, ensembleRoomId: activeRoom.id }
        : e;
    for (const [index, delegation] of parsed.delegations.entries()) {
      if (activeRoom && activeRoom.status === 'active') {
        ensemble.attach(activeRoom.id, delegation.persona);
      }
      const pe = delegate(delegatedSource, delegation.persona, delegation.text, index);
      if (pe && queue.enqueue(pe)) {
        log('persona delegated', { bot: e.bot, persona: delegation.persona, id: pe.id });
        pump();
      }
    }
    if (result.app && !e.ephemeral) {
      const channels = new Set([e.channelId, e.threadId].filter((id): id is string => id !== null));
      for (const channelId of channels) {
        try {
          await setChannelApp(rt, channelId, result.app.id);
        } catch (error) {
          log('channel app update failed', {
            channel: channelId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      if (!e.voice) {
        try {
          await bot.sendLaunch(e.channelId, result.app);
        } catch (error) {
          log('app launch buttons failed', {
            channel: e.channelId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
    if (replyApp) {
      try {
        await bot.sendLaunch(e.threadId ?? e.channelId, replyApp, 'Open the full reply:');
      } catch (error) {
        log('reply launch failed', { bot: e.bot, error: error instanceof Error ? error.message : String(error) });
      }
    }
  } catch (err) {
    clearInterval(typing);
    if (threadStop.signal.aborted) {
      await failDeletedThreadRun();
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    log('job failed', { id: e.id, error: e.ephemeral ? 'ephemeral run failed' : message });
    queue.fail(job.rowid, message);
    await deliverText(job, 'That run failed. Check the daemon log for the reason.', 0, () => {}, telemeter).catch(() => {});
  } finally {
    clearInterval(typing);
    if (e.threadId) {
      const runs = threadRuns.get(e.threadId);
      runs?.delete(threadStop);
      if (runs?.size === 0) threadRuns.delete(e.threadId);
    }
  }
}

async function stopDeletedThread(threadId: string): Promise<void> {
  if (stoppingDeletedThreads.has(threadId)) return;
  stoppingDeletedThreads.add(threadId);
  let queued = 0;
  let running = 0;
  let boxes = 0;
  let host = 0;
  const logFailure = (step: string, error: unknown) => {
    log('thread deletion cleanup failed', {
      threadId,
      step,
      error: error instanceof Error ? error.message : String(error),
    });
  };
  try {
    try {
      queued = queue.cancelThread(threadId);
    } catch (error) {
      logFailure('queue', error);
    }
    try {
      const runs = threadRuns.get(threadId);
      running = runs?.size ?? 0;
      for (const controller of runs ?? []) controller.abort();
    } catch (error) {
      logFailure('running jobs', error);
    }
    try {
      queue.stopExploreThread(threadId);
    } catch (error) {
      logFailure('explore thread', error);
    }
    try {
      host = hostService?.cancelChannel(threadId).length ?? 0;
    } catch (error) {
      logFailure('host commands', error);
    }
    try {
      boxes = await stopDeletedThreadAgents(threadId);
    } catch (error) {
      logFailure('terminals', error);
    }
  } finally {
    log('thread deleted: stopped', { threadId, queued, running, boxes, host });
    stoppingDeletedThreads.delete(threadId);
  }
}

function pump(): void {
  if (stop.signal.aborted) return;
  for (let job = queue.claim(fleet.concurrency); job; job = queue.claim(fleet.concurrency)) {
    void run(job).finally(pump);
  }
}

if (rt.openrouterApiKey) {
  new TasteShadow(taste, createLabeller({ apiKey: rt.openrouterApiKey, model: rollConversationModel }), log).start();
}
await Promise.all([...bots.values()].map((b) => b.login()));
log('fleet online', { bots: [...bots.keys()] });
const linearEventsChannelId = fleet.integrations?.linear?.eventsChannelId;
const linearWebhook =
  rt.linearWebhookSecret && linearEventsChannelId
    ? {
        secret: rt.linearWebhookSecret,
        notify: (content: string) => bots.get(fleet.bots[0]!.name)!.notify(linearEventsChannelId, content),
      }
    : undefined;
const githubEventsChannelId = fleet.integrations?.github?.eventsChannelId;
const githubWebhook =
  rt.githubWebhookSecret && githubEventsChannelId
    ? {
        secret: rt.githubWebhookSecret,
        notify: (content: string) => bots.get(firstBotName)!.notify(githubEventsChannelId, content),
      }
    : undefined;
const lumaEventsChannelId = fleet.integrations?.luma?.eventsChannelId;
const lumaWebhook =
  rt.lumaWebhookSecret && lumaEventsChannelId
    ? {
        secret: rt.lumaWebhookSecret,
        notify: (content: string) => bots.get(firstBotName)!.notify(lumaEventsChannelId, content),
      }
    : undefined;
if (rt.httpToken || rt.hookToken || rt.appsToken) {
  const secretsTokens = [
    ...new Set(
      [rt.httpToken, rt.hookToken]
        .map((token) => token?.trim())
        .filter((token): token is string => Boolean(token)),
    ),
  ];
  const secretsOpenBao = secretsTokens.length > 0 ? openBaoConfigFromEnv() : undefined;
  const secretsPrivateKeyPath = secretsTokens.length > 0 ? privateKeyPath(process.env) : undefined;
  const secrets =
    secretsTokens.length > 0 && secretsOpenBao && secretsPrivateKeyPath
      ? { tokens: secretsTokens, openbao: secretsOpenBao, privateKeyPath: secretsPrivateKeyPath, log }
      : undefined;
  const keys = fleet.integrations?.keys;
  const keysOpenBao = openBaoConfigFromEnv();
  const keysPrivateKeyPath = privateKeyPath(process.env);
  let restartScheduled = false;
  const scheduleRestart = (name: string): 'scheduled' | 'manual' => {
    if (!process.env.INVOCATION_ID) return 'manual';
    if (restartScheduled) return 'scheduled';
    restartScheduled = true;
    const restartInterval = setInterval(() => {
      if (queue.active() !== 0) return;
      clearInterval(restartInterval);
      log('restarting to load keys', { name });
      process.kill(process.pid, 'SIGTERM');
    }, 5_000);
    restartInterval.unref();
    return 'scheduled';
  };
  const activityKeys =
    rt.appsToken && rt.discordClientSecret && keys?.clientId && keys.allowedUsers?.length && keysOpenBao && keysPrivateKeyPath
      ? {
          token: rt.appsToken,
          clientId: keys.clientId,
          clientSecret: rt.discordClientSecret,
          allowedUsers: keys.allowedUsers,
          openbao: keysOpenBao,
          privateKeyPath: keysPrivateKeyPath,
          sessions: new KeySessions(),
          storeNames: new Set(keystore.loaded),
          onStored: scheduleRestart,
          log,
        }
      : undefined;
  httpServer = createHttpServer({
    ...(rt.httpToken ? { token: rt.httpToken } : {}),
    fleet,
    answer,
    parse: parseUrl,
    ...(rt.appsToken
      ? {
          activity: {
            token: rt.appsToken,
            books: queue,
            video: async (prompt, style) => {
              if (!videoRunner) throw new Error('video needs OPENROUTER_API_KEY');
              return videoRunner({ text: stripMidjourneyFlags(prompt), style });
            },
            publishVideo: async (bytes) => {
              if (!publishVideo) throw new Error('video publishing is disabled');
              return publishVideo(bytes);
            },
            postVideo: (botName, channelId, result, url) => {
              const bot = bots.get(botName);
              if (!bot) throw new Error(`unknown prompt book bot: ${botName}`);
              return bot.postPromptBookVideo(channelId, result, url);
            },
            reserveVideoSlot: () => BotClient.reserveVideoSlot(),
            releaseVideoSlot: () => BotClient.releaseVideoSlot(),
          },
        }
      : {}),
    ...(rt.httpToken
      ? {
          setup: {
            codeFile: rt.setupCodeFile,
            secretsFile: rt.secretsFile,
            keystoreFile: rt.keystoreFile,
            openbao: rt.openbao,
            allowed: SETUP_KEYS,
          },
        }
      : {}),
    ...(secrets ? { secrets } : {}),
    ...(activityKeys ? { activityKeys } : {}),
    ...(hostService && rt.appsToken
      ? { activityHost: { host: hostService, rateLimit: new ActivityHostRateLimit(), token: rt.appsToken } }
      : {}),
    hook: {
      token: rt.hookToken,
      research: researchRunner,
      investigate: investigateRunner,
      analyze: analyzeRunners,
      analyse: analyseRunner,
      linear: linearClient,
      linearOps,
      builds: githubBuilds,
      recurse: recurseRunner,
      openRecurseThread: (channelId, name, header, spec) =>
        bots.get(firstBotName)!.startRecurseThread(channelId, name, header, spec),
      improve: improveRunner,
      rsi: backgroundRsi,
      openImproveThread: (channelId, name, header, spec, mlir) =>
        bots.get(firstBotName)!.startImproveThread(channelId, name, header, spec, mlir),
      image: imagesRunner,
      video: videosRunner,
      taste,
      optionScope: (channelId) => bots.get(firstBotName)!.optionScope(channelId),
      postOptions: (channelId, set, files) => bots.get(firstBotName)!.postHookOptions(channelId, set, files),
      requestPayment: (channelId, url) => bots.get(firstBotName)!.requestPayment(channelId, url),
      requestInvest: (channelId, request) => bots.get(firstBotName)!.requestInvest(channelId, request),
      ...(hostService
        ? {
            requestHost: (channelId: string, command: string, keys: string[]) =>
              bots.get(firstBotName)!.requestHost(channelId, command, keys),
            hostStatus: (id: string) => hostService.get(id),
          }
        : {}),
      canNotify: (channelId) => bots.get(firstBotName)!.canNotify(channelId),
      notify: (channelId, content) => bots.get(firstBotName)!.notify(channelId, content),
      notifyFile: (channelId, content, file) => bots.get(firstBotName)!.notifyFile(channelId, content, file),
      rubric: rubricRunner,
      listRubrics,
      ensemble,
      memory: memoryService,
      sheaf: sheafService,
      updates: updatesService,
      publishEnsembleSurface,
      luma: lumaClient,
      events: eventsRunner,
      emote: bots.get(firstBotName)!,
    },
    ...(linearWebhook ? { linearWebhook } : {}),
    ...(githubWebhook ? { githubWebhook } : {}),
    ...(lumaWebhook ? { lumaWebhook } : {}),
  });
  httpServer.listen(rt.httpPort, rt.httpHost, () => log('http online', { host: rt.httpHost, port: rt.httpPort }));
}

const { interrupted, resume } = queue.recover();
for (const j of interrupted) {
  void deliverText(
    j,
    'I restarted while working on this, so that run was dropped. Send it again to retry.',
    0,
    () => {},
  ).catch(() => {});
}
for (const j of resume) void deliver(j, j.response ?? '', j.sent).catch((err) => queue.fail(j.rowid, String(err)));
pump();

const autoinvestSweep = setInterval(() => {
  const channel = fleet.integrations?.wallet?.autoinvest?.channel;
  void walletService.autoinvest
    .tick()
    .then(async (results) => {
      for (const result of results) {
        const text = walletService.autoinvest.formatResult(result);
        log('autoinvest run', { ticker: result.record.terms.ticker, status: result.record.status, detail: result.detail });
        if (channel) await bots.get(firstBotName)!.notify(channel, text);
      }
    })
    .catch((error) => log('autoinvest sweep failed', { error: error instanceof Error ? error.message : String(error) }));
}, 5 * 60 * 1000);
autoinvestSweep.unref();

const ensembleSweep = setInterval(() => {
  try {
    const pruned = ensemble.pruneExpired();
    if (pruned > 0) log('ensemble rooms pruned', { count: pruned });
  } catch (error) {
    log('ensemble prune failed', { error: error instanceof Error ? error.message : String(error) });
  }
}, 60_000);
ensembleSweep.unref();
updatesService?.start();

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    log('shutting down');
    clearInterval(ensembleSweep);
    clearInterval(autoinvestSweep);
    stop.abort();
    const closeHttp = new Promise<void>((resolve) => {
      if (!httpServer) return resolve();
      httpServer.close(() => resolve());
    });
    void Promise.all(
      [...bots.values()].map((b) => b.destroy()).concat(
        closeHttp,
        sheafService.flush(),
        updatesService?.close() ?? Promise.resolve(),
        backgroundRsi.stop(),
      ),
    ).finally(() => {
      sheafService.close();
      memoryService?.close();
      ensemble.closeDb();
      queue.close();
      walletService.close();
      backgroundRsi.close();
      process.exit(0);
    });
  });
}
