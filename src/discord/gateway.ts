import {
  ActionRowBuilder,
  ApplicationFlagsBitField,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  ComponentType,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  GuildMember,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits,
  Partials,
  ReactionType,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type ButtonComponent,
  type ChatInputCommandInteraction,
  type Message,
  type ModalSubmitInteraction,
  type Webhook,
} from 'discord.js';
import QRCode from 'qrcode';
import type { Envelope } from '../envelope.js';
import type {
  DiscordBridge,
  DiscordDirective,
  DiscordPermission,
} from './discord-directives.js';
import type { MemoryService, SearchMode } from '../memory/index.js';
import type { BotConfig, PersonaConfig } from '../fleet/config.js';
import type { ImageInput, ImageResult, ImageStyle } from '../tools/image.js';
import { qualitativeChoiceLabel } from '../tools/roll-glossaries.js';
import { ISSUE_ID, LinearResolveError, type IssueChanges, type LinearClient } from '../tools/linear.js';
import {
  LinearOps,
  formatCycles,
  formatDocs,
  formatIssue,
  formatProjects,
  formatRows,
  formatWriteResult,
} from '../tools/linear-ops.js';
import type { LinearIntentOp } from '../tools/linear-intent.js';
import {
  LumaApiError,
  LumaClient,
  LumaResolveError,
} from '../tools/luma.js';
import {
  runEventsCommand,
  type EventsCommandInput,
  type EventsCommandResult,
} from '../tools/events.js';
import type { UpdateLoopService } from '../updates/index.js';
import type { GitHubBuilds } from '../tools/build.js';
import { PAIRING_TTL_MS, formatWalletInfo, type WalletService } from '../tools/wallet/index.js';
import { formatPaymentRequest, formatPaymentResult, type PaymentResult } from '../tools/wallet/payments.js';
import type { InvestRecord, PaymentRecord } from '../tools/wallet/store.js';
import type { AutoInvestService, InvestRequest } from '../tools/wallet/autoinvest/index.js';
import { formatHostStatus } from '../host/directives.js';
import { HostError, type HostRecord, type HostService } from '../host/service.js';
import type { ResearchOptions } from '../tools/research.js';
import type { AnalyzeRunners } from '../tools/analyze.js';
import type { AnalyseInput, AnalyseRunOptions, AnalyseStage, PublishedNotebook } from '../tools/analyse.js';
import {
  parseRollHeading,
  type RollAutopilotUpdate,
  type RollBeat,
  type RollClosing,
  type RollStageTrace,
  type RollStoryService,
} from '../tools/roll-story.js';
import { formatDirectorEmbedSummary } from '../tools/roll-director.js';
import type { ParseResult } from '../tools/parse.js';
import { capUtf8Text, contextFileName, parseFirstUrl, type ParsedTextResult } from '../tools/parse-run.js';
import type { VideoInput, VideoOptionsResult, VideoResult, VideoStyle } from '../tools/video.js';
import type { SpeechConfig } from '../voice/speech.js';
import { VoiceSession } from '../voice/session.js';
import type { ExploreThread, PromptBookMedium, Queue } from '../queue/queue.js';
import type { RecurseThread } from '../tools/recurse.js';
import type { ImproveThread } from '../tools/improve.js';
import { chunk, DISCORD_LIMIT } from './chunk.js';
import { prettifyOutgoing } from './prettify.js';
import {
  imageCommand,
  registerCommands,
  rollStoryCommand,
  slashEnvelope,
  stripMentions,
  videoCommand,
} from './commands.js';
import { researchFileName } from './research-file.js';
import { investigateFileName } from '../tools/investigate.js';
import {
  fetchEmojiImage,
  findGuildEmoji,
  formatGuildEmojiTable,
  formatReactionsTable,
  normalizeEmojiSlug,
  resolveEmoji,
  toEmojiDataUri,
  validateEmojiName,
  type GuildEmojiInfo,
  type ReactionInfo,
} from './emote.js';
import { Telemeter } from './telemetry.js';
import type { EmoteGenInput, GeneratedEmojis } from '../tools/emote-gen.js';
import { TasteService, type NewOptionSet, type OptionScope, type OptionSet } from '../taste/index.js';
import type { OptionMedium } from '../taste/options.js';
import { collectReplyChain, type ReplySummarizer } from './reply-chain.js';
import { fallbackThreadName } from './thread-name.js';
import { formatRubric, type RubricDef, type RubricResult } from '../tools/rubrics.js';

const log = (msg: string, extra: object = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), msg, ...extra }));
/** Discord's upload limit for bots without a boosted server. */
const MAX_PAID_FILE_BYTES = 10 * 1024 * 1024;
const MAX_VIDEO_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_VIDEOS_IN_FLIGHT = 2;
const linearWriteUsers = new Set<string>();

export async function sendVoiceRollPayload(
  sendText: () => Promise<unknown>,
  say: () => Promise<unknown>,
  onSendError: (error: unknown) => void,
): Promise<void> {
  try {
    await sendText();
  } catch (error) {
    onSendError(error);
  }
  await say();
}

type VideoGuardBlock = { kind: 'user'; retryAfter: number } | { kind: 'fleet' };
type VideoReply = (content: string, ephemeral?: boolean) => Promise<unknown>;
type ImageGuardBlock = { retryAfter: number };
export type OptionFile = { attachment: Buffer; name: string };
type PublishVideos = (clips: { label: string; bytes: Buffer }[]) => Promise<{ id: string; url: string }>;

const DAILY_LIMIT_MESSAGE = 'Today’s render limit for this server is used up. Try again after 00:00 UTC.';

export function optionRows(set: OptionSet): ActionRowBuilder<ButtonBuilder>[] {
  if (set.options.length < 2) return [];
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      ...set.options.map(({ position }) =>
        new ButtonBuilder().setCustomId(`taste:${set.id}:${position}`).setLabel(String(position)).setStyle(ButtonStyle.Primary),
      ),
      new ButtonBuilder().setCustomId(`taste:${set.id}:none`).setLabel('None').setStyle(ButtonStyle.Secondary),
    ),
  ];
}

export function optionSummary(set: OptionSet, heading: string): string {
  return [`${heading} — pick one:`, ...set.options.map(({ position, label }) => `**${position}.** ${label}`)].join('\n');
}

function promptBlock(set: OptionSet, position: number): string {
  const prompt = set.options.find((option) => option.position === position)!.prompt;
  return `${set.medium === 'image' ? 'Midjourney prompt' : 'Prompt'}:\n\`\`\`\n${prompt.replace(/`/g, 'ˋ')}\n\`\`\``;
}

export function imageFileName(position: number, contentType: string): string {
  return `option-${position}.${contentType.split('/')[1]?.replace('jpeg', 'jpg') ?? 'png'}`;
}
type RollMessagePayload = {
  content: string;
  allowedMentions: { parse: [] };
  components?: ActionRowBuilder<ButtonBuilder>[];
  files?: { attachment: Buffer; name: string }[];
  embeds?: EmbedBuilder[];
};

function paymentButtons(id: string): ActionRowBuilder<ButtonBuilder>[] {
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`pay:approve:${id}`).setLabel('Approve and pay').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`pay:cancel:${id}`).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
    ),
  ];
}

function hostButtons(id: string): ActionRowBuilder<ButtonBuilder>[] {
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`host:deny:${id}`).setLabel('Deny').setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId(`host:enroll:${id}`)
        .setLabel('Set up passkey')
        .setStyle(ButtonStyle.Secondary),
    ),
  ];
}

function escapeHostCode(value: string): string {
  return value.replace(/```/g, '``\u200b`');
}

function hostRequestContent(request: HostRecord, origin: string): string {
  const header = `**Host command requested** (runs as root, expires <t:${Math.floor(request.expiresAt / 1000)}:R>)\n\`\`\`sh\n`;
  const suffix = '\n```';
  const command = escapeHostCode(request.command);
  const keys = request.keys.length ? `\nKeys: ${request.keys.join(', ')}` : '';
  const passkey = `\nApprove with your passkey: ${origin}/host/${request.id}`;
  const available = Math.max(0, 2000 - header.length - suffix.length - keys.length - passkey.length);
  const visibleCommand =
    command.length > available
      ? `${command.slice(0, Math.max(0, available - 1))}…`
      : command;
  return `${header}${visibleCommand}${suffix}${keys}${passkey}`;
}

function hostResultContent(record: HostRecord): string {
  const result = record.result!;
  const state = result.error ? 'runner error' : result.timedOut ? 'timed out' : `exit code ${result.code ?? 'unknown'}`;
  const signal = result.signal ? `, signal ${result.signal}` : '';
  const truncated = result.truncated ? ', output truncated to the last 64 KiB' : '';
  const header = `Host command approved by passkey (${state}${signal}${truncated}).\nfull output: \`disco host status ${record.id}\`\n\n\`\`\`text\n`;
  const suffix = '\n```';
  const body = escapeHostCode(
    result.error ? `Error: ${result.error}${result.output ? `\n${result.output}` : ''}` : result.output,
  );
  const available = Math.max(0, 2000 - header.length - suffix.length);
  const tail = available === 0 ? '' : body.slice(-available);
  return `${header}${tail}${suffix}`;
}

function investButtons(id: string, approve = 'Approve and buy'): ActionRowBuilder<ButtonBuilder>[] {
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`invest:approve:${id}`).setLabel(approve).setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`invest:cancel:${id}`).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
    ),
  ];
}

/** A Pause or Resume button under the invest status, when anything is bought on a schedule. */
function scheduleButtons(autoinvest: AutoInvestService): ActionRowBuilder<ButtonBuilder>[] {
  if (!autoinvest.scheduled) return [];
  const button = autoinvest.held
    ? new ButtonBuilder().setCustomId('invest:resume').setLabel('Resume scheduled buying').setStyle(ButtonStyle.Success)
    : new ButtonBuilder().setCustomId('invest:pause').setLabel('Pause scheduled buying').setStyle(ButtonStyle.Secondary);
  return [new ActionRowBuilder<ButtonBuilder>().addComponents(button)];
}

function rollButtons(sessionId: string, beat: RollBeat): ActionRowBuilder<ButtonBuilder>[] {
  if (!beat.control || !beat.options.length) return [];
  const buttons = beat.options.map((option, index) =>
    new ButtonBuilder()
      .setCustomId(`roll:${sessionId}:${index}`)
      .setLabel((option.label ?? qualitativeChoiceLabel(beat.control!, index, beat.options.length)).slice(0, 80))
      .setStyle(ButtonStyle.Primary),
  );
  buttons.push(
    new ButtonBuilder()
      .setCustomId(`roll:${sessionId}:auto`)
      .setLabel('Autopilot')
      .setStyle(ButtonStyle.Secondary),
  );
  buttons.push(new ButtonBuilder().setCustomId(`roll:${sessionId}:stop`).setLabel('Stop').setStyle(ButtonStyle.Secondary));
  return Array.from({ length: Math.ceil(buttons.length / 5) }, (_, index) =>
    new ActionRowBuilder<ButtonBuilder>().addComponents(buttons.slice(index * 5, index * 5 + 5)),
  );
}

function rollFlightButtons(sessionId: string): ActionRowBuilder<ButtonBuilder>[] {
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`roll:${sessionId}:take`)
        .setLabel('Take controls')
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId(`roll:${sessionId}:stop`).setLabel('Stop').setStyle(ButtonStyle.Secondary),
    ),
  ];
}

function stageButtonLabel(logline: string): string {
  if (logline.length <= 80) return logline;
  let label = '';
  for (const character of logline) {
    if (`${label}${character}`.length > 79) break;
    label += character;
  }
  return `${label}…`;
}

function stageMenuText(value: string): string {
  const compact = value.trim().replace(/\s+/g, ' ');
  if (compact.length <= 300) return compact;
  let text = '';
  for (const character of compact) {
    if (`${text}${character}…`.length > 300) break;
    text += character;
  }
  return `${text.trimEnd()}…`;
}

function rollStageButtons(
  sessionId: string,
  stagings: Pick<RollStageTrace, 'logline'>[],
): ActionRowBuilder<ButtonBuilder>[] {
  const buttons = stagings.map((staging, index) =>
    new ButtonBuilder()
      .setCustomId(`roll:${sessionId}:stage:${index}`)
      .setLabel(stageButtonLabel(staging.logline))
      .setStyle(ButtonStyle.Primary),
  );
  buttons.push(new ButtonBuilder().setCustomId(`roll:${sessionId}:stop`).setLabel('Stop').setStyle(ButtonStyle.Secondary));
  return [new ActionRowBuilder<ButtonBuilder>().addComponents(buttons)];
}

export function rollStagePayload(
  sessionId: string,
  concept: string,
  stagings: Pick<RollStageTrace, 'logline'>[],
): RollMessagePayload {
  const loglines = stagings
    .map((staging, index) => `${index + 1}. ${stageMenuText(staging.logline)}`)
    .join('\n');
  return {
    content: `**${stageMenuText(concept)}**\n\n${loglines}`,
    allowedMentions: { parse: [] },
    components: rollStageButtons(sessionId, stagings),
  };
}

function rollHeadingModal(sessionId: string): ModalBuilder {
  const heading = new TextInputBuilder()
    .setCustomId('heading')
    .setLabel('Heading')
    .setStyle(TextInputStyle.Short)
    .setPlaceholder('e.g. 4 1 2 3 1 1')
    .setMinLength(6)
    .setMaxLength(32)
    .setRequired(true);
  return new ModalBuilder()
    .setCustomId(`roll:${sessionId}:heading`)
    .setTitle('Set a heading')
    .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(heading));
}

function truncateScreenplay(text: string, maxLength: number): string {
  const limit = Math.max(0, maxLength);
  if (text.length <= limit) return text;
  const marker = '(…)';
  const budget = Math.max(0, limit - marker.length - 1);
  let kept = '';
  for (const line of text.split('\n')) {
    const candidate = kept ? `${kept}\n${line}` : line;
    if (candidate.length > budget) break;
    kept = candidate;
  }
  return kept ? `${kept}\n${marker}` : marker.slice(0, limit);
}

export function rollBeatPayload(sessionId: string, beat: RollBeat): RollMessagePayload {
  const opening = '```fountain\n';
  const closing = '\n```';
  const screenplay = truncateScreenplay(beat.incipit, 2000 - opening.length - closing.length);
  const content = `${opening}${screenplay}${closing}`;
  const embed = new EmbedBuilder()
    .setTitle(`SCENE ${beat.index} — ${beat.sceneSlug}`)
    .setColor(0xc9a227)
    .setDescription(beat.chapter)
    .addFields(
      { name: 'Bits', value: `${beat.bits} / ${beat.totalBits} bits`, inline: true },
      { name: 'Universe', value: beat.universe_id.replace(/^sha256:/, '').slice(0, 12), inline: true },
      ...(beat.director
        ? [{ name: 'Director 🎛️', value: formatDirectorEmbedSummary(beat.director), inline: false }]
        : []),
    );
  return {
    content,
    allowedMentions: { parse: [] },
    components: rollButtons(sessionId, beat),
    embeds: [embed],
  };
}

export function rollClosingPayload(closing: RollClosing): RollMessagePayload {
  return {
    content: closing.content,
    allowedMentions: { parse: [] },
    files: [
      { attachment: Buffer.from(closing.markdown, 'utf8'), name: closing.fileName },
      { attachment: Buffer.from(closing.fountain, 'utf8'), name: closing.fountainFileName },
    ],
  };
}

function disabledRollButtons(interaction: ButtonInteraction): ActionRowBuilder<ButtonBuilder>[] {
  return interaction.message.components.flatMap((row) => {
    if (row.type !== ComponentType.ActionRow) return [];
    const buttons = row.components
      .filter((component): component is ButtonComponent => component.type === ComponentType.Button)
      .map((component) => ButtonBuilder.from(component).setDisabled(true));
    return buttons.length ? [new ActionRowBuilder<ButtonBuilder>().addComponents(buttons)] : [];
  });
}

function enabledRollButtons(interaction: ButtonInteraction): ActionRowBuilder<ButtonBuilder>[] {
  return interaction.message.components.flatMap((row) => {
    if (row.type !== ComponentType.ActionRow) return [];
    const buttons = row.components
      .filter((component): component is ButtonComponent => component.type === ComponentType.Button)
      .map((component) => ButtonBuilder.from(component).setDisabled(false));
    return buttons.length ? [new ActionRowBuilder<ButtonBuilder>().addComponents(buttons)] : [];
  });
}

function isTooLarge(error: unknown): boolean {
  const { code, status } = (error ?? {}) as { code?: unknown; status?: unknown };
  return code === 40005 || status === 413;
}

function videoBlockedMessage(block: VideoGuardBlock): string {
  if (block.kind === 'fleet') return 'Video generation is at capacity — try again shortly.';
  return `Video already running or on cooldown — try again in ${block.retryAfter}s.`;
}

function imageBlockedMessage(block: ImageGuardBlock): string {
  return `Image already running or on cooldown — try again in ${block.retryAfter}s.`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string | number | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const code = error.code;
  return typeof code === 'string' || typeof code === 'number' ? code : undefined;
}

function canStartResearchThread(interaction: ChatInputCommandInteraction): boolean {
  const channel = interaction.channel;
  return (
    interaction.guildId != null &&
    channel != null &&
    channel.isTextBased() &&
    !channel.isThread() &&
    interaction.appPermissions?.has(PermissionFlagsBits.CreatePublicThreads) === true &&
    interaction.appPermissions?.has(PermissionFlagsBits.SendMessagesInThreads) === true &&
    interaction.appPermissions?.has(PermissionFlagsBits.AttachFiles) === true
  );
}

export function launchRow(app: { id: string; url: string }, activities: boolean): ActionRowBuilder<ButtonBuilder> {
  const buttons: ButtonBuilder[] = [];
  if (activities) {
    buttons.push(
      new ButtonBuilder().setCustomId(`launch:${app.id}`).setLabel('Launch in Discord').setStyle(ButtonStyle.Primary),
    );
  }
  buttons.push(new ButtonBuilder().setLabel('Open in browser').setStyle(ButtonStyle.Link).setURL(app.url));
  return new ActionRowBuilder<ButtonBuilder>().addComponents(buttons);
}

export function prefixPersonaChunk(text: string, displayName: string): string {
  return `**${displayName}:** ${text}`;
}

export function personaForUsername(username: string, personas: PersonaConfig[]): PersonaConfig | undefined {
  return personas.find((persona) => (persona.displayName ?? persona.name) === username);
}

export function toEnvelope(bot: string, m: Message): Envelope {
  const thread = m.channel.isThread() ? m.channel : null;
  const isDm = m.guildId === null;
  const isPrivateThread = thread?.type === ChannelType.PrivateThread;
  return {
    id: `${bot}:${m.id}`,
    bot,
    guildId: m.guildId,
    channelId: m.channelId,
    parentChannelId: thread?.parentId ?? m.channelId,
    threadId: thread?.id ?? null,
    messageId: m.id,
    userId: m.author.id,
    userName: m.author.username,
    text: isDm ? stripDotPrefix(m.cleanContent) : m.cleanContent,
    attachments: [...m.attachments.values()].map((a) => ({ name: a.name, url: a.url, contentType: a.contentType ?? undefined })),
    ...(isDm ? { ephemeral: true } : {}),
    ...(isPrivateThread ? { privateThread: true } : {}),
    hops: 0,
  };
}

function stripDotPrefix(text: string): string {
  return text.replace(/^\.\s*/, '');
}

export function parseDotCallsign(content: string): string | null {
  return /^\.(?![.\s]*$)(?!\.)\s*([\s\S]+)$/.exec(content)?.[1] ?? null;
}

export function voiceEnvelope(
  bot: string,
  guildId: string,
  channelId: string,
  userId: string,
  userName: string,
  text: string,
): Envelope {
  return {
    id: `${bot}:voice:${channelId}:${Date.now()}`,
    bot,
    guildId,
    channelId,
    parentChannelId: channelId,
    threadId: null,
    userId,
    userName,
    text,
    attachments: [],
    voice: true,
    ephemeral: true,
    hops: 0,
  };
}

/** `@bot join` / `@bot leave` (optionally followed by "voice"), once mentions are stripped. */
export function voiceCommand(rawContent: string): 'join' | 'leave' | null {
  const m = /^(join|leave)(\s+voice)?[.!]?$/i.exec(stripMentions(rawContent));
  return m ? (m[1]!.toLowerCase() as 'join' | 'leave') : null;
}

const LINEAR_WRITE_VERB = /\b(move|set|assign|unassign|reassign|rename|retitle|add|remove|label|unlabel|tag|untag|archive|unarchive|close|reopen|resolve|complete|cancel|start|mark|prioriti[sz]e|priority|due|estimate|parent|change|update|comment)\b/i;

function todayInSydney(): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Australia/Sydney',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts();
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

function issueIdentifier(raw: string): string {
  const identifier = raw.trim().toUpperCase();
  if (!ISSUE_ID.test(identifier)) throw new Error('Invalid Linear issue ID.');
  return identifier;
}

function nullableName(value: string | null): string | null | undefined {
  if (value === null) return undefined;
  return value.trim().toLowerCase() === 'none' ? null : value.trim();
}

function nullableNumber(value: string | null, field: string): number | null | undefined {
  if (value === null) return undefined;
  if (value.trim().toLowerCase() === 'none') return null;
  const number = Number(value);
  if (!Number.isInteger(number)) throw new Error(`${field} must be an integer or none.`);
  return number;
}

function splitLabels(value: string | null): string[] | undefined {
  return value === null ? undefined : value.split(',').map((label) => label.trim()).filter(Boolean);
}

/** One Gateway connection per bot identity. */
export class BotClient implements DiscordBridge {
  readonly client: Client;
  private static videoUsers = new Set<string>();
  private static videoCooldowns = new Map<string, number>();
  private static videosInFlight = 0;
  private static imageUsers = new Set<string>();
  private static imageCooldowns = new Map<string, number>();
  /** Guild id -> the voice channel this bot is in. */
  private voice = new Map<string, VoiceSession>();
  private rollCooldowns = new Map<string, number>();
  private rollsInFlight = new Set<string>();
  private rollModalOrigins = new Map<string, { message: Message; readerId: string; ephemeral: boolean }>();
  private rollSessionEndUnsubscribe?: () => void;
  private personaWebhooks = new Map<string, Webhook>();
  private personaWebhookLoads = new Map<string, Promise<Webhook>>();
  private personaWebhookFailures = new Map<string, { until: number; error: string }>();
  private rubricUsers = new Set<string>();
  private picksInFlight = new Set<string>();

  static reserveVideoSlot(): boolean {
    if (BotClient.videosInFlight >= MAX_VIDEOS_IN_FLIGHT) return false;
    BotClient.videosInFlight += 1;
    return true;
  }

  static releaseVideoSlot(): void {
    BotClient.videosInFlight = Math.max(0, BotClient.videosInFlight - 1);
  }

  constructor(
    readonly bot: BotConfig,
    private onMessage: (e: Envelope, mentioned: boolean) => void,
    private speech: SpeechConfig | null = null,
    private onError: (err: unknown) => void = () => {},
    private appsUrl = 'https://apps.getwetware.xyz',
    private video: ((input: VideoInput) => Promise<VideoOptionsResult>) | null = null,
    private image: ((input: ImageInput) => Promise<ImageResult>) | null = null,
    private publishVideos: PublishVideos | null = null,
    private setChannelApp: ((channelId: string, appId: string) => Promise<void>) | null = null,
    private linear: {
      client: Pick<LinearClient, 'createIssue' | 'comment'>;
      teamKey: string | null;
      ops?: LinearOps;
      plan?: (
        request: string,
        context: { today: string; requester: string },
        validationText: string,
      ) => Promise<LinearIntentOp[] | null>;
    } | null = null,
    private githubBuilds: Pick<GitHubBuilds, 'start'> | null = null,
    private research: ((subject: string, options?: ResearchOptions) => Promise<ParsedTextResult>) | null = null,
    private rubrics: {
      run: (name: string, target: string) => Promise<RubricResult | null>;
      list: () => Promise<RubricDef[]>;
    } | null = null,
    private analyze: AnalyzeRunners | null = null,
    private nameThread: ((subject: string) => Promise<string>) | null = null,
    private messageOwner = true,
    private parse: ((url: string) => Promise<ParseResult>) | null = null,
    private rollStory: RollStoryService | null = null,
    private exploreThreads: Pick<
      Queue,
      'startExploreThread' | 'getExploreThread' | 'touchExploreThread' | 'stopExploreThread'
    > | null = null,
    private routesWithoutMention: (e: Envelope) => boolean = () => false,
    private createPromptBook: ((
      input: {
        bot: string;
        channelId: string;
        prompts: string[];
        style: ImageStyle | VideoStyle;
        medium?: PromptBookMedium;
      },
    ) => Promise<{ id: string; url: string }>) | null = null,
    private analyse: ((input: AnalyseInput, opts?: AnalyseRunOptions) => Promise<PublishedNotebook>) | null = null,
    private wallet: WalletService | null = null,
    private replySummarizer: ReplySummarizer | null = null,
    private memory: MemoryService | null = null,
    private luma: LumaClient | null = null,
    private generateEmote: ((input: EmoteGenInput) => Promise<GeneratedEmojis>) | null = null,
    private updates: UpdateLoopService | null = null,
    private investigate: ((subject: string, options?: ResearchOptions) => Promise<ParsedTextResult>) | null = null,
    private runEvents: ((input: EventsCommandInput) => Promise<EventsCommandResult>) | null = null,
    private taste: TasteService = new TasteService({ dbPath: ':memory:' }),
    private host: HostService | null = null,
  ) {
    this.rollSessionEndUnsubscribe = this.rollStory?.onSessionEnd((sessionId) => {
      this.rollModalOrigins.delete(sessionId);
    });
    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildExpressions,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.GuildMessageReactions,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.DirectMessages,
        GatewayIntentBits.DirectMessageReactions,
        GatewayIntentBits.GuildVoiceStates,
      ],
      partials: [Partials.Channel, Partials.Message, Partials.Reaction],
    });
    prettifyOutgoing(this.client.rest);
    this.client.once(Events.ClientReady, (ready) => {
      void registerCommands(ready.application.commands).catch((error) =>
        log('slash command registration failed', { bot: this.bot.name, error: errorMessage(error) }),
      );
    });
    this.client.on(Events.MessageCreate, (m) => {
      // Bots never trigger each other through channel messages; handoffs go through the queue.
      if (m.author.bot || m.system) return;
      const exploreThread = m.channel.isThread()
        ? this.exploreThreads?.getExploreThread(m.channelId) ?? null
        : null;
      if (exploreThread) this.exploreThreads?.touchExploreThread(m.channelId);
      const handleNormally = () => {
        const me = this.client.user;
        const mentioned = me ? m.mentions.has(me, { ignoreEveryone: true, ignoreRoles: true }) : false;
        if (mentioned && exploreThread && /^stop[.!?]?$/i.test(stripMentions(m.content).trim())) {
          if (this.routesWithoutMention(toEnvelope(this.bot.name, m))) {
            if (m.channel.isSendable()) {
              void m.reply({
                content: "This channel always replies; cruise control can't be turned off here.",
                allowedMentions: { parse: [] },
              }).catch(this.onError);
            }
            return;
          }
          this.exploreThreads?.stopExploreThread(m.channelId);
          if (m.channel.isSendable()) {
            void m.reply({
              content: 'Cruise control off. Mention me to continue.',
              allowedMentions: { parse: [] },
            }).catch(this.onError);
          }
          return;
        }
        if (!mentioned && m.reference?.messageId) {
          void this.personaReply(m, m.reference.messageId).catch(() => {});
          return;
        }
        if (exploreThread && exploreThread.bot !== this.bot.name && !mentioned) return;
        if (!mentioned && exploreThread?.bot === this.bot.name) {
          this.onMessage({ ...toEnvelope(this.bot.name, m), explore: true }, true);
          return;
        }
        const cmd = mentioned ? voiceCommand(m.content) : null;
        if (cmd) {
          if (!m.channel.isSendable()) return;
          const say = (content: string) => m.channel.send({ content, allowedMentions: { parse: [] } });
          return void this.voiceCommand(cmd, m.guildId, m.member, say).catch(this.onError);
        }
        const storyText = mentioned ? rollStoryCommand(m.content) : null;
        if (storyText !== null) {
          if (!m.channel.isSendable()) return;
          const scene = storyText.trim();
          const send = (payload: RollMessagePayload) => m.channel.send(payload);
          if (!scene) {
            void send({ content: 'Give me a scene to roll.', allowedMentions: { parse: [] } });
            return;
          }
          void this.runRollGuard(m.author.id, () => this.startRollStory(send, m.author.id, scene))
            .then(async (retryAfter) => {
              if (retryAfter !== null) {
                await send({ content: rollBlockedMessage(retryAfter), allowedMentions: { parse: [] } });
              }
            })
            .catch((error) => log('roll story failed', { bot: this.bot.name, error: errorMessage(error) }));
          return;
        }
        const videoInput = mentioned ? videoCommand(m.content) : null;
        if (videoInput !== null) {
          if (!m.channel.isSendable()) return;
          const reply = (content: string) => m.reply({ content, allowedMentions: { parse: [] } });
          const acknowledge = () =>
            m.reply({
              content: `Producing ${videoInput.style ?? 'auto'} video…`,
              allowedMentions: { parse: [] },
            });
          return void this.runVideoRequest(m.author.id, videoInput, m.channelId, acknowledge, reply).catch(this.onError);
        }
        const imageInput = mentioned ? imageCommand(m.content) : null;
        if (imageInput !== null) {
          if (!m.channel.isSendable()) return;
          const reply = (content: string) => m.reply({ content, allowedMentions: { parse: [] } });
          const acknowledge = () =>
            m.reply({
              content: `Producing ${imageInput.style ?? 'auto'} image…`,
              allowedMentions: { parse: [] },
            });
          return void this.runImageRequest(m.author.id, imageInput, m.channelId, acknowledge, reply).catch(this.onError);
        }
        const linearRequest = stripMentions(m.content);
        if (
          mentioned &&
          this.linear?.ops &&
          this.linear.plan &&
          /\b[A-Z][A-Z0-9]*-\d+\b/i.test(linearRequest) &&
          LINEAR_WRITE_VERB.test(linearRequest)
        ) {
          void this.handleNaturalLinearWrite(m, linearRequest).catch(this.onError);
          return;
        }
        if (m.reference?.messageId) {
          void this.resolveMentionedReply(m, m.reference.messageId).catch(() => {});
          return;
        }
        this.onMessage(toEnvelope(bot.name, m), mentioned);
      };
      const callsign = /^:([a-z0-9][a-z0-9-]{0,39})(?:\s+([\s\S]+))?$/.exec(m.content);
      if (callsign && this.rubrics) {
        void this.handleRubricCallsign(m, callsign[1]!, callsign[2])
          .then((handled) => {
            if (!handled) handleNormally();
          })
          .catch(this.onError);
        return;
      }
      if (parseDotCallsign(m.content) !== null) {
        if (m.guildId !== null && !this.messageOwner) return;
        const text = stripDotPrefix(m.cleanContent);
        const storyText = rollStoryCommand(text);
        if (storyText !== null) {
          if (!m.channel.isSendable()) return;
          const scene = storyText.trim();
          const send = (payload: RollMessagePayload) => m.channel.send(payload);
          if (!scene) {
            void send({ content: 'Give me a scene to roll.', allowedMentions: { parse: [] } });
            return;
          }
          void this.runRollGuard(m.author.id, () => this.startRollStory(send, m.author.id, scene))
            .then(async (retryAfter) => {
              if (retryAfter !== null) {
                await send({ content: rollBlockedMessage(retryAfter), allowedMentions: { parse: [] } });
              }
            })
            .catch((error) => log('roll story failed', { bot: this.bot.name, error: errorMessage(error) }));
          return;
        }
        if (m.reference?.messageId) {
          void collectReplyChain(m, {
            ephemeral: true,
            summarize: this.replySummarizer,
          })
            .then(({ chain }) => {
              this.onMessage(
                { ...toEnvelope(bot.name, m), text, ephemeral: true, ...(chain ? { replyChain: chain } : {}) },
                true,
              );
            })
            .catch(() => {
              this.onMessage({ ...toEnvelope(bot.name, m), text, ephemeral: true }, true);
            });
          return;
        }
        this.onMessage(
          { ...toEnvelope(bot.name, m), text, ephemeral: true },
          true,
        );
        return;
      }
      handleNormally();
    });
    this.client.on(Events.VoiceStateUpdate, (before) => {
      const s = before.guild ? this.voice.get(before.guild.id) : undefined;
      if (s && before.channelId === s.channel.id && s.channel.members.every((mem) => mem.user.bot)) {
        s.leave();
        this.voice.delete(before.guild.id);
      }
    });
    this.client.on(Events.InteractionCreate, (interaction) => {
      if (interaction.isModalSubmit()) {
        if (interaction.customId.startsWith('roll:')) {
          void this.handleRollHeadingModal(interaction).catch((error) =>
            this.interactionError(interaction, error),
          );
        }
        return;
      }
      if (interaction.isButton()) {
        if (interaction.customId.startsWith('roll:')) {
          void this.handleRollButton(interaction).catch((error) => this.interactionError(interaction, error));
          return;
        }
        if (interaction.customId.startsWith('taste:')) {
          void this.handleTasteButton(interaction).catch((error) => this.interactionError(interaction, error));
          return;
        }
        if (interaction.customId.startsWith('invest:')) {
          void this.handleInvestButton(interaction).catch((error) => this.interactionError(interaction, error));
          return;
        }
        if (interaction.customId.startsWith('pay:')) {
          void this.handlePaymentButton(interaction).catch((error) => this.interactionError(interaction, error));
          return;
        }
        if (interaction.customId.startsWith('host:')) {
          void this.handleHostButton(interaction).catch((error) => this.interactionError(interaction, error));
          return;
        }
        if (!interaction.customId.startsWith('launch:')) return;
        const id = interaction.customId.slice('launch:'.length);
        if (!/^[a-z0-9-]{1,80}$/.test(id)) return;
        void this.launchApp(interaction, id).catch((error) => this.interactionError(interaction, error));
        return;
      }
      if (interaction.isChatInputCommand()) {
        void this.handleChatInput(interaction).catch((error) => this.interactionError(interaction, error));
        return;
      }
      if (interaction.isAutocomplete()) {
        if (interaction.commandName !== 'wallet') return;
        const typed = interaction.options.getFocused().trim().toUpperCase();
        let tickers: string[] = [];
        try {
          this.wallet?.assertAllowed(interaction.user.id);
          tickers = this.wallet?.autoinvest.tickers() ?? [];
        } catch {
          // Strangers get no suggestions.
        }
        const choices = tickers.filter((ticker) => ticker.includes(typed)).slice(0, 25);
        void interaction.respond(choices.map((ticker) => ({ name: ticker, value: ticker }))).catch(() => {});
        return;
      }
    });
  }

  private async handleRubricCallsign(m: Message, name: string, target?: string): Promise<boolean> {
    const rubrics = this.rubrics;
    if (!rubrics) return false;
    let definitions: RubricDef[];
    try {
      definitions = await rubrics.list();
    } catch (error) {
      log('rubric list failed', { bot: this.bot.name, error: errorMessage(error) });
      return false;
    }

    if (name === 'rubrics') {
      if (!m.channel.isSendable()) return true;
      const names = definitions.map((definition) => `:${definition.name}`).join(', ');
      const parts = chunk(names ? `Rubrics: ${names}` : 'No rubrics found.', DISCORD_LIMIT);
      await m.reply({ content: parts[0]!, allowedMentions: { parse: [] } });
      for (const part of parts.slice(1)) {
        await m.reply({ content: part, allowedMentions: { parse: [] } });
      }
      return true;
    }

    const definition = definitions.find((candidate) => candidate.name === name);
    if (!definition) return false;
    if (!m.channel.isSendable()) return true;
    if (!target?.trim()) {
      await m.reply({
        content: `Usage: :${name} <text | Linear ID | GitHub PR/repo URL>`,
        allowedMentions: { parse: [] },
      });
      return true;
    }
    if (this.rubricUsers.has(m.author.id)) {
      await m.reply({ content: 'Already scoring one rubric for you.', allowedMentions: { parse: [] } });
      return true;
    }

    this.rubricUsers.add(m.author.id);
    let status: Message | undefined;
    try {
      status = await m.reply({ content: `Scoring against :${name}…`, allowedMentions: { parse: [] } });
      const result = await rubrics.run(name, target.trim());
      if (!result) throw new Error('unknown rubric');
      const parts = chunk(formatRubric(result), DISCORD_LIMIT);
      const canAttach =
        !m.guildId ||
        ('permissionsFor' in m.channel &&
          typeof m.channel.permissionsFor === 'function' &&
          m.channel.permissionsFor(this.client.user!)?.has(PermissionFlagsBits.AttachFiles) === true);
      await status.edit({
        content: parts[0] ?? '',
        allowedMentions: { parse: [] },
        ...(result.context && canAttach
          ? { files: [{ attachment: Buffer.from(result.context.markdown, 'utf8'), name: result.context.fileName }] }
          : {}),
      });
      for (const part of parts.slice(1)) {
        await m.reply({ content: part, allowedMentions: { parse: [] } });
      }
    } catch (error) {
      log('rubric scoring failed', { bot: this.bot.name, error: errorMessage(error) });
      if (status) {
        await status.edit({ content: 'Rubric scoring failed.', allowedMentions: { parse: [] } }).catch((editError) =>
          log('rubric failure notification failed', { bot: this.bot.name, error: errorMessage(editError) }),
        );
      }
    } finally {
      this.rubricUsers.delete(m.author.id);
    }
    return true;
  }

  private async personaReply(m: Message, messageId: string): Promise<void> {
    let persona: PersonaConfig | undefined;
    let repliedToBot = false;
    let chain: Envelope['replyChain'];
    try {
      const resolved = await collectReplyChain(m, {
        referenceId: messageId,
        ephemeral: m.guildId === null,
        summarize: this.replySummarizer,
      });
      chain = resolved.chain ?? undefined;
      const ref = resolved.directRef;
      const mentionsOtherBot = Boolean(
        m.mentions?.users &&
          [...m.mentions.users.values()].some((user) => user.bot && user.id !== this.client.user?.id),
      );
      if (ref?.webhookId && ref.applicationId === this.client.application?.id && !mentionsOtherBot) {
        persona = personaForUsername(ref.author.username, this.bot.personas ?? []);
      } else if (this.client.user?.id && ref?.author.id === this.client.user.id && !mentionsOtherBot) {
        repliedToBot = true;
      }
    } catch {
      // A failed reference lookup should preserve normal message handling.
    }
    const exploreThread = m.channel.isThread()
      ? this.exploreThreads?.getExploreThread(m.channelId) ?? null
      : null;
    if (exploreThread && exploreThread.bot !== this.bot.name && !persona && !repliedToBot) return;
    const isExploreTurn = !persona && exploreThread?.bot === this.bot.name;
    const envelope = toEnvelope(this.bot.name, m);
    this.onMessage(
      {
        ...envelope,
        ...(persona ? { persona: persona.name } : {}),
        ...(isExploreTurn ? { explore: true } : {}),
        ...(chain ? { replyChain: chain } : {}),
      },
      persona !== undefined || repliedToBot || isExploreTurn,
    );
  }

  private async resolveMentionedReply(m: Message, messageId: string): Promise<void> {
    let chain: Envelope['replyChain'];
    try {
      const resolved = await collectReplyChain(m, {
        referenceId: messageId,
        ephemeral: m.guildId === null,
        summarize: this.replySummarizer,
      });
      chain = resolved.chain ?? undefined;
    } catch {
      // A failed reference lookup should preserve normal message handling.
    }
    const envelope = toEnvelope(this.bot.name, m);
    this.onMessage(chain ? { ...envelope, replyChain: chain } : envelope, true);
  }

  private async launchApp(interaction: ButtonInteraction, id: string): Promise<void> {
    if (this.setChannelApp && interaction.channelId) {
      let bound = false;
      try {
        // Bound the channel bind so we still beat Discord's 3s ACK deadline;
        // if the bind doesn't finish in time, fall back to a browser link rather than launching a stale channel app.
        bound = await Promise.race([
          this.setChannelApp(interaction.channelId, id).then(() => true),
          new Promise<boolean>((resolve) => {
            const t = setTimeout(() => resolve(false), 1_500);
            t.unref?.();
          }),
        ]);
      } catch (error) {
        log('channel app bind before launch failed', {
          bot: this.bot.name,
          channel: interaction.channelId,
          appId: id,
          error: errorMessage(error),
        });
      }
      if (!bound) {
        try {
          const fallback = {
            content: `Channel app bind timed out. Open this notebook in your browser: ${this.appsUrl.replace(/\/+$/, '')}/a/${id}/`,
            flags: MessageFlags.Ephemeral,
          } as const;
          if (interaction.deferred || interaction.replied) await interaction.followUp(fallback);
          else await interaction.reply(fallback);
        } catch (fallbackError) {
          log('activity launch fallback failed', {
            bot: this.bot.name,
            appId: id,
            error: errorMessage(fallbackError),
          });
        }
        return;
      }
    }
    try {
      await interaction.launchActivity();
    } catch (error) {
      const code = errorCode(error);
      log('activity launch failed', {
        bot: this.bot.name,
        appId: id,
        error: errorMessage(error),
        ...(code === undefined ? {} : { code }),
      });
      try {
        const fallback = {
          content: `Unable to launch the Activity. Open it in your browser: ${this.appsUrl.replace(/\/+$/, '')}/a/${id}/`,
          flags: MessageFlags.Ephemeral,
        } as const;
        if (interaction.deferred || interaction.replied) await interaction.followUp(fallback);
        else await interaction.reply(fallback);
      } catch (fallbackError) {
        log('activity launch fallback failed', {
          bot: this.bot.name,
          appId: id,
          error: errorMessage(fallbackError),
        });
      }
    }
  }

  private async voiceCommand(
    cmd: 'join' | 'leave',
    guildId: string | null,
    member: GuildMember | null,
    say: (content: string) => Promise<unknown>,
  ): Promise<void> {
    if (!guildId) return;
    if (cmd === 'leave') {
      this.voice.get(guildId)?.leave();
      this.voice.delete(guildId);
      return void (await say('Left the voice channel.'));
    }
    if (!this.speech) return void (await say('Voice mode is off: the daemon has no OPENROUTER_API_KEY.'));
    const channel = member?.voice.channel;
    if (!channel) return void (await say('Join a voice channel first, then ask me to join.'));
    this.voice.get(guildId)?.leave();
    let session!: VoiceSession;
    session = new VoiceSession(
      channel,
      this.bot.name,
      this.speech,
      (userId, userName, text) => {
        const voiceName = this.bot.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const withoutName = text.replace(new RegExp(`^\\s*@?${voiceName}[,\\s:]+`, 'i'), '');
        const storyText = rollStoryCommand(text) ?? rollStoryCommand(withoutName);
        if (storyText !== null) {
          const scene = storyText.trim() || undefined;
          const send = async (payload: RollMessagePayload) => {
            await sendVoiceRollPayload(
              () => this.sendRollPayload(channel.id, payload),
              () => session.say(payload.content),
              (error) =>
                log('roll voice text send failed', { bot: this.bot.name, error: errorMessage(error) }),
            );
          };
          void this.runRollGuard(userId, () => this.startRollStory(send, userId, scene))
            .then(async (retryAfter) => {
              if (retryAfter !== null) {
                await send({ content: rollBlockedMessage(retryAfter), allowedMentions: { parse: [] } });
              }
            })
            .catch((error) => log('roll story failed', { bot: this.bot.name, error: errorMessage(error) }));
        } else {
          this.onMessage(voiceEnvelope(this.bot.name, channel.guild.id, channel.id, userId, userName, text), true);
        }
      },
      this.onError,
    );
    this.voice.set(guildId, session);
    try {
      await session.ready();
    } catch (err) {
      session.leave();
      this.voice.delete(guildId);
      await say('I could not connect to that voice channel. Check that I have Connect and Speak there.');
      throw err;
    }
    await say(`Listening in **${channel.name}**. Say my name if others are in the call. Tell me \`leave\` when done.`);
  }

  private async startRollStory(
    send: (payload: RollMessagePayload) => Promise<unknown>,
    readerId: string,
    scene: string | undefined,
  ): Promise<void> {
    const say = (content: string) => send({ content, allowedMentions: { parse: [] } });
    if (!scene) {
      await say('Give me a scene to roll.');
      return;
    }
    if (!this.rollStory) {
      await say('The water roll is unavailable.');
      return;
    }
    const result = await this.rollStory.start(readerId, scene);
    if (result.status === 'staging') {
      await send(rollStagePayload(result.sessionId, result.concept, result.stagings));
      return;
    }
    if (result.status === 'no-dynamic-body') {
      await say('Nothing in that scene moves; describe something in motion.');
      return;
    }
    await send(rollBeatPayload(result.sessionId, result.beat));
    if (result.closing) {
      await send(rollClosingPayload(result.closing));
    }
  }

  async optionScope(channelId: string): Promise<OptionScope> {
    const channel = await this.client.channels.fetch(channelId);
    const guildId = channel && 'guildId' in channel ? (channel.guildId ?? null) : null;
    const hidden =
      !channel ||
      channel.isDMBased() ||
      channel.isVoiceBased() ||
      channel.type === ChannelType.PrivateThread;
    return { guildId, persist: guildId !== null && !hidden };
  }

  private reserveOptions(medium: OptionMedium, scope: OptionScope, userId: string): boolean {
    return this.taste.reserve(scope.guildId ?? `dm:${userId}`, this.taste.count(medium));
  }

  private async handleTasteButton(interaction: ButtonInteraction): Promise<void> {
    const refuse = (content: string) =>
      interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    const match = /^taste:([a-f0-9]{16}):([1-4]|none)$/.exec(interaction.customId);
    if (!match) return void (await refuse('These options have expired.'));
    const id = match[1]!;
    const userId = interaction.user.id;
    const position = match[2] === 'none' ? null : Number(match[2]);
    const checked = this.taste.check(id, userId, position);
    if (checked.status !== 'ok') {
      await refuse(
        checked.status === 'forbidden'
          ? 'Only the person who asked for these can pick.'
          : checked.status === 'picked'
            ? 'You already picked from this set.'
            : 'These options have expired.',
      );
      return;
    }
    const { set, requester } = checked;
    const makesEmoji = requester && set.medium === 'emote' && position !== null;
    if (makesEmoji && !interaction.memberPermissions?.has(PermissionFlagsBits.CreateGuildExpressions)) {
      return void (await refuse('You need the **Create Expressions** permission to create server emojis.'));
    }
    const key = `${id}:${userId}`;
    if (this.picksInFlight.has(key)) return void (await interaction.deferUpdate());
    this.picksInFlight.add(key);
    try {
      await interaction.deferUpdate();
      let result = position === null ? 'Picked none of them.' : `Picked **${position}**.`;
      if (makesEmoji) {
        try {
          const created = await this.createGuildEmoji(interaction.guildId!, {
            name: set.emojiName!,
            image: set.options.find((option) => option.position === position)!.bytes!,
            reason: `Generated via /emote by ${interaction.user.username}`,
          });
          result = `Picked **${position}**. Created emoji ${created.format} (\`:${created.name}:\`, ID \`${created.id}\`).`;
        } catch (error) {
          await interaction.followUp({
            content: `Failed to create \`:${set.emojiName}:\`: ${errorMessage(error)}`,
            flags: MessageFlags.Ephemeral,
            allowedMentions: { parse: [] },
          });
          return;
        }
      } else if (requester && position !== null) {
        result += ` ${promptBlock(set, position)}`;
      }
      this.taste.pick(id, userId, position);
      log('option pick', { bot: this.bot.name, medium: set.medium, set: id, position, requester });
      if (this.taste.settled(id)) await interaction.editReply({ components: [] });
      await interaction.followUp({
        content: requester ? result : 'Pick saved.',
        ...(requester ? {} : { flags: MessageFlags.Ephemeral }),
        allowedMentions: { parse: [] },
      });
    } finally {
      this.picksInFlight.delete(key);
    }
  }

  private async handleRollButton(interaction: ButtonInteraction): Promise<void> {
    const match = /^roll:([a-zA-Z0-9-]{1,64}):(stop|auto|take|stage:\d+|[0-7])$/.exec(interaction.customId);
    if (!match) {
      await interaction.reply({
        content: 'This book has closed.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }
    if (match[2] === 'auto') {
      await this.handleRollAutopilotButton(interaction, match[1]!);
      return;
    }
    const stageSelection = /^stage:(\d+)$/.exec(match[2]!);
    const selection = match[2] === 'stop' ? 'stop' : match[2] === 'take' ? 'take' : Number(stageSelection?.[1] ?? match[2]);
    const originalButtons = enabledRollButtons(interaction);
    await interaction.update({ components: disabledRollButtons(interaction) });
    const ephemeral = interaction.message.flags.has(MessageFlags.Ephemeral);
    const send = (payload: RollMessagePayload) =>
      interaction.followUp({
        ...payload,
        ...(ephemeral ? { flags: MessageFlags.Ephemeral } : {}),
      });
    const sendEphemeral = (content: string) =>
      interaction.followUp({
        content,
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    const restoreButtons = async () => {
      try {
        await interaction.message.edit({ components: originalButtons });
      } catch (error) {
        log('roll buttons restore failed', { bot: this.bot.name, error: errorMessage(error) });
      }
    };
    try {
      if (selection === 'take') {
        const result = this.rollStory
          ? await this.rollStory.takeControls(match[1]!, interaction.user.id)
          : { status: 'expired' as const };
        if (result.status === 'handback') {
          await interaction.message.edit(rollBeatPayload(match[1]!, result.beat));
          return;
        }
        if (result.status === 'reader') {
          await sendEphemeral('Only the Reader can choose.');
          await restoreButtons();
          return;
        }
        if (result.status === 'expired') {
          await sendEphemeral('This book has closed.');
          return;
        }
        if (result.status === 'busy') {
          await sendEphemeral('This book is still turning.');
          await restoreButtons();
          return;
        }
        return;
      }
      const result = stageSelection
        ? await this.rollStory?.chooseStaging(match[1]!, interaction.user.id, Number(stageSelection[1])) ??
          { status: 'expired' as const }
        : await this.rollStory?.choose(match[1]!, interaction.user.id, selection as number | 'stop') ??
          { status: 'expired' as const };
      if (result.status === 'reader') {
        await sendEphemeral('Only the Reader can choose.');
        await restoreButtons();
        return;
      }
      if (result.status === 'expired') {
        await sendEphemeral('This book has closed.');
        return;
      }
      if (result.status === 'busy') {
        await sendEphemeral('This book is still turning.');
        await restoreButtons();
        return;
      }
      if (result.status === 'closed') {
        await send(rollClosingPayload(result.closing));
        return;
      }
      await send(rollBeatPayload(match[1]!, result.beat));
      if (result.closing) {
        await send(rollClosingPayload(result.closing));
      }
    } catch (error) {
      log('roll choice failed', { bot: this.bot.name, error: errorMessage(error) });
      await send({ content: 'The roll could not continue. Try again.', allowedMentions: { parse: [] } }).catch(
        (sendError) => log('roll error notification failed', { bot: this.bot.name, error: errorMessage(sendError) }),
      );
      await restoreButtons();
    }
  }

  private async handleRollAutopilotButton(interaction: ButtonInteraction, sessionId: string): Promise<void> {
    const permission = this.rollStory?.checkReader(sessionId, interaction.user.id) ?? 'expired';
    if (permission !== 'ok') {
      await interaction.reply({
        content:
          permission === 'reader'
            ? 'Only the Reader can choose.'
            : permission === 'busy'
              ? 'This book is still turning.'
              : 'This book has closed.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }
    this.rollModalOrigins.set(sessionId, {
      message: interaction.message,
      readerId: interaction.user.id,
      ephemeral: interaction.message.flags.has(MessageFlags.Ephemeral),
    });
    try {
      await interaction.showModal(rollHeadingModal(sessionId));
    } catch (error) {
      this.rollModalOrigins.delete(sessionId);
      throw error;
    }
  }

  private async handleRollHeadingModal(interaction: ModalSubmitInteraction): Promise<void> {
    const match = /^roll:([a-zA-Z0-9-]{1,64}):heading$/.exec(interaction.customId);
    if (!match) {
      await interaction.reply({
        content: 'This book has closed.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }
    const sessionId = match[1]!;
    const origin = this.rollModalOrigins.get(sessionId);
    this.rollModalOrigins.delete(sessionId);
    const heading = parseRollHeading(interaction.fields.getTextInputValue('heading'));
    if (!heading) {
      await interaction.reply({
        content: 'A heading is six digits, 0–4, one per control.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }
    if (!origin || origin.readerId !== interaction.user.id) {
      await interaction.reply({
        content: origin ? 'Only the Reader can choose.' : 'This book has closed.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }
    const permission = this.rollStory?.checkReader(sessionId, interaction.user.id) ?? 'expired';
    if (permission !== 'ok') {
      await interaction.reply({
        content:
          permission === 'reader'
            ? 'Only the Reader can choose.'
            : permission === 'busy'
              ? 'This book is still turning.'
              : 'This book has closed.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    let currentMessage = origin.message;
    let latestBeat: RollBeat | undefined;
    const send = (payload: RollMessagePayload) =>
      interaction.followUp({
        ...payload,
        ...(origin.ephemeral ? { flags: MessageFlags.Ephemeral } : {}),
      });
    const onBeat = async (update: RollAutopilotUpdate) => {
      if (update.status === 'beat') {
        latestBeat = update.beat;
        await currentMessage.edit({ components: [] }).catch((error) =>
          log('roll autopilot buttons disable failed', { bot: this.bot.name, error: errorMessage(error) }),
        );
        const payload = rollBeatPayload(sessionId, update.beat);
        payload.components = update.closing ? [] : rollFlightButtons(sessionId);
        currentMessage = (await send(payload)) as Message;
        if (update.closing) {
          await send(rollClosingPayload(update.closing));
        }
        return;
      }
      if (update.status === 'handback' && latestBeat) {
        latestBeat = update.beat;
        await currentMessage.edit(rollBeatPayload(sessionId, update.beat));
        return;
      }
      if (update.status === 'error' && latestBeat) {
        await send({
          content: 'The autopilot could not continue. The hinge is yours.',
          allowedMentions: { parse: [] },
        });
        await currentMessage.edit(rollBeatPayload(sessionId, latestBeat));
      }
    };
    const result = this.rollStory
      ? this.rollStory.startAutopilot(sessionId, interaction.user.id, heading, onBeat)
      : { status: 'expired' as const };
    if (result.status === 'started') {
      latestBeat = result.beat;
      await currentMessage.edit({ components: rollFlightButtons(sessionId) });
      await interaction.editReply({ content: 'Autopilot engaged.', allowedMentions: { parse: [] } });
      return;
    }
    if (result.status === 'handback') {
      latestBeat = result.beat;
      await currentMessage.edit(rollBeatPayload(sessionId, result.beat));
      await interaction.editReply({
        content: 'The zero digit leaves this hinge to you.',
        allowedMentions: { parse: [] },
      });
      return;
    }
    if (result.status === 'invalid') {
      await interaction.editReply({
        content: 'A heading is six digits, 0–4, one per control.',
        allowedMentions: { parse: [] },
      });
      return;
    }
    await interaction.editReply({
      content:
        result.status === 'reader'
          ? 'Only the Reader can choose.'
          : result.status === 'busy'
            ? 'This book is still turning.'
            : 'This book has closed.',
      allowedMentions: { parse: [] },
    });
  }

  private async runRollGuard(userId: string, run: () => Promise<void>): Promise<number | null> {
    const now = Date.now();
    for (const [id, cooldownUntil] of this.rollCooldowns) {
      if (cooldownUntil <= now && !this.rollsInFlight.has(id)) this.rollCooldowns.delete(id);
    }
    const cooldownUntil = this.rollCooldowns.get(userId) ?? 0;
    if (this.rollsInFlight.has(userId) || cooldownUntil > now) {
      return Math.max(1, Math.ceil((cooldownUntil - now) / 1000));
    }

    this.rollCooldowns.set(userId, now + 30_000);
    this.rollsInFlight.add(userId);
    try {
      await run();
    } finally {
      this.rollsInFlight.delete(userId);
    }
    return null;
  }

  private async handleNewsCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!this.updates) {
      await interaction.reply({
        content: 'News is turned off on this fleet.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      const limit = interaction.options.getInteger('limit') ?? undefined;
      const report = await this.updates.news(limit === undefined ? {} : { limit });
      const parts = chunk(report.markdown, DISCORD_LIMIT);
      await interaction.editReply({ content: parts[0] ?? 'No updates.', allowedMentions: { parse: [] } });
      for (const part of parts.slice(1)) {
        await interaction.followUp({ content: part, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
      }
    } catch (error) {
      log('news command failed', { error: error instanceof Error ? error.message : String(error) });
      await interaction.editReply({ content: 'News is unavailable right now.', allowedMentions: { parse: [] } });
    }
  }

  private async handleEventsCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!this.luma && !this.runEvents) {
      await interaction.reply({
        content: 'Luma is not configured on this fleet (set LUMA_API_KEY).',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }

    const context = interaction.options.getString('context')?.trim() || undefined;
    const people = interaction.options.getString('people')?.trim() || undefined;
    const location = interaction.options.getString('location')?.trim() || undefined;
    const time = interaction.options.getString('time')?.trim() || undefined;

    await interaction.deferReply();

    const channelMessages: string[] = [];
    if (interaction.channel && 'messages' in interaction.channel && typeof interaction.channel.messages?.fetch === 'function') {
      try {
        const fetched = await interaction.channel.messages.fetch({ limit: 15 });
        const ordered = [...fetched.values()].reverse();
        for (const msg of ordered) {
          const text = msg.content.trim();
          if (!text) continue;
          const author = msg.author?.displayName || msg.author?.username || 'user';
          channelMessages.push(`${author}: ${text.slice(0, 300)}`);
        }
      } catch {
        // Best-effort auto-retrieve; ignore missing history permissions.
      }
    }

    const memorySnippets: string[] = [];
    if (this.memory) {
      try {
        const namespaces = interaction.guildId
          ? [`channel:${interaction.channelId}`]
          : [`user:${interaction.user.id}`, `channel:${interaction.channelId}`];
        const query = context ?? 'event meetup salon dinner';
        const hits = this.memory.search(namespaces, { query, mode: 'hybrid', limit: 5, includeRelated: true });
        for (const hit of hits) {
          if (hit.text.trim()) memorySnippets.push(hit.text.trim().slice(0, 300));
        }
      } catch {
        // Best-effort memory auto-retrieve.
      }
    }

    const discordMentions: Record<string, { name: string; username?: string }> = {};
    if (people && interaction.guild) {
      const mentionIds = [...new Set([...people.matchAll(/<@!?(\d{17,22})>/g)].map((m) => m[1]!))];
      for (const id of mentionIds) {
        try {
          const member = await interaction.guild.members.fetch(id);
          discordMentions[id] = {
            name: member.displayName || member.user.username,
            username: member.user.username,
          };
        } catch {
          // Ignore unresolvable member mentions.
        }
      }
    }

    const replyText = async (text: string, ephemeral = false) => {
      const parts = chunk(text, DISCORD_LIMIT);
      if (ephemeral) {
        await interaction.editReply({ content: 'Sent private event details below.', allowedMentions: { parse: [] } });
        for (const part of parts) {
          await interaction.followUp({
            content: part,
            flags: MessageFlags.Ephemeral,
            allowedMentions: { parse: [] },
          });
        }
        return;
      }
      await interaction.editReply({ content: parts[0] ?? 'Done.', allowedMentions: { parse: [] } });
      for (const part of parts.slice(1)) {
        await interaction.followUp({
          content: part,
          allowedMentions: { parse: [] },
        });
      }
    };

    try {
      const input: EventsCommandInput = {
        ...(context ? { context } : {}),
        ...(people ? { people } : {}),
        ...(location ? { location } : {}),
        ...(time ? { time } : {}),
        allowAutoRetrieve: true,
        scrape: true,
        allowWrites: Boolean(interaction.guildId),
        requester: interaction.user.displayName || interaction.user.username,
        ...(channelMessages.length > 0 ? { channelMessages } : {}),
        ...(memorySnippets.length > 0 ? { memorySnippets } : {}),
        ...(Object.keys(discordMentions).length > 0 ? { discordMentions } : {}),
      };
      const result = this.runEvents
        ? await this.runEvents(input)
        : await runEventsCommand(input, { luma: this.luma! });
      await replyText(result.output, Boolean(result.ephemeral));
    } catch (error) {
      if (error instanceof LumaResolveError || error instanceof LumaApiError) {
        await replyText(error.message);
        return;
      }
      log('events command failed', { bot: this.bot.name, error: errorMessage(error) });
      await replyText('Luma request failed.');
    }
  }


  private async handleMemoryCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!this.memory) {
      await interaction.reply({ content: 'Memory is not configured.', flags: MessageFlags.Ephemeral });
      return;
    }
    const sub = interaction.options.getSubcommand();
    const defaultUserNs = `user:${interaction.user.id}`;
    const currentChannelNs = `channel:${interaction.channelId}`;
    const parentChannelId =
      interaction.channel?.isThread() && interaction.channel.parentId
        ? interaction.channel.parentId
        : interaction.channelId;
    const parentChannelNs = `channel:${parentChannelId}`;
    const rawNs = interaction.options.getString('namespace')?.trim().toLowerCase();
    const ns = rawNs || defaultUserNs;
    const isAdmin =
      interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild) ||
      interaction.memberPermissions?.has(PermissionFlagsBits.Administrator) ||
      false;
    const allowedNamespaces = new Set([defaultUserNs, currentChannelNs, parentChannelNs]);
    if (rawNs && !isAdmin && !allowedNamespaces.has(rawNs)) {
      await interaction.reply({
        content: `Namespace \`${rawNs}\` is restricted. You can only access \`${defaultUserNs}\` or the current channel namespace.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    try {
      if (sub === 'add') {
        const content = interaction.options.getString('content', true).trim();
        const instant = interaction.options.getBoolean('instant');
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const result = await this.memory.add(ns, {
          content,
          ...(instant !== null ? { dreaming: instant ? 'instant' : 'dynamic' } : {}),
        });
        await interaction.editReply(
          `Added to \`${result.namespace}\` (\`${result.docId}\`, root \`${result.root.slice(0, 12)}\`, extracted ${result.extractedCount}).`,
        );
        return;
      }
      if (sub === 'search') {
        const query = interaction.options.getString('query', true).trim();
        const mode = (interaction.options.getString('mode') ?? 'hybrid') as SearchMode;
        const namespaces = rawNs ? [rawNs] : [defaultUserNs, currentChannelNs];
        const results = this.memory.search(namespaces, { query, mode, limit: 8, includeRelated: true });
        const body = results.length
          ? results.map((r) => `- **[${r.kind}]** \`${r.vid.slice(0, 10)}\` ${r.text}`).join('\n')
          : 'No matching memories.';
        await interaction.reply({ content: body.slice(0, 1900), flags: MessageFlags.Ephemeral });
        return;
      }
      if (sub === 'profile') {
        const prof = this.memory.profile(ns);
        const lines = [
          `**Profile** \`${prof.namespace}\` (root \`${prof.root.slice(0, 12)}\`)`,
          ...(prof.static.length ? ['**Static:**', ...prof.static.slice(0, 10).map((m) => `- \`${m.vid.slice(0, 10)}\` ${m.memory}`)] : []),
          ...(prof.dynamic.length ? ['**Dynamic:**', ...prof.dynamic.slice(0, 10).map((m) => `- \`${m.vid.slice(0, 10)}\` ${m.memory}`)] : []),
        ];
        if (lines.length === 1) lines.push('No memories projected yet.');
        await interaction.reply({ content: lines.join('\n').slice(0, 1900), flags: MessageFlags.Ephemeral });
        return;
      }
      if (sub === 'forget') {
        const target = interaction.options.getString('target', true).trim();
        const apply = interaction.options.getBoolean('apply') ?? false;
        const direct = this.memory.forget(ns, [target], 'slash_forget');
        if (direct.count > 0) {
          await interaction.reply({
            content: `Forgot ${direct.count} memory(ies) in \`${direct.namespace}\` (root \`${direct.root.slice(0, 12)}\`).`,
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        const matched = this.memory.forgetMatching(ns, target, { dryRun: !apply });
        const preview = matched.matches.slice(0, 8).map((m) => `\`${m.vid.slice(0, 10)}\``).join(', ');
        await interaction.reply({
          content: apply
            ? `Forgot ${matched.count} memory(ies) in \`${matched.namespace}\` (root \`${matched.root.slice(0, 12)}\`).`
            : `Dry-run matched ${matched.count} memory(ies) in \`${matched.namespace}\`${preview ? `: ${preview}` : ''}. Pass \`apply:true\` to commit tombstone.`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      if (sub === 'root') {
        const stats = this.memory.stats(ns);
        await interaction.reply({
          content: `**DAH** \`${ns}\` · root \`${(stats.root ?? '').slice(0, 16)}\` · docs=${stats.documents} · memories=${stats.memories} · edges=${stats.edges} · steps=${stats.steps}`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply(`Memory error: ${msg}`);
      } else {
        await interaction.reply({ content: `Memory error: ${msg}`, flags: MessageFlags.Ephemeral });
      }
    }
  }

  private toGuildEmojiInfo(emoji: {
    id: string;
    name: string | null;
    animated: boolean | null;
    available?: boolean | null;
    managed?: boolean | null;
    imageURL?: () => string;
    toString(): string;
  }): GuildEmojiInfo {
    const name = emoji.name ?? emoji.id;
    const animated = emoji.animated === true;
    const format = `<${animated ? 'a' : ''}:${name}:${emoji.id}>`;
    const url =
      typeof emoji.imageURL === 'function'
        ? emoji.imageURL()
        : `https://cdn.discordapp.com/emojis/${emoji.id}.${animated ? 'gif' : 'webp'}`;
    return {
      id: emoji.id,
      name,
      animated,
      format,
      url,
      available: emoji.available !== false,
      managed: emoji.managed === true,
    };
  }

  async listGuildEmojis(guildId: string): Promise<GuildEmojiInfo[]> {
    const guild = await this.client.guilds.fetch(guildId);
    const fetched = await guild.emojis.fetch();
    return [...fetched.values()].map((emoji) => this.toGuildEmojiInfo(emoji));
  }

  async createGuildEmoji(
    guildId: string,
    opts: { name: string; image: Buffer | string; reason?: string },
  ): Promise<GuildEmojiInfo> {
    const name = validateEmojiName(opts.name);
    const guild = await this.client.guilds.fetch(guildId);
    const attachment =
      typeof opts.image === 'string'
        ? (() => fetchEmojiImage(opts.image).then(({ bytes, contentType }) => toEmojiDataUri(bytes, contentType)))()
        : toEmojiDataUri(opts.image);
    const created = await guild.emojis.create({
      attachment: await attachment,
      name,
      ...(opts.reason ? { reason: opts.reason } : {}),
    });
    return this.toGuildEmojiInfo(created);
  }

  async renameGuildEmoji(
    guildId: string,
    emojiRef: string,
    newName: string,
    reason?: string,
  ): Promise<GuildEmojiInfo> {
    const name = validateEmojiName(newName);
    const guild = await this.client.guilds.fetch(guildId);
    const fetched = await guild.emojis.fetch();
    const infos = [...fetched.values()].map((emoji) => this.toGuildEmojiInfo(emoji));
    const match = findGuildEmoji(emojiRef, infos);
    if (!match) throw new Error(`Custom emoji "${emojiRef}" not found in this server.`);
    const target = fetched.get(match.id);
    if (!target) throw new Error(`Custom emoji "${emojiRef}" not found in this server.`);
    const updated = await target.edit({ name, ...(reason ? { reason } : {}) });
    return this.toGuildEmojiInfo(updated);
  }

  async deleteGuildEmoji(guildId: string, emojiRef: string, reason?: string): Promise<GuildEmojiInfo> {
    const guild = await this.client.guilds.fetch(guildId);
    const fetched = await guild.emojis.fetch();
    const infos = [...fetched.values()].map((emoji) => this.toGuildEmojiInfo(emoji));
    const match = findGuildEmoji(emojiRef, infos);
    if (!match) throw new Error(`Custom emoji "${emojiRef}" not found in this server.`);
    const target = fetched.get(match.id);
    if (!target) throw new Error(`Custom emoji "${emojiRef}" not found in this server.`);
    const snapshot = this.toGuildEmojiInfo(target);
    await target.delete(reason);
    return snapshot;
  }

  private async fetchChannelMessage(channelId: string, messageId?: string): Promise<Message> {
    const channel = await this.client.channels.fetch(channelId);
    if (!channel || !channel.isTextBased() || !('messages' in channel)) {
      throw new Error('Channel does not support messages.');
    }
    if (messageId) {
      const trimmed = messageId.trim();
      if (!/^\d{17,22}$/.test(trimmed)) throw new Error('Invalid message ID.');
      return channel.messages.fetch(trimmed);
    }
    const recent = await channel.messages.fetch({ limit: 1 });
    const latest = recent.first();
    if (!latest) throw new Error('No messages found in this channel.');
    return latest;
  }

  async getMessageReactions(channelId: string, messageId?: string, includeUsers = false): Promise<ReactionInfo[]> {
    const message = await this.fetchChannelMessage(channelId, messageId);
    const reactions = [...message.reactions.cache.values()];
    const results: ReactionInfo[] = [];
    for (const reaction of reactions) {
      const emoji = reaction.emoji;
      const display = emoji.id
        ? `<${emoji.animated ? 'a' : ''}:${emoji.name ?? emoji.id}:${emoji.id}>`
        : (emoji.name ?? emoji.toString());
      let users: string[] | undefined;
      if (includeUsers) {
        const byId = new Map<string, string>();
        const hasNormal = reaction.countDetails ? reaction.countDetails.normal > 0 : true;
        const hasBurst = (reaction.countDetails?.burst ?? 0) > 0;
        let fetchedAny = false;
        if (hasNormal) {
          const normalUsers = await reaction.users
            .fetch({ type: ReactionType.Normal, limit: 25 })
            .catch(() => null);
          if (normalUsers) {
            fetchedAny = true;
            for (const [id, u] of normalUsers.entries()) byId.set(u.id ?? id, u.username);
          }
        }
        if (hasBurst) {
          const burstUsers = await reaction.users
            .fetch({ type: ReactionType.Burst, limit: 25 })
            .catch(() => null);
          if (burstUsers) {
            fetchedAny = true;
            for (const [id, u] of burstUsers.entries()) byId.set(u.id ?? id, u.username);
          }
        }
        if (fetchedAny) {
          users = [...byId.values()];
        }
      }
      results.push({
        emoji: display,
        id: emoji.id ?? null,
        name: emoji.name ?? null,
        animated: emoji.animated === true,
        count: reaction.count,
        me: reaction.me,
        ...(users ? { users } : {}),
      });
    }
    return results;
  }

  async reactToMessage(
    channelId: string,
    messageId: string | undefined,
    emojiInput: string,
  ): Promise<{ emoji: string; messageId: string }> {
    const message = await this.fetchChannelMessage(channelId, messageId);
    const guildEmojis = message.guildId ? await this.listGuildEmojis(message.guildId).catch(() => []) : [];
    const { identifier, display } = resolveEmoji(emojiInput, guildEmojis);
    await message.react(identifier);
    return { emoji: display, messageId: message.id };
  }

  async unreactFromMessage(
    channelId: string,
    messageId: string | undefined,
    emojiInput: string,
    userId?: string,
  ): Promise<{ emoji: string; messageId: string }> {
    const message = await this.fetchChannelMessage(channelId, messageId);
    const guildEmojis = message.guildId ? await this.listGuildEmojis(message.guildId).catch(() => []) : [];
    const { identifier, id, display } = resolveEmoji(emojiInput, guildEmojis, { allowBareId: true });
    const targetUserId = userId ?? this.client.user?.id;
    if (!targetUserId) throw new Error('Bot user is not ready.');
    const lookupKey = id ?? identifier;
    const reaction =
      message.reactions.resolve(lookupKey) ??
      [...message.reactions.cache.values()].find((r) =>
        id ? r.emoji.id === id : r.emoji.name === identifier || r.emoji.toString() === display,
      );
    if (!reaction) {
      throw new Error(`Reaction ${display} was not found on message \`${message.id}\`.`);
    }
    await reaction.users.remove(targetUserId);
    const resolvedDisplay = reaction.emoji.id
      ? `<${reaction.emoji.animated ? 'a' : ''}:${reaction.emoji.name ?? reaction.emoji.id}:${reaction.emoji.id}>`
      : display;
    return { emoji: resolvedDisplay, messageId: message.id };
  }

  async verifyRequester(guildId: string, userId: string): Promise<boolean> {
    try {
      const guild = await this.client.guilds.fetch(guildId);
      await guild.members.fetch(userId);
      return true;
    } catch {
      return false;
    }
  }

  async verifyChannel(guildId: string, channelId: string): Promise<boolean> {
    try {
      await this.directiveChannel(guildId, channelId);
      return true;
    } catch {
      return false;
    }
  }

  async hasPermission(
    guildId: string,
    userId: string,
    permission: DiscordPermission,
    channelId?: string,
  ): Promise<boolean> {
    const guild = await this.client.guilds.fetch(guildId);
    const member = await guild.members.fetch(userId);
    const bit = (PermissionFlagsBits as unknown as Record<string, bigint>)[permission];
    if (bit === undefined) return false;
    const readOnly = permission === 'ViewChannel' || permission === 'ReadMessageHistory';
    if (!readOnly && member.isCommunicationDisabled()) return false;
    if (!channelId) return member.permissions.has(bit);
    const channel = await guild.channels.fetch(channelId);
    if (!channel || channel.guildId !== guildId || !('permissionsFor' in channel)) return false;
    const permissions = channel.permissionsFor(member);
    if (channel.type === ChannelType.PrivateThread && permissions?.has(PermissionFlagsBits.ManageThreads) !== true) {
      const joined = await channel.members.fetch({ member: userId }).then(() => true, () => false);
      if (!joined) return false;
    }
    return permissions?.has(PermissionFlagsBits.ViewChannel) === true && permissions.has(bit);
  }

  async channelManagePermission(guildId: string, channelId: string): Promise<DiscordPermission> {
    const channel = await this.directiveChannel(guildId, channelId);
    return channel.isThread() ? 'ManageThreads' : 'ManageChannels';
  }

  async isPublicChannel(guildId: string, channelId: string): Promise<boolean> {
    const guild = await this.client.guilds.fetch(guildId);
    const channel = await this.directiveChannel(guildId, channelId);
    if (channel.type === ChannelType.PrivateThread || !('permissionsFor' in channel)) return false;
    return channel.permissionsFor(guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel) === true;
  }

  async sendPermission(guildId: string, channelId: string): Promise<DiscordPermission> {
    const channel = await this.directiveChannel(guildId, channelId);
    return channel.isThread() ? 'SendMessagesInThreads' : 'SendMessages';
  }

  async isBotMessage(guildId: string, channelId: string, messageId: string): Promise<boolean> {
    const message = await this.directiveMessage(guildId, channelId, messageId);
    return message.author.id === this.client.user?.id;
  }

  async canManageRole(guildId: string, userId: string, roleId: string): Promise<boolean> {
    const guild = await this.client.guilds.fetch(guildId);
    const requester = await guild.members.fetch(userId);
    const role = await guild.roles.fetch(roleId);
    if (!role || role.id === guild.id) return false;
    return requester.id === guild.ownerId || role.position < requester.roles.highest.position;
  }

  async canCreateRole(guildId: string, userId: string): Promise<boolean> {
    const guild = await this.client.guilds.fetch(guildId);
    const requester = await guild.members.fetch(userId);
    return requester.id === guild.ownerId || requester.roles.highest.position > 1;
  }

  async canManageMember(guildId: string, userId: string, targetId: string): Promise<boolean> {
    const guild = await this.client.guilds.fetch(guildId);
    if (targetId === guild.ownerId || targetId === this.client.user?.id) return false;
    const requester = await guild.members.fetch(userId);
    const target = await guild.members.fetch(targetId).catch(() => null);
    if (!target) return true;
    return requester.id === guild.ownerId || target.roles.highest.position < requester.roles.highest.position;
  }

  private async directiveChannel(guildId: string, channelId: string) {
    const guild = await this.client.guilds.fetch(guildId);
    const channel = await guild.channels.fetch(channelId);
    if (!channel || channel.guildId !== guildId) throw new Error('channel is not in the turn guild');
    return channel;
  }

  private async directiveMessage(guildId: string, channelId: string, messageId: string): Promise<Message> {
    const channel = await this.directiveChannel(guildId, channelId);
    if (!channel.isTextBased() || !('messages' in channel)) throw new Error('channel does not support messages');
    return channel.messages.fetch(messageId);
  }

  async execute(guildId: string, userId: string, directive: DiscordDirective): Promise<string> {
    const guild = await this.client.guilds.fetch(guildId);
    if (directive.op === 'send') {
      const channel = await this.directiveChannel(guildId, directive.channelId);
      if (!channel.isSendable()) throw new Error('channel is not sendable');
      const options = { content: directive.content, allowedMentions: { parse: [] as const } };
      const message = directive.replyTo
        ? await (await this.directiveMessage(guildId, directive.channelId, directive.replyTo)).reply(options)
        : await channel.send(options);
      return `Sent message ${message.id} in <#${directive.channelId}>`;
    }
    if (directive.op === 'edit') {
      const message = await this.directiveMessage(guildId, directive.channelId, directive.messageId);
      if (message.author.id !== this.client.user?.id) throw new Error('message is not owned by this bot');
      await message.edit({ content: directive.content, allowedMentions: { parse: [] } });
      return `Edited message ${directive.messageId} in <#${directive.channelId}>`;
    }
    if (directive.op === 'delete') {
      const message = await this.directiveMessage(guildId, directive.channelId, directive.messageId);
      if (message.author.id !== this.client.user?.id) {
        const requester = await guild.members.fetch(userId);
        const channel = await this.directiveChannel(guildId, directive.channelId);
        const canManage =
          'permissionsFor' in channel &&
          channel.permissionsFor(requester)?.has(PermissionFlagsBits.ManageMessages) === true;
        if (!canManage) throw new Error('ManageMessages is required to delete another member’s message');
      }
      await message.delete();
      return `Deleted message ${directive.messageId} in <#${directive.channelId}>`;
    }
    if (directive.op === 'read') {
      const channel = await this.directiveChannel(guildId, directive.channelId);
      if (!channel.isTextBased() || !('messages' in channel)) throw new Error('channel does not support messages');
      const messages = await channel.messages.fetch({
        limit: directive.limit,
        ...(directive.before ? { before: directive.before } : {}),
        ...(directive.after ? { after: directive.after } : {}),
      });
      const lines = [...messages.values()].map((message) =>
        `- ${message.author.username} | ${message.id} | ${message.createdAt.toISOString()} | ${message.content.slice(0, 300)}`,
      );
      return lines.length ? `Read ${lines.length} messages in <#${directive.channelId}>:\n${lines.join('\n')}` : `No messages in <#${directive.channelId}>`;
    }
    if (directive.op === 'pin' || directive.op === 'unpin') {
      const message = await this.directiveMessage(guildId, directive.channelId, directive.messageId);
      if (directive.op === 'pin') await message.pin();
      else await message.unpin();
      return `${directive.op === 'pin' ? 'Pinned' : 'Unpinned'} message ${directive.messageId}`;
    }
    if (directive.op === 'react' || directive.op === 'unreact') {
      const result =
        directive.op === 'react'
          ? await this.reactToMessage(directive.channelId, directive.messageId, directive.emoji)
          : await this.unreactFromMessage(directive.channelId, directive.messageId, directive.emoji);
      return `${directive.op === 'react' ? 'Reacted' : 'Removed reaction'} ${result.emoji} on ${result.messageId}`;
    }
    if (directive.op === 'create-thread') {
      const channel = await this.directiveChannel(guildId, directive.channelId);
      const archive = (directive.autoArchiveMinutes ?? 1440) as 60 | 1440 | 4320 | 10080;
      let thread;
      if (directive.messageId) {
        thread = await (await this.directiveMessage(guildId, directive.channelId, directive.messageId)).startThread({
          name: directive.name,
          autoArchiveDuration: archive,
        });
      } else if (channel.type === ChannelType.GuildText) {
        thread = await channel.threads.create({ name: directive.name, autoArchiveDuration: archive });
      } else {
        throw new Error('channel cannot create a public thread without a message');
      }
      return `Created thread <#${thread.id}>`;
    }
    if (directive.op === 'archive-thread' || directive.op === 'lock-thread') {
      const channel = await this.directiveChannel(guildId, directive.threadId);
      if (!channel.isThread()) throw new Error('channel is not a thread');
      if (directive.op === 'archive-thread') await channel.setArchived(true);
      else if (channel.archived) {
        await channel.edit({ archived: false, locked: true });
        await channel.setArchived(true);
      } else await channel.setLocked(true);
      return `${directive.op === 'archive-thread' ? 'Archived' : 'Locked'} thread <#${directive.threadId}>`;
    }
    if (directive.op === 'list-channels') {
      const channels = await guild.channels.fetch();
      const requester = await guild.members.fetch(userId);
      return [...channels.values()]
        .filter((channel) => channel !== null)
        .filter(
          (channel) =>
            channel.permissionsFor(requester).has(PermissionFlagsBits.ViewChannel) &&
            channel.permissionsFor(guild.roles.everyone).has(PermissionFlagsBits.ViewChannel),
        )
        .map((channel) => `- ${channel.id} | ${channel.name} | ${channel.type} | ${channel.parentId ?? '-'}`)
        .join('\n') || 'No channels found';
    }
    if (directive.op === 'create-channel') {
      const types = {
        text: ChannelType.GuildText,
        voice: ChannelType.GuildVoice,
        category: ChannelType.GuildCategory,
        forum: ChannelType.GuildForum,
      } as const;
      const channel = await guild.channels.create({
        name: directive.name,
        type: types[directive.type],
        ...(directive.parentId ? { parent: directive.parentId } : {}),
        ...(directive.topic !== undefined ? { topic: directive.topic } : {}),
      });
      return `Created channel <#${channel.id}>`;
    }
    if (directive.op === 'edit-channel') {
      const channel = await this.directiveChannel(guildId, directive.channelId);
      await channel.edit({
        ...(directive.name ? { name: directive.name } : {}),
        ...(directive.topic !== undefined ? { topic: directive.topic } : {}),
        ...(directive.parentId ? { parent: directive.parentId } : {}),
      });
      return `Updated channel <#${directive.channelId}>`;
    }
    if (directive.op === 'delete-channel') {
      const channel = await this.directiveChannel(guildId, directive.channelId);
      await channel.delete();
      return `Deleted channel ${directive.channelId}`;
    }
    if (directive.op === 'list-roles') {
      const roles = await guild.roles.fetch();
      return [...roles.values()]
        .map((role) => `- ${role.id} | ${role.name} | position ${role.position}`)
        .join('\n') || 'No roles found';
    }
    if (directive.op === 'create-role') {
      const requester = await guild.members.fetch(userId);
      const role = await guild.roles.create({
        name: directive.name,
        ...(directive.color !== undefined ? { color: directive.color } : {}),
        ...(directive.mentionable !== undefined ? { mentionable: directive.mentionable } : {}),
        ...(directive.hoist !== undefined ? { hoist: directive.hoist } : {}),
        ...(requester.id === guild.ownerId ? {} : { position: requester.roles.highest.position - 1 }),
      });
      return `Created role **${role.name}** (${role.id})`;
    }
    if (directive.op === 'edit-role') {
      const role = await guild.roles.fetch(directive.roleId);
      if (!role) throw new Error('role not found');
      await role.edit({
        ...(directive.name ? { name: directive.name } : {}),
        ...(directive.color !== undefined ? { color: directive.color } : {}),
        ...(directive.mentionable !== undefined ? { mentionable: directive.mentionable } : {}),
        ...(directive.hoist !== undefined ? { hoist: directive.hoist } : {}),
      });
      return `Updated role ${directive.roleId}`;
    }
    if (directive.op === 'delete-role') {
      const role = await guild.roles.fetch(directive.roleId);
      if (!role) throw new Error('role not found');
      await role.delete();
      return `Deleted role ${directive.roleId}`;
    }
    if (directive.op === 'add-role' || directive.op === 'remove-role') {
      const member = await guild.members.fetch(directive.userId);
      const role = await guild.roles.fetch(directive.roleId);
      if (!role) throw new Error('role not found');
      if (directive.op === 'add-role') await member.roles.add(role);
      else await member.roles.remove(role);
      return `${directive.op === 'add-role' ? 'Added' : 'Removed'} role ${role.name} for ${directive.userId}`;
    }
    if (directive.op === 'member') {
      const member = await guild.members.fetch(directive.userId);
      const roles = member.roles.cache.filter((role) => role.id !== guild.id).map((role) => role.name);
      return `Member ${directive.userId}: roles ${roles.join(', ') || '(none)'}; joined ${member.joinedAt?.toISOString() ?? 'unknown'}`;
    }
    if (directive.op === 'timeout') {
      const member = await guild.members.fetch(directive.userId);
      await member.timeout(directive.minutes * 60_000, directive.reason);
      return `Timed out ${directive.userId} for ${directive.minutes} minutes`;
    }
    if (directive.op === 'kick') {
      const member = await guild.members.fetch(directive.userId);
      await member.kick(directive.reason);
      return `Kicked ${directive.userId}`;
    }
    if (directive.op === 'ban') {
      await guild.members.ban(directive.userId, {
        ...(directive.reason !== undefined ? { reason: directive.reason } : {}),
        ...(directive.deleteMessageSeconds !== undefined
          ? { deleteMessageSeconds: directive.deleteMessageSeconds }
          : {}),
      });
      return `Banned ${directive.userId}`;
    }
    if (directive.op === 'unban') {
      await guild.members.unban(directive.userId);
      return `Unbanned ${directive.userId}`;
    }
    return 'Discord error: unsupported operation';
  }

  private async handleEmoteCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const sub = interaction.options.getSubcommand(false);
    if (!sub) {
      if (!interaction.guildId) {
        await interaction.reply({
          content: 'Server emoji commands only work inside a server.',
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return;
      }
      if (!interaction.memberPermissions?.has(PermissionFlagsBits.CreateGuildExpressions)) {
        await interaction.reply({
          content: 'You need the **Create Expressions** permission to create server emojis.',
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return;
      }
      if (!interaction.appPermissions?.has(PermissionFlagsBits.CreateGuildExpressions)) {
        await interaction.reply({
          content: 'I need the **Create Expressions** permission to create server emojis.',
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return;
      }
      if (!this.generateEmote) {
        await interaction.reply({
          content: '/emote generation is not configured (OPENROUTER_API_KEY is missing).',
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return;
      }
      if (!interaction.appPermissions?.has(PermissionFlagsBits.AttachFiles)) {
        await interaction.reply({
          content: 'I need the **Attach Files** permission to show emoji options.',
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return;
      }
      const rawSlug = interaction.options.getString('name', true);
      let slug: { name: string; concept: string };
      try {
        slug = normalizeEmojiSlug(rawSlug);
      } catch (error) {
        await interaction.reply({
          content: errorMessage(error),
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return;
      }
      const scope = await this.optionScope(interaction.channelId);
      if (!this.reserveOptions('emote', scope, interaction.user.id)) {
        await interaction.reply({ content: DAILY_LIMIT_MESSAGE, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
        return;
      }
      await interaction.deferReply();
      try {
        const generated = await this.generateEmote({
          slug: rawSlug,
          onStage: (stage) => {
            const label = stage === 'tulip' ? '🌷 Drafting' : '🎨 Generating';
            void interaction.editReply({ content: label, allowedMentions: { parse: [] } }).catch(() => {});
          },
        });
        const { options } = generated;
        if (options.length === 1) {
          const created = await this.createGuildEmoji(interaction.guildId, {
            name: generated.name,
            image: options[0]!.bytes,
            reason: `Generated via /emote by ${interaction.user.username} (${generated.model})`,
          });
          await interaction.editReply({
            content: `Only one option rendered, so I created it: ${created.format} (\`:${created.name}:\`, ID \`${created.id}\`).`,
            allowedMentions: { parse: [] },
          });
          return;
        }
        const set = this.taste.open({
          medium: 'emote',
          request: generated.concept,
          requesterId: interaction.user.id,
          ...scope,
          model: generated.model,
          emojiName: generated.name,
          options,
        });
        await interaction.editReply({
          content: optionSummary(set, `\`:${generated.name}:\``),
          files: options.map((option, index) => ({
            attachment: option.bytes,
            name: imageFileName(index + 1, option.contentType),
          })),
          components: optionRows(set),
          allowedMentions: { parse: [] },
        });
      } catch (error) {
        await interaction.editReply({
          content: `Failed to generate \`:${slug.name}:\`: ${errorMessage(error)}`,
          allowedMentions: { parse: [] },
        });
      }
      return;
    }
    const guildWrite = sub === 'create' || sub === 'rename' || sub === 'delete';
    const messageOp = sub === 'react' || sub === 'unreact' || sub === 'reactions';
    if (messageOp && interaction.guildId) {
      if (!interaction.memberPermissions?.has(PermissionFlagsBits.ReadMessageHistory)) {
        await interaction.reply({
          content: 'You need the **Read Message History** permission to access message reactions here.',
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return;
      }
    }
    if (sub === 'list' || guildWrite) {
      if (!interaction.guildId) {
        await interaction.reply({
          content: 'Server emoji commands only work inside a server.',
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return;
      }
      if (guildWrite) {
        const requiredPerm =
          sub === 'create'
            ? PermissionFlagsBits.CreateGuildExpressions
            : PermissionFlagsBits.ManageGuildExpressions;
        const permLabel = sub === 'create' ? 'Create Expressions' : 'Manage Expressions';
        if (!interaction.memberPermissions?.has(requiredPerm)) {
          await interaction.reply({
            content: `You need the **${permLabel}** permission to ${sub === 'create' ? 'create' : 'modify'} server emojis.`,
            flags: MessageFlags.Ephemeral,
            allowedMentions: { parse: [] },
          });
          return;
        }
        if (!interaction.appPermissions?.has(requiredPerm)) {
          await interaction.reply({
            content: `I need the **${permLabel}** permission to ${sub === 'create' ? 'create' : 'modify'} server emojis.`,
            flags: MessageFlags.Ephemeral,
            allowedMentions: { parse: [] },
          });
          return;
        }
      }
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      if (sub === 'list') {
        const emojis = await this.listGuildEmojis(interaction.guildId!);
        const parts = chunk(formatGuildEmojiTable(emojis), DISCORD_LIMIT);
        await interaction.editReply({ content: parts[0]!, allowedMentions: { parse: [] } });
        for (const part of parts.slice(1)) {
          await interaction.followUp({ content: part, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
        }
        return;
      }
      if (sub === 'create') {
        const name = interaction.options.getString('name', true);
        const attachment = interaction.options.getAttachment('image');
        const url = interaction.options.getString('url');
        const source = attachment?.url ?? url;
        if (!source) {
          await interaction.editReply({
            content: 'Provide either an `image` attachment or a public HTTPS `url`.',
            allowedMentions: { parse: [] },
          });
          return;
        }
        const created = await this.createGuildEmoji(interaction.guildId!, {
          name,
          image: source,
          reason: `Created via /emote by ${interaction.user.username}`,
        });
        await interaction.editReply({
          content: `Created emoji ${created.format} (\`:${created.name}:\`, ID \`${created.id}\`).`,
          allowedMentions: { parse: [] },
        });
        return;
      }
      if (sub === 'rename') {
        const emojiRef = interaction.options.getString('emoji', true);
        const newName = interaction.options.getString('name', true);
        const updated = await this.renameGuildEmoji(
          interaction.guildId!,
          emojiRef,
          newName,
          `Renamed via /emote by ${interaction.user.username}`,
        );
        await interaction.editReply({
          content: `Renamed emoji to ${updated.format} (\`:${updated.name}:\`, ID \`${updated.id}\`).`,
          allowedMentions: { parse: [] },
        });
        return;
      }
      if (sub === 'delete') {
        const emojiRef = interaction.options.getString('emoji', true);
        const deleted = await this.deleteGuildEmoji(
          interaction.guildId!,
          emojiRef,
          `Deleted via /emote by ${interaction.user.username}`,
        );
        await interaction.editReply({
          content: `Deleted emoji \`:${deleted.name}:\` (ID \`${deleted.id}\`).`,
          allowedMentions: { parse: [] },
        });
        return;
      }
      if (sub === 'react') {
        const emoji = interaction.options.getString('emoji', true);
        const messageId = interaction.options.getString('message') ?? undefined;
        const result = await this.reactToMessage(interaction.channelId, messageId, emoji);
        await interaction.editReply({
          content: `Reacted with ${result.emoji} on message \`${result.messageId}\`.`,
          allowedMentions: { parse: [] },
        });
        return;
      }
      if (sub === 'unreact') {
        const emoji = interaction.options.getString('emoji', true);
        const messageId = interaction.options.getString('message') ?? undefined;
        const result = await this.unreactFromMessage(interaction.channelId, messageId, emoji);
        await interaction.editReply({
          content: `Removed reaction ${result.emoji} from message \`${result.messageId}\`.`,
          allowedMentions: { parse: [] },
        });
        return;
      }
      if (sub === 'reactions') {
        const messageId = interaction.options.getString('message') ?? undefined;
        const reactions = await this.getMessageReactions(interaction.channelId, messageId, true);
        const parts = chunk(formatReactionsTable(reactions), DISCORD_LIMIT);
        await interaction.editReply({ content: parts[0]!, allowedMentions: { parse: [] } });
        for (const part of parts.slice(1)) {
          await interaction.followUp({ content: part, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
        }
        return;
      }
    } catch (error) {
      await interaction.editReply({
        content: errorMessage(error),
        allowedMentions: { parse: [] },
      });
    }
  }

  private async handleWalletCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const sub = interaction.options.getSubcommand(true);
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const show = (
      content: string,
      files: { attachment: Buffer; name: string }[] = [],
      components: ActionRowBuilder<ButtonBuilder>[] = [],
    ) => interaction.editReply({ content, files, components, attachments: [], allowedMentions: { parse: [] } });
    if (!this.wallet) {
      await show('/wallet is not enabled on this daemon.');
      return;
    }
    try {
      if (sub === 'disconnect') {
        const { removed, notified } = await this.wallet.disconnect(interaction.user.id);
        if (!removed) await show('No wallet is linked.');
        else if (notified) await show('Wallet unlinked.');
        else await show('Wallet unlinked here, but it could not be told. Remove Disco in your wallet app too.');
        return;
      }
      this.wallet.assertAllowed(interaction.user.id);
      if (interaction.guildId === null) {
        await show(`Run /wallet ${sub} in a server channel, not a DM. Only you will see the reply.`);
        return;
      }
      if (sub === 'pay') {
        const url = interaction.options.getString('url', true);
        const payment = await this.wallet.payments.request(url, interaction.user.id);
        await show(formatPaymentRequest(payment), [], paymentButtons(payment.id));
        return;
      }
      if (sub === 'invest') {
        const { autoinvest } = this.wallet;
        const ticker = interaction.options.getString('ticker');
        const budgetUsd = interaction.options.getNumber('usd');
        if (!ticker) {
          await show(autoinvest.status(), [], scheduleButtons(autoinvest));
          return;
        }
        if (budgetUsd === null) {
          await show('Add `usd`, the amount of USDC to spend.');
          return;
        }
        const run = await autoinvest.request({ ticker, budgetUsd }, interaction.user.id);
        await show(autoinvest.formatRequest(run), [], investButtons(run.id));
        return;
      }
      if (sub === 'retrieve') {
        const { autoinvest } = this.wallet;
        const run = await autoinvest.requestRetrieve(
          interaction.options.getString('ticker', true),
          interaction.user.id,
          interaction.options.getString('address'),
        );
        await show(autoinvest.formatRequest(run), [], investButtons(run.id, 'Approve and sell'));
        return;
      }
      if (sub === 'balance') {
        await show(await this.wallet.chains.balances(interaction.options.getString('chain')));
        return;
      }
      if (sub === 'receive') {
        const found = this.wallet.chains.receive(interaction.options.getString('chain'));
        await show(found.map(({ chain, address }) => `**${chain}**: \`${address}\``).join('\n'));
        return;
      }
      if (sub === 'status') {
        const info = await this.wallet.status(interaction.user.id);
        await show(info ? formatWalletInfo(info) : 'No wallet is linked. Run `/wallet connect`.');
        return;
      }
      const { uri, linked } = await this.wallet.connect(interaction.user.id);
      // Awaited after delivery so the outcome always replaces the pairing link.
      linked.catch(() => {});
      const link = [
        `\`\`\`\n${uri}\n\`\`\``,
        `It expires <t:${Math.floor((Date.now() + PAIRING_TTL_MS) / 1000)}:R>. Do not share it.`,
      ].join('\n');
      try {
        const qr = await QRCode.toBuffer(uri, { width: 512, margin: 4 });
        await show(
          `Scan this with your wallet app and approve the connection.\nOn your phone? Copy this link into the WalletConnect screen of your wallet:\n${link}`,
          [{ attachment: qr, name: 'walletconnect.png' }],
        );
      } catch {
        await show(
          `The QR code could not be sent. Copy this link into the WalletConnect screen of your wallet:\n${link}`,
        );
      }
      await show(formatWalletInfo(await linked));
    } catch (error) {
      await show(`/wallet ${sub} failed: ${errorMessage(error)}`);
    }
  }

  /** Posts an x402 payment this bot wants to make; an allowed person must approve it. */
  async requestPayment(channelId: string, url: string): Promise<PaymentRecord> {
    if (!this.wallet || !this.client.user) throw new Error('/wallet is not enabled on this daemon.');
    const channel = await this.client.channels.fetch(channelId);
    if (!channel?.isSendable() || channel.isDMBased()) throw new Error('Payments can only be requested in a server channel.');
    const payment = await this.wallet.payments.request(url, this.client.user.id);
    await channel.send({
      content: formatPaymentRequest(payment),
      components: paymentButtons(payment.id),
      allowedMentions: { parse: [] },
    });
    return payment;
  }

  async requestHost(channelId: string, command: string, keys: string[]): Promise<HostRecord> {
    if (!this.host || !this.client.user) throw new Error('host commands are not configured');
    const channel = await this.client.channels.fetch(channelId);
    if (!channel?.isSendable() || channel.isDMBased()) {
      throw new Error('Host commands can only be requested in a server channel.');
    }
    const request = this.host.request(command, keys, this.client.user.id, channelId);
    const message = await channel.send({
      content: hostRequestContent(request, this.host.origin.replace(/\/+$/, '')),
      components: hostButtons(request.id),
      allowedMentions: { parse: [] },
    });
    this.host.setMessage(request.id, message.id);
    return request;
  }

  async editHostRequest(record: HostRecord): Promise<boolean> {
    if (!record.channelId || !record.messageId || !record.result) return false;
    const channel = await this.client.channels.fetch(record.channelId);
    if (!channel?.isSendable() || channel.isDMBased()) return false;
    const message = await channel.messages.fetch(record.messageId);
    if (message.author.id !== this.client.user?.id) return false;
    await message.edit({
      content: hostResultContent(record),
      components: [],
      allowedMentions: { parse: [] },
    });
    return true;
  }

  /** Posts a ticker purchase this bot wants to make; an allowed person must approve it. */
  async requestInvest(channelId: string, request: InvestRequest): Promise<InvestRecord> {
    if (!this.wallet || !this.client.user) throw new Error('/wallet is not enabled on this daemon.');
    const channel = await this.client.channels.fetch(channelId);
    if (!channel?.isSendable() || channel.isDMBased()) throw new Error('Purchases can only be requested in a server channel.');
    const run = await this.wallet.autoinvest.request(request, this.client.user.id);
    await channel.send({
      content: this.wallet.autoinvest.formatRequest(run),
      components: investButtons(run.id),
      allowedMentions: { parse: [] },
    });
    return run;
  }

  private async handleInvestButton(interaction: ButtonInteraction): Promise<void> {
    const match = /^invest:(?:(approve|cancel):([0-9a-f-]{36})|(pause|resume))$/.exec(interaction.customId);
    if (!this.wallet || !match) return;
    const [, action, id, toggle] = match as unknown as [string, 'approve' | 'cancel', string, 'pause' | 'resume' | undefined];
    const { autoinvest } = this.wallet;
    const refuse = (content: string) =>
      interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    try {
      this.wallet.assertAllowed(interaction.user.id);
    } catch (error) {
      await refuse(errorMessage(error));
      return;
    }
    if (interaction.guildId === null) {
      await refuse('Purchases can only be approved in a server channel.');
      return;
    }
    if (toggle) {
      autoinvest.setPaused(toggle === 'pause', interaction.user.id);
      await interaction.update({
        content: autoinvest.status(),
        components: scheduleButtons(autoinvest),
        allowedMentions: { parse: [] },
      });
      return;
    }
    if (action === 'cancel') {
      if (autoinvest.cancel(id, interaction.user.id)) {
        await interaction.update({ content: 'Cancelled.', components: [], allowedMentions: { parse: [] } });
      } else {
        await refuse('This can no longer be cancelled.');
      }
      return;
    }
    await interaction.update({ content: 'Working…', components: [], allowedMentions: { parse: [] } });
    let content: string;
    try {
      content = autoinvest.formatResult(await autoinvest.approve(id, interaction.user.id));
    } catch (error) {
      content = errorMessage(error);
    }
    await interaction.editReply({ content, allowedMentions: { parse: [] } });
  }

  private async handlePaymentButton(interaction: ButtonInteraction): Promise<void> {
    const match = /^pay:(approve|cancel):([0-9a-f-]{36})$/.exec(interaction.customId);
    if (!this.wallet || !match) return;
    const [, action, id] = match as unknown as [string, 'approve' | 'cancel', string];
    const refuse = (content: string) =>
      interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    try {
      this.wallet.assertAllowed(interaction.user.id);
    } catch (error) {
      await refuse(errorMessage(error));
      return;
    }
    if (interaction.guildId === null) {
      await refuse('Payments can only be approved in a server channel.');
      return;
    }
    if (action === 'cancel') {
      if (this.wallet.payments.cancel(id, interaction.user.id)) {
        await interaction.update({ content: 'Payment cancelled.', components: [], allowedMentions: { parse: [] } });
      } else {
        await refuse('This payment can no longer be cancelled.');
      }
      return;
    }
    await interaction.update({ content: 'Paying…', components: [], allowedMentions: { parse: [] } });
    let result: PaymentResult;
    try {
      result = await this.wallet.payments.approve(id, interaction.user.id);
    } catch (error) {
      await interaction.editReply({ content: errorMessage(error), allowedMentions: { parse: [] } });
      return;
    }
    const content = formatPaymentResult(result);
    const { file } = result;
    if (!file || file.bytes.length === 0) {
      await interaction.editReply({ content, allowedMentions: { parse: [] } });
      return;
    }
    if (file.bytes.length <= MAX_PAID_FILE_BYTES) {
      try {
        await interaction.editReply({
          content,
          files: [{ attachment: file.bytes, name: file.name }],
          allowedMentions: { parse: [] },
        });
        return;
      } catch (error) {
        log('paid file upload failed', { bot: this.bot.name, error: errorMessage(error) });
      }
    }
    await interaction.editReply({
      content: `${content}\nThe file could not be attached here.`,
      allowedMentions: { parse: [] },
    });
  }

  private async handleHostButton(interaction: ButtonInteraction): Promise<void> {
    const match = /^host:(deny|enroll):([0-9a-f-]{36})$/.exec(interaction.customId);
    if (!match) return;
    const action = match[1]!;
    const id = match[2]!;
    const refuse = (content: string) =>
      interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    if (!this.host) {
      await refuse('Host commands are not configured.');
      return;
    }
    if (!this.host.isAllowed(interaction.user.id)) {
      await refuse('This account is not allowed to manage host commands.');
      return;
    }
    if (interaction.guildId === null) {
      await refuse('Host command controls are only available in a server channel.');
      return;
    }
    if (action === 'enroll') {
      try {
        const token = this.host.issueEnrollToken(interaction.user.id);
        await interaction.reply({
          content: `One-time passkey setup link (10 min, only for you): ${this.host.origin.replace(/\/+$/, '')}/host/enroll#t=${token}`,
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
      } catch (error) {
        await refuse(errorMessage(error));
      }
      return;
    }
    if (action === 'deny') {
      try {
        this.host.deny(id, interaction.user.id);
      } catch (error) {
        await refuse(errorMessage(error));
        return;
      }
      await interaction.update({
        content: `Host command denied by <@${interaction.user.id}>.`,
        components: [],
        allowedMentions: { parse: [] },
      });
      return;
    }
  }

  private async handleHostCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const refuse = (content: string) =>
      interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    if (!this.host) {
      await refuse('Host commands are not enabled on this daemon.');
      return;
    }
    if (!this.host.isAllowed(interaction.user.id)) {
      await refuse('You are not allowed to request host commands.');
      return;
    }
    if (interaction.guildId === null) {
      await refuse('Host commands work in server channels only.');
      return;
    }

    const sub = interaction.options.getSubcommand(true);
    if (sub === 'run') {
      const command = interaction.options.getString('command', true);
      const keys = (interaction.options.getString('keys') ?? '')
        .split(',')
        .map((key) => key.trim())
        .filter(Boolean);
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      try {
        const request = await this.requestHost(interaction.channelId, command, keys);
        await interaction.editReply({
          content: `Approval card posted (\`${request.id}\`). It runs only after passkey approval.`,
          allowedMentions: { parse: [] },
        });
      } catch (error) {
        if (error instanceof HostError) {
          await interaction.editReply({
            content: `Host command refused: ${error.message}`,
            allowedMentions: { parse: [] },
          });
          return;
        }
        await this.interactionError(interaction, error);
      }
      return;
    }
    if (sub === 'status') {
      const id = interaction.options.getString('id', true);
      const request = this.host.get(id);
      if (!request || request.channelId !== interaction.channelId) {
        await refuse(`Host request \`${id}\` was not found in this channel.`);
        return;
      }
      await interaction.reply({
        content: formatHostStatus(request),
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }
  }

  private async handleChatInput(interaction: ChatInputCommandInteraction): Promise<void> {
    if (interaction.commandName === 'emote') {
      await this.handleEmoteCommand(interaction);
      return;
    }

    if (interaction.commandName === 'explore') {
      const sub = typeof interaction.options.getSubcommand === 'function' ? interaction.options.getSubcommand(false) : null;
      if (sub === 'stop') {
        await this.handleStopCommand(interaction);
      } else {
        await this.handleExploreCommand(interaction);
      }
      return;
    }

    if (interaction.commandName === 'stop') {
      await this.handleStopCommand(interaction);
      return;
    }

    if (interaction.commandName === 'analyse') {
      await this.handleAnalyseCommand(interaction);
      return;
    }

    if (interaction.commandName === 'events' || interaction.commandName === 'event') {
      await this.handleEventsCommand(interaction);
      return;
    }

    if (interaction.commandName === 'memory') {
      await this.handleMemoryCommand(interaction);
      return;
    }

    if (
      interaction.commandName === 'explain' ||
      interaction.commandName === 'check' ||
      interaction.commandName === 'confirm'
    ) {
      await this.handleAnalyzeCommand(interaction);
      return;
    }

    if (interaction.commandName === 'research') {
      const mode = interaction.options.getString('mode');
      if (mode === 'explain' || mode === 'confirm' || mode === 'check') {
        await this.handleAnalyzeCommand(interaction, mode);
        return;
      }
      await this.handleResearchCommand(interaction);
      return;
    }

    if (interaction.commandName === 'investigate') {
      await this.handleResearchCommand(interaction, 'investigate');
      return;
    }

    if (interaction.commandName === 'build') {
      await this.handleBuildCommand(interaction);
      return;
    }
    if (interaction.commandName === 'news') {
      await this.handleNewsCommand(interaction);
      return;
    }
    if (interaction.commandName === 'issue') {
      await this.handleIssueCommand(interaction);
      return;
    }
    if (interaction.commandName === 'wallet') {
      await this.handleWalletCommand(interaction);
      return;
    }
    if (interaction.commandName === 'host') {
      await this.handleHostCommand(interaction);
      return;
    }

    if (interaction.commandName === 'ask' || interaction.commandName === 'simulate') {
      if (interaction.commandName === 'simulate' && !interaction.guildId) {
        await interaction.reply({
          content: 'Simulations work in servers only.',
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return;
      }
      const thread = interaction.channel?.isThread() ? interaction.channel : null;
      const sendPermission = thread
        ? PermissionFlagsBits.SendMessagesInThreads
        : PermissionFlagsBits.SendMessages;
      if (!interaction.appPermissions.has(sendPermission)) {
        await interaction.reply({
          content: "I can't post in this channel.",
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return;
      }
      const prompt = interaction.options.getString('prompt', true);
      const attachment = interaction.options.getAttachment('image');
      await interaction.reply({
        content: `> ${prompt}`.slice(0, 1900),
        allowedMentions: { parse: [] },
      });
      let parsed: ParseResult | null = null;
      if (this.parse) {
        try {
          parsed = await parseFirstUrl(prompt, this.parse);
        } catch {}
      }
      if (parsed) {
        const canAttach = interaction.appPermissions?.has(PermissionFlagsBits.AttachFiles) ?? false;
        const title = Array.from(parsed.title);
        const displayTitle = title.length > 150 ? `${title.slice(0, 149).join('')}…` : parsed.title;
        try {
          await interaction.followUp({
            content: `Parsed ${displayTitle} (${parsed.pages.length} pages)`,
            allowedMentions: { parse: [] },
            ...(canAttach
              ? { files: [{ attachment: Buffer.from(parsed.markdown, 'utf8'), name: contextFileName(parsed) }] }
              : {}),
          });
        } catch (error) {
          log('parsed page follow-up failed', { bot: this.bot.name, error: errorMessage(error) });
        }
      }
      const envelope = slashEnvelope(this.bot.name, {
          id: interaction.id,
          guildId: interaction.guildId,
          channelId: interaction.channelId,
          parentId: thread?.parentId ?? null,
          isThread: thread !== null,
          userId: interaction.user.id,
          userName: interaction.user.username,
          prompt,
          ...(interaction.commandName === 'simulate' ? { task: 'simulation' as const } : {}),
          ...(attachment
            ? {
                attachment: {
                  name: attachment.name,
                  url: attachment.url,
                  contentType: attachment.contentType ?? undefined,
                },
              }
            : {}),
        });
      if (parsed) {
        envelope.context = {
          url: parsed.url,
          title: parsed.title,
          markdown: capUtf8Text(parsed.markdown, 64 * 1024),
        };
      }
      this.onMessage(envelope, true);
      return;
    }

    if (interaction.commandName === 'voice' || interaction.commandName === 'join' || interaction.commandName === 'leave') {
      const voiceAction =
        interaction.commandName === 'voice'
          ? (interaction.options.getSubcommand(true) as 'join' | 'leave')
          : interaction.commandName;
      if (!interaction.guildId) {
        await interaction.reply({
          content: 'Voice works in servers only.',
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return;
      }
      await interaction.deferReply();
      const member =
        interaction.member instanceof GuildMember
          ? interaction.member
          : await interaction.guild?.members.fetch(interaction.user.id).catch(() => null);
      let answered = false;
      const say = async (content: string) => {
        const reply = await interaction.editReply({ content, allowedMentions: { parse: [] } });
        answered = true;
        return reply;
      };
      try {
        await this.voiceCommand(voiceAction, interaction.guildId, member ?? null, say);
      } catch (error) {
        log('interaction error', {
          bot: this.bot.name,
          command: interaction.commandName,
          error: errorMessage(error),
        });
        if (!answered) await say('The voice command could not be completed.');
      }
      return;
    }

    if (interaction.commandName === 'roll') {
      const scene = interaction.options.getString('scene')?.trim() ?? '';
      if (!scene) {
        await interaction.reply({
          content: 'Give me a scene to roll.',
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return;
      }
      await interaction.deferReply();
      let initial = true;
      const send = (payload: RollMessagePayload) => {
        if (initial) {
          initial = false;
          return interaction.editReply(payload);
        }
        return interaction.followUp(payload);
      };
      const retryAfter = await this.runRollGuard(interaction.user.id, () =>
        this.startRollStory(send, interaction.user.id, scene),
      );
      if (retryAfter !== null) {
        await interaction.editReply({
          content: rollBlockedMessage(retryAfter),
          allowedMentions: { parse: [] },
        });
      }
      return;
    }

    if (interaction.commandName === 'video') {
      const prompt = interaction.options.getString('prompt', true).trim();
      const selectedStyle = interaction.options.getString('style');
      const input: VideoInput = {
        text: prompt,
        ...(selectedStyle ? { style: selectedStyle as VideoInput['style'] } : {}),
      };
      const reply: VideoReply = async (content, ephemeral = false) =>
        interaction.reply({
          content,
          ...(ephemeral ? { flags: MessageFlags.Ephemeral } : {}),
          allowedMentions: { parse: [] },
        });
      const acknowledge = () => reply(`Producing ${input.style ?? 'auto'} video…`);
      await this.runVideoRequest(interaction.user.id, input, interaction.channelId, acknowledge, reply);
      return;
    }

    if (interaction.commandName === 'image') {
      const prompt = interaction.options.getString('prompt', true).trim();
      const selectedStyle = interaction.options.getString('style');
      const input: ImageInput = {
        text: prompt,
        ...(selectedStyle ? { style: selectedStyle as ImageInput['style'] } : {}),
      };
      const reply: VideoReply = async (content, ephemeral = false) =>
        interaction.reply({
          content,
          ...(ephemeral ? { flags: MessageFlags.Ephemeral } : {}),
          allowedMentions: { parse: [] },
        });
      const acknowledge = () => reply(`Producing ${input.style ?? 'auto'} image…`);
      await this.runImageRequest(interaction.user.id, input, interaction.channelId, acknowledge, reply);
      return;
    }

    await interaction.reply({
      content: 'Unknown command.',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  private async handleIssueCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const linear = this.linear;
    const options = interaction.options;
    const subcommand = options.getSubcommand();
    const actor = { name: interaction.user.globalName ?? interaction.user.username, discordId: interaction.user.id };

    if (subcommand === 'create' || subcommand === 'comment') {
      if (!linear || (subcommand === 'create' && !linear.teamKey)) {
        await interaction.reply({
          content: "Linear isn't configured.",
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return;
      }

      const isComment = subcommand === 'comment';
      const identifier = isComment ? options.getString('issue', true).trim().toUpperCase() : null;
      if (identifier !== null && !ISSUE_ID.test(identifier)) {
        await interaction.reply({
          content: 'Invalid Linear issue ID.',
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return;
      }

      await interaction.deferReply();
      try {
        if (isComment) {
          const body = options.getString('text', true);
          const result = linear.ops
            ? await linear.ops.comment(actor, identifier!, body)
            : await linear.client.comment(identifier!, `${body}\n\n— ${actor.name} via Discord`);
          await interaction.editReply({
            content: `Commented on **${identifier}**: <${result.url}>`,
            allowedMentions: { parse: [] },
          });
        } else {
          const title = options.getString('title', true);
          const description = options.getString('description') ?? '';
          const result = linear.ops
            ? await linear.ops.createIssue(actor, { teamKey: linear.teamKey!, title, description })
            : await linear.client.createIssue({
                teamKey: linear.teamKey!,
                title,
                description: `${description}\n\n— filed from Discord by ${actor.name}`,
              });
          await interaction.editReply({
            content: `Created **${result.identifier}**: <${result.url}>`,
            allowedMentions: { parse: [] },
          });
        }
      } catch (error) {
        log('Linear request failed', {
          bot: this.bot.name,
          command: `issue ${subcommand}`,
          error: errorMessage(error),
        });
        await interaction.editReply({ content: 'Linear request failed.', allowedMentions: { parse: [] } });
      }
      return;
    }

    await interaction.deferReply();
    if (!linear?.ops) {
      await interaction.editReply({ content: "Linear isn't configured.", allowedMentions: { parse: [] } });
      return;
    }

    let content: string;
    try {
      if (subcommand === 'view') {
        content = formatIssue(await linear.ops.view(issueIdentifier(options.getString('issue', true))));
      } else if (subcommand === 'search') {
        const query = options.getString('query');
        const team = options.getString('team');
        const status = options.getString('status');
        const assignee = options.getString('assignee');
        const label = options.getString('label');
        content = formatRows(await linear.ops.search({
          ...(query !== null ? { term: query } : {}),
          ...(team !== null ? { team } : {}),
          ...(status !== null ? { state: status } : {}),
          ...(assignee !== null ? { assignee } : {}),
          ...(label !== null ? { label } : {}),
        }));
      } else if (subcommand === 'update') {
        const identifier = issueIdentifier(options.getString('issue', true));
        const changes: IssueChanges = {};
        const status = options.getString('status');
        const assignee = nullableName(options.getString('assignee'));
        const priority = options.getString('priority');
        const addLabels = splitLabels(options.getString('add-labels'));
        const removeLabels = splitLabels(options.getString('remove-labels'));
        const title = options.getString('title');
        const description = options.getString('description');
        const project = nullableName(options.getString('project'));
        const cycle = nullableNumber(options.getString('cycle'), 'cycle');
        const dueDate = nullableName(options.getString('due'));
        const estimate = nullableNumber(options.getString('estimate'), 'estimate');
        const parent = nullableName(options.getString('parent'));
        if (status !== null) changes.state = status;
        if (assignee !== undefined) changes.assignee = assignee;
        if (priority !== null) {
          changes.priority = ({ none: 0, urgent: 1, high: 2, medium: 3, low: 4 } as const)[
            priority.toLowerCase() as 'none' | 'urgent' | 'high' | 'medium' | 'low'
          ];
          if (changes.priority === undefined) throw new Error('Invalid priority.');
        }
        if (addLabels?.length) changes.addLabels = addLabels;
        if (removeLabels?.length) changes.removeLabels = removeLabels;
        if (title !== null) changes.title = title;
        if (description !== null) changes.description = description;
        if (project !== undefined) changes.project = project;
        if (cycle !== undefined) changes.cycle = cycle;
        if (dueDate !== undefined) changes.dueDate = dueDate;
        if (estimate !== undefined) changes.estimate = estimate;
        if (parent !== undefined) changes.parent = parent === null ? null : issueIdentifier(parent);
        content = formatWriteResult(await linear.ops.update(actor, identifier, changes));
      } else if (subcommand === 'edit-comment') {
        const result = await linear.ops.editComment(actor, options.getString('comment', true), options.getString('text', true));
        content = `Comment edited: <${result.url}>`;
      } else if (subcommand === 'archive' || subcommand === 'unarchive') {
        const identifier = issueIdentifier(options.getString('issue', true));
        const result = subcommand === 'archive'
          ? await linear.ops.archive(actor, identifier)
          : await linear.ops.unarchive(actor, identifier);
        content = formatWriteResult(result);
      } else if (subcommand === 'projects') {
        content = formatProjects(await linear.ops.projects());
      } else if (subcommand === 'cycles') {
        const team = options.getString('team') ?? linear.teamKey;
        if (!team) throw new LinearResolveError('A team is required to list cycles.');
        content = formatCycles(await linear.ops.cycles(team));
      } else if (subcommand === 'docs') {
        content = formatDocs(await linear.ops.docs(options.getString('query') ?? undefined));
      } else {
        throw new Error('Unknown Linear operation.');
      }
    } catch (error) {
      if (error instanceof LinearResolveError) {
        content = error.message;
      } else {
        log('Linear request failed', {
          bot: this.bot.name,
          command: `issue ${subcommand}`,
          error: errorMessage(error),
        });
        content = 'Linear request failed.';
      }
    }
    const chunks = chunk(content);
    await interaction.editReply({ content: chunks[0] ?? 'Linear request failed.', allowedMentions: { parse: [] } });
    for (const part of chunks.slice(1)) {
      await interaction.followUp({ content: part, allowedMentions: { parse: [] } });
    }
  }

  private linearIntentRequest(message: Message): string {
    const botId = this.client.user?.id;
    const withUserNames = message.content.replace(/<@!?(\d+)>/g, (mention, id: string) => {
      if (id === botId) return mention;
      const member = message.mentions.members?.get(id);
      const user = message.mentions.users?.get(id);
      const name = member?.displayName ?? user?.globalName ?? user?.username;
      return name ? `@${name}` : mention;
    });
    return stripMentions(withUserNames);
  }

  private async handleNaturalLinearWrite(message: Message, request: string): Promise<void> {
    const linear = this.linear;
    if (!linear?.ops || !linear.plan) return;
    request = this.linearIntentRequest(message);
    const validationText = stripMentions(message.content);
    if (linearWriteUsers.has(message.author.id)) {
      await message.reply({ content: 'A Linear update is already running for you.', allowedMentions: { parse: [] } });
      return;
    }
    linearWriteUsers.add(message.author.id);
    try {
      const requester = message.member?.displayName ?? message.author.globalName ?? message.author.username;
      let planned: LinearIntentOp[] | null = null;
      try {
        planned = await linear.plan(request, { today: todayInSydney(), requester }, validationText);
      } catch (error) {
        log('Linear intent planning failed', { bot: this.bot.name, error: errorMessage(error) });
      }
      if (!planned?.length) {
        if (message.reference?.messageId) {
          void this.resolveMentionedReply(message, message.reference.messageId).catch(() => {});
        } else {
          this.onMessage(toEnvelope(this.bot.name, message), true);
        }
        return;
      }

      const status = await message.reply({ content: 'Updating Linear…', allowedMentions: { parse: [] } });
      const actor = { name: requester, discordId: message.author.id };
      const lines: string[] = [];
      for (const operation of planned) {
        try {
          if (operation.op === 'update') {
            lines.push(formatWriteResult(await linear.ops.update(actor, operation.issue, operation.changes)));
          } else if (operation.op === 'archive') {
            lines.push(formatWriteResult(await linear.ops.archive(actor, operation.issue)));
          } else if (operation.op === 'unarchive') {
            lines.push(formatWriteResult(await linear.ops.unarchive(actor, operation.issue)));
          } else {
            const result = await linear.ops.comment(actor, operation.issue, operation.text);
            lines.push(`**${operation.issue}**: comment added <${result.url}>`);
          }
        } catch (error) {
          lines.push(`**${operation.issue}**: ${errorMessage(error)}`);
        }
      }
      const chunks = chunk(lines.join('\n'));
      await status.edit({ content: chunks[0] ?? 'Linear request failed.', allowedMentions: { parse: [] } });
      for (const part of chunks.slice(1)) {
        await message.reply({ content: part, allowedMentions: { parse: [] } });
      }
    } finally {
      linearWriteUsers.delete(message.author.id);
    }
  }

  private async handleExploreCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!interaction.guildId) {
      await interaction.reply({
        content: 'DMs already reply to every message.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }
    if (this.voice.has(interaction.guildId)) {
      await interaction.reply({
        content: 'Cruise control is unavailable in voice mode.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }
    const channel = interaction.channel;
    const thread = channel?.isThread() ? channel : null;
    const routeProbe = slashEnvelope(this.bot.name, {
      id: interaction.id,
      guildId: interaction.guildId,
      channelId: interaction.channelId,
      parentId: thread?.parentId ?? interaction.channelId,
      isThread: thread !== null,
      userId: interaction.user.id,
      userName: interaction.user.username,
      prompt: '',
    });
    if (this.routesWithoutMention(routeProbe)) {
      await interaction.reply({
        content: 'This channel already replies to every message.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }
    if (!this.exploreThreads) {
      await interaction.reply({
        content: 'Cruise control is unavailable.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }

    const permissions = interaction.appPermissions;
    if (
      !channel ||
      !channel.isTextBased() ||
      channel.isThread() ||
      !channel.isSendable() ||
      permissions?.has(PermissionFlagsBits.SendMessages) !== true ||
      permissions?.has(PermissionFlagsBits.CreatePublicThreads) !== true ||
      permissions?.has(PermissionFlagsBits.SendMessagesInThreads) !== true
    ) {
      await interaction.reply({
        content: "I can't create an explore thread in this channel.",
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }

    const topic = interaction.options.getString('topic')?.trim() ?? '';
    const subject = topic || 'Explore';
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    let starter: Message | null = null;
    let threadId: string;
    try {
      starter = await channel.send({
        content: topic ? `Explore: ${topic}` : 'Cruise control is on.',
        allowedMentions: { parse: [] },
      });
      let name = fallbackThreadName(subject);
      if (this.nameThread) {
        try {
          name = await this.nameThread(subject);
        } catch {
          name = fallbackThreadName(subject);
        }
      }
      const thread = await starter.startThread({ name: name.slice(0, 100), autoArchiveDuration: 1440 });
      threadId = thread.id;
      this.exploreThreads.startExploreThread({
        threadId,
        bot: this.bot.name,
        guildId: interaction.guildId,
        startedBy: interaction.user.id,
        lastActivity: Date.now(),
      });
    } catch (error) {
      if (starter) await starter.delete().catch(() => {});
      await interaction.editReply({
        content: `Couldn't create explore thread: ${errorMessage(error)}`,
        allowedMentions: { parse: [] },
      });
      return;
    }

    await interaction.editReply({
      content: `Cruise control on. <#${threadId}>`,
      allowedMentions: { parse: [] },
    });
  }

  private async handleStopCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const channel = interaction.channel;
    const thread = channel?.isThread() ? channel : null;
    const threadId = thread?.id ?? null;
    const exploreThreads = this.exploreThreads;
    const exploreThread = threadId ? exploreThreads?.getExploreThread(threadId) : null;
    if (!threadId || !exploreThread || !exploreThreads) {
      await interaction.reply({
        content: 'No cruise control here.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }
    const routeProbe = slashEnvelope(this.bot.name, {
      id: interaction.id,
      guildId: interaction.guildId,
      channelId: threadId,
      parentId: thread?.parentId ?? threadId,
      isThread: true,
      userId: interaction.user.id,
      userName: interaction.user.username,
      prompt: 'stop',
    });
    if (exploreThread.bot === this.bot.name && this.routesWithoutMention(routeProbe)) {
      await interaction.reply({
        content: "This channel always replies; cruise control can't be turned off here.",
        allowedMentions: { parse: [] },
      });
      return;
    }
    exploreThreads.stopExploreThread(threadId);
    await interaction.reply({
      content: 'Cruise control off. Mention me to continue.',
      allowedMentions: { parse: [] },
    });
  }

  private async handleResearchCommand(
    interaction: ChatInputCommandInteraction,
    command: 'research' | 'investigate' = 'research',
  ): Promise<void> {
    const runner = command === 'investigate' ? this.investigate : this.research;
    const label = command === 'investigate' ? 'Investigation' : 'Research';
    if (command === 'investigate' && !runner) {
      await interaction.reply({
        content: "Abliteration isn't configured.",
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }
    const requestedIssue = interaction.options.getString('issue');
    const issue = requestedIssue === null ? null : requestedIssue.trim().toUpperCase();
    if (issue !== null && !ISSUE_ID.test(issue)) {
      await interaction.reply({
        content: 'Invalid Linear issue ID.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }

    await interaction.deferReply();
    const canStartThread = canStartResearchThread(interaction);
    let researchResult: {
      subject: string;
      report: string;
      chunks: string[];
      namePromise: Promise<string>;
      context?: ParsedTextResult['context'];
    };
    const requestedDepth = interaction.options.getString('depth');
    const depth = requestedDepth === 'quick' || requestedDepth === 'deep' ? requestedDepth : 'deep';
    try {
      if (!runner) throw new Error('research unavailable');
      const subject = interaction.options.getString('subject', true).trim();
      const namePromise = canStartThread && this.nameThread
        ? this.nameThread(subject)
        : Promise.resolve(fallbackThreadName(subject));
      void namePromise.catch(() => {});
      const result = await runner(subject, { depth });
      const report = result.text;
      const chunks = chunk(report, DISCORD_LIMIT);
      if (chunks.length === 0) throw new Error('empty research response');
      researchResult = { subject, report, chunks, namePromise, ...(result.context ? { context: result.context } : {}) };
    } catch {
      log(`${command} failed`, { bot: this.bot.name, command });
      await interaction.editReply({ content: `${label} failed.`, allowedMentions: { parse: [] } });
      return;
    }
    const { subject, report, chunks, namePromise, context } = researchResult;
    const canAttach = context
      ? interaction.appPermissions?.has(PermissionFlagsBits.AttachFiles) ?? false
      : false;

    const sendReplyChunks = async () => {
      await interaction.editReply({
        content: chunks[0]!,
        allowedMentions: { parse: [] },
        ...(canAttach && context
          ? { files: [{ attachment: Buffer.from(context.markdown, 'utf8'), name: context.fileName }] }
          : {}),
      });
      for (const part of chunks.slice(1)) {
        await interaction.followUp({ content: part, allowedMentions: { parse: [] } });
      }
    };
    const sendFollowUpChunks = async () => {
      for (const part of chunks) {
        await interaction.followUp({ content: part, allowedMentions: { parse: [] } });
      }
    };
    let sendLinearStatus = (content: string) =>
      interaction.followUp({ content, allowedMentions: { parse: [] } });
    if (!canStartThread) {
      await sendReplyChunks();
    } else {
      try {
        await interaction.editReply({
          content: `**${label}:** ${stripMentions(subject).slice(0, 150)} — full report in thread`,
          allowedMentions: { parse: [] },
        });
        const message = await interaction.fetchReply();
        let threadName = fallbackThreadName(subject);
        try {
          threadName = await namePromise;
        } catch {
          threadName = fallbackThreadName(subject);
        }
        const thread = await message.startThread({
          name: threadName.slice(0, 100),
          autoArchiveDuration: 1440,
        });
        try {
          await thread.send({
            files: [
              {
                attachment: Buffer.from(report, 'utf8'),
                name: command === 'investigate' ? investigateFileName(subject) : researchFileName(subject),
              },
              ...(canAttach && context
                ? [{ attachment: Buffer.from(context.markdown, 'utf8'), name: context.fileName }]
                : []),
            ],
          });
          for (const part of chunks) {
            await thread.send({ content: part, allowedMentions: { parse: [] } });
          }
          sendLinearStatus = (content: string) =>
            thread.send({ content, allowedMentions: { parse: [] } });
        } catch {
          await interaction.followUp({ content: 'Thread posting failed.', allowedMentions: { parse: [] } });
          await sendFollowUpChunks();
        }
      } catch {
        await sendReplyChunks();
      }
    }
    if (issue && this.linear) {
      let comment: { url: string };
      try {
        const actor = { name: interaction.user.globalName ?? interaction.user.username, discordId: interaction.user.id };
        comment = this.linear.ops
          ? await this.linear.ops.comment(actor, issue, report)
          : await this.linear.client.comment(issue, `${report}\n\n— requested by ${actor.name} via Discord`);
      } catch (error) {
        log(`${command} Linear comment failed`, { bot: this.bot.name, issue, error: errorMessage(error) });
        await sendLinearStatus('Linear comment failed.');
        return;
      }
      await sendLinearStatus(`Posted to **${issue}**: <${comment.url}>`);
    }
  }

  private async handleBuildCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const builds = this.githubBuilds;
    if (!builds) {
      await interaction.reply({
        content: "GitHub builds aren't configured.",
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }
    const repo = interaction.options.getString('repo')?.trim() ?? '';
    if (!repo) {
      await interaction.reply({
        content: 'Specify a `repo` (owner/repo) for `/build`.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }
    const task = interaction.options.getString('task', true);
    const thread = interaction.channel?.isThread() ? interaction.channel : null;
    const envelope: Envelope = {
      id: `${this.bot.name}:build:${interaction.id}`,
      bot: this.bot.name,
      guildId: interaction.guildId,
      channelId: interaction.channelId,
      parentChannelId: thread?.parentId ?? interaction.channelId,
      threadId: thread?.id ?? null,
      userId: interaction.user.id,
      userName: interaction.user.username,
      text: task,
      attachments: [],
      hops: 0,
    };
    const status = await builds.start(
      { repo, task, username: interaction.user.username, channelId: interaction.channelId, envelope },
      () =>
        interaction.reply({
          content: `Building on ${repo}…`,
          allowedMentions: { parse: [] },
        }),
    );
    if (status.status === 'started') return;
    const content =
      status.status === 'busy'
        ? 'A build is already running.'
        : status.status === 'unconfigured'
          ? "GitHub builds aren't configured."
          : `Allowed repos: ${status.allowed.join(', ') || '(none)'}`;
    await interaction.reply({
      content,
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  private async handleAnalyseCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!this.analyse) {
      await interaction.reply({
        content: 'Notebook analysis is not configured (set APPS_PUBLISH_TOKEN to enable Activities).',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const subject = interaction.options.getString('subject', true).trim();
    const target = interaction.options.getString('target')?.trim() || undefined;
    const attachment = interaction.options.getAttachment('data');
    await interaction.deferReply();
    try {
      let dataName: string | undefined;
      let dataContent: string | undefined;
      if (attachment) {
        if (attachment.size > 256 * 1024) {
          await interaction.editReply('Attached data file must be 256 KB or smaller.');
          return;
        }
        const res = await fetch(attachment.url, { signal: AbortSignal.timeout(15_000) });
        if (!res.ok) throw new Error(`attachment download failed (${res.status})`);
        dataName = attachment.name;
        dataContent = await res.text();
      }
      const stageLabels: Record<AnalyseStage, string> = {
        resolving: 'Resolving target context…',
        germinating: 'Germinating reactive notebook…',
        repairing: 'Repairing notebook validation errors…',
        publishing: 'Publishing notebook Activity…',
      };
      const notebook = await this.analyse(
        {
          subject,
          ...(target ? { target } : {}),
          ...(dataName ? { dataName } : {}),
          ...(dataContent ? { dataContent } : {}),
        },
        {
          onProgress: async (stage) => {
            try {
              await interaction.editReply(stageLabels[stage]);
            } catch {
              // Ignore transient progress edit errors.
            }
          },
        },
      );
      if (this.setChannelApp && interaction.channelId) {
        try {
          await this.setChannelApp(interaction.channelId, notebook.id);
        } catch (error) {
          log('channel app bind failed', {
            bot: this.bot.name,
            channel: interaction.channelId,
            appId: notebook.id,
            error: errorMessage(error),
          });
        }
      }
      let activities = false;
      try {
        const fetchApp = this.client.application?.fetch();
        if (fetchApp) {
          const application = await Promise.race([
            fetchApp,
            new Promise<undefined>((resolve) => {
              const t = setTimeout(() => resolve(undefined), 3_000);
              t.unref?.();
            }),
          ]);
          if (application?.flags.has(ApplicationFlagsBitField.Flags.Embedded)) activities = true;
        }
      } catch {
        activities = false;
      }
      await interaction.editReply({
        content: `**${notebook.title}** — ${notebook.summary} (${notebook.cells} cells)\n${notebook.url}`,
        components: [launchRow(notebook, activities)],
      });
    } catch (error) {
      log('analyse failed', {
        bot: this.bot.name,
        user: interaction.user.id,
        error: errorMessage(error),
      });
      try {
        await interaction.editReply(`Notebook analysis failed: ${errorMessage(error)}`);
      } catch (replyError) {
        log('analyse error reply failed', {
          bot: this.bot.name,
          user: interaction.user.id,
          error: errorMessage(replyError),
        });
      }
    }
  }

  private async handleAnalyzeCommand(
    interaction: ChatInputCommandInteraction,
    modeOverride?: 'explain' | 'confirm' | 'check',
  ): Promise<void> {
    const command = modeOverride ?? interaction.commandName;
    if (!this.analyze) {
      await interaction.reply({
        content: `/${command} isn't configured.`,
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }

    if (modeOverride) {
      if (interaction.options.getString('issue')) {
        await interaction.reply({
          content: 'The `issue` option is only supported when `mode` is `research`.',
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return;
      }
      if ((command === 'explain' || command === 'check') && interaction.options.getString('depth')) {
        await interaction.reply({
          content: 'The `depth` option is only supported when `mode` is `research` or `confirm`.',
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return;
      }
    }

    const input = modeOverride
      ? interaction.options.getString('subject', true)
      : command === 'confirm'
        ? interaction.options.getString('claim', true)
        : interaction.options.getString('target', true);
    const depth = command === 'confirm' && interaction.options.getString('depth') === 'deep' ? 'deep' : 'quick';
    await interaction.deferReply();
    try {
      const output =
        command === 'explain'
          ? await this.analyze.explain(input)
          : command === 'check'
            ? await this.analyze.check(input)
            : await this.analyze.confirm(input, { depth });
      const chunks = chunk(output.text, DISCORD_LIMIT);
      if (chunks.length === 0) throw new Error('empty analysis response');
      const canAttach = output.context
        ? interaction.appPermissions?.has(PermissionFlagsBits.AttachFiles) ?? false
        : false;
      await interaction.editReply({
        content: chunks[0]!,
        allowedMentions: { parse: [] },
        ...(canAttach && output.context
          ? { files: [{ attachment: Buffer.from(output.context.markdown, 'utf8'), name: output.context.fileName }] }
          : {}),
      });
      for (const part of chunks.slice(1)) {
        await interaction.followUp({ content: part, allowedMentions: { parse: [] } });
      }
    } catch (error) {
      const label = command[0]!.toUpperCase() + command.slice(1);
      log(`${command} failed`, { bot: this.bot.name, error: errorMessage(error) });
      await interaction.editReply({ content: `${label} failed.`, allowedMentions: { parse: [] } });
    }
  }

  private async runVideoRequest(
    userId: string,
    input: VideoInput,
    channelId: string,
    acknowledge: () => Promise<unknown>,
    reply: VideoReply,
  ): Promise<void> {
    if (!input.text.trim()) {
      await reply('Give me a prompt for the video.', true);
      return;
    }
    if (!this.video) {
      await reply('video needs OPENROUTER_API_KEY', true);
      return;
    }
    if (!(await this.canGenerateMedia(channelId, reply))) return;
    const scope = await this.optionScope(channelId);
    const blocked = await this.runVideoGuard(userId, async () => {
      if (!this.reserveOptions('video', scope, userId)) return void (await reply(DAILY_LIMIT_MESSAGE, true));
      await acknowledge();
      try {
        const result = await this.video!(input);
        log('video', {
          bot: this.bot.name,
          style: result.style,
          model: result.model,
          duration: result.duration,
          options: result.options.length,
          bytes: result.options.reduce((sum, option) => sum + option.bytes.length, 0),
        });
        await this.deliverVideos(channelId, result, { request: input.text, requesterId: userId, ...scope });
      } catch (error) {
        log('video failed', {
          bot: this.bot.name,
          style: input.style ?? 'auto',
          error: errorMessage(error),
        });
        await this.sendChannelMessage(channelId, `video failed: ${errorMessage(error)}`).catch((sendError) =>
          log('video delivery failed', { bot: this.bot.name, error: errorMessage(sendError) }),
        );
      }
    });
    if (blocked) await reply(videoBlockedMessage(blocked), true);
  }

  private async runVideoGuard(userId: string, run: () => Promise<void>): Promise<VideoGuardBlock | null> {
    const now = Date.now();
    for (const [id, cooldownUntil] of BotClient.videoCooldowns) {
      if (cooldownUntil <= now && !BotClient.videoUsers.has(id)) BotClient.videoCooldowns.delete(id);
    }
    const cooldownUntil = BotClient.videoCooldowns.get(userId) ?? 0;
    if (BotClient.videoUsers.has(userId) || cooldownUntil > now) {
      return {
        kind: 'user',
        retryAfter: Math.max(1, Math.ceil((cooldownUntil > now ? cooldownUntil - now : 60_000) / 1000)),
      };
    }
    if (!BotClient.reserveVideoSlot()) return { kind: 'fleet' };

    BotClient.videoUsers.add(userId);
    try {
      await run();
    } finally {
      BotClient.videoUsers.delete(userId);
      BotClient.releaseVideoSlot();
      BotClient.videoCooldowns.set(userId, Date.now() + 60_000);
    }
    return null;
  }

  private async deliverVideos(
    channelId: string,
    result: VideoOptionsResult,
    owner: Pick<NewOptionSet, 'request' | 'requesterId' | 'guildId' | 'persist'>,
  ): Promise<void> {
    const set = this.taste.open({
      medium: 'video',
      ...owner,
      model: result.model,
      style: result.style,
      options: result.options.map(({ label, prompt }) => ({ label, prompt })),
    });
    await this.postVideoOptions(channelId, set, `Video (${result.style}, ${result.model})`, result.options);
  }

  private async postVideoOptions(
    channelId: string,
    set: OptionSet,
    heading: string,
    clips: { label: string; bytes: Buffer }[],
  ): Promise<void> {
    if (clips.every((clip) => clip.bytes.length <= MAX_VIDEO_ATTACHMENT_BYTES)) {
      try {
        await this.postOptions(
          channelId,
          set,
          heading,
          clips.map((clip, index) => ({ attachment: clip.bytes, name: `option-${index + 1}.mp4` })),
        );
        return;
      } catch (error) {
        if (!isTooLarge(error) || !this.publishVideos) throw error;
      }
    }
    if (!this.publishVideos) throw new Error('the clips were too large to attach; app publishing is disabled');
    const app = await this.publishVideos(clips);
    await this.setChannelApp?.(channelId, app.id);
    await this.postOptions(channelId, set, heading, [], app.url);
    await this.sendLaunch(channelId, app);
  }

  private async postOptions(
    channelId: string,
    set: OptionSet,
    heading: string,
    files: OptionFile[],
    url?: string,
  ): Promise<void> {
    const channel = await this.client.channels.fetch(channelId);
    if (!channel?.isSendable()) throw new Error(`channel ${channelId} is not sendable`);
    const only = set.options.length === 1;
    const content = only ? `${heading}: only one option rendered. ${promptBlock(set, 1)}` : optionSummary(set, heading);
    await channel.send({
      content: url ? `${content}\n${url}` : content,
      files,
      components: optionRows(set),
      allowedMentions: { parse: [] },
    });
  }

  /** Posts a set made through the HTTP hook, so critics can pick from it in Discord. */
  async postHookOptions(channelId: string, set: OptionSet, files: { label: string; bytes: Buffer; contentType: string }[]): Promise<void> {
    if (set.medium === 'video') return this.postVideoOptions(channelId, set, 'Video', files);
    await this.postOptions(
      channelId,
      set,
      'Image',
      files.map((file, index) => ({ attachment: file.bytes, name: imageFileName(index + 1, file.contentType) })),
    );
  }

  private async sendChannelMessage(channelId: string, content: string): Promise<void> {
    const channel = await this.client.channels.fetch(channelId);
    if (!channel?.isSendable()) throw new Error(`channel ${channelId} is not sendable`);
    for (const part of chunk(content, DISCORD_LIMIT)) {
      await channel.send({ content: part, allowedMentions: { parse: [] } });
    }
  }

  private async sendRollPayload(channelId: string, payload: RollMessagePayload): Promise<void> {
    const channel = await this.client.channels.fetch(channelId);
    if (!channel?.isSendable()) throw new Error(`channel ${channelId} is not sendable`);
    await channel.send(payload);
  }

  async startRecurseThread(channelId: string, name: string, header: string, spec: string): Promise<RecurseThread> {
    const channel = await this.client.channels.fetch(channelId);
    if (!channel || !channel.isTextBased() || channel.isDMBased()) throw new Error('channel unavailable');
    const sourceThread: RecurseThread = {
      channelId: channel.id,
      send: async (content: string) => {
        await channel.send({ content, allowedMentions: { parse: [] } });
      },
    };
    const postSpecToChannel = async (): Promise<RecurseThread> => {
      for (const part of chunk(spec, DISCORD_LIMIT)) {
        await channel.send({ content: part, allowedMentions: { parse: [] } });
      }
      return sourceThread;
    };
    if (channel.isThread()) {
      try {
        await channel.send({
          files: [{ attachment: Buffer.from(spec, 'utf8'), name: 'spec.md' }],
          allowedMentions: { parse: [] },
        });
        return sourceThread;
      } catch {
        return postSpecToChannel();
      }
    }
    const message = await channel.send({ content: header, allowedMentions: { parse: [] } });
    let created: Awaited<ReturnType<typeof message.startThread>>;
    try {
      created = await message.startThread({ name: name.slice(0, 100), autoArchiveDuration: 1440 });
    } catch {
      return postSpecToChannel();
    }
    const thread: RecurseThread = {
      channelId: created.id,
      send: async (content: string) => {
        await created.send({ content, allowedMentions: { parse: [] } });
      },
    };
    try {
      await created.send({
        files: [{ attachment: Buffer.from(spec, 'utf8'), name: 'spec.md' }],
        allowedMentions: { parse: [] },
      });
      return thread;
    } catch {
      return postSpecToChannel();
    }
  }

  async startImproveThread(
    channelId: string,
    name: string,
    header: string,
    spec: string,
    mlir: string,
  ): Promise<ImproveThread> {
    const thread = await this.startRecurseThread(channelId, name, header, spec);
    try {
      const channel = await this.client.channels.fetch(thread.channelId);
      if (channel?.isSendable()) {
        await channel.send({
          files: [{ attachment: Buffer.from(mlir, 'utf8'), name: 'lattice.mlir' }],
          allowedMentions: { parse: [] },
        });
      }
    } catch {}
    return thread;
  }

  notify(channelId: string, content: string): Promise<void> {
    return this.sendChannelMessage(channelId, content);
  }

  async canNotify(channelId: string): Promise<boolean> {
    let channel;
    try {
      channel = await this.client.channels.fetch(channelId);
    } catch {
      return false;
    }
    if (!channel?.isSendable()) return false;
    if (channel.isDMBased()) return true;
    const sendPermission = channel.isThread()
      ? PermissionFlagsBits.SendMessagesInThreads
      : PermissionFlagsBits.SendMessages;
    const permissions =
      this.client.user && 'permissionsFor' in channel
        ? channel.permissionsFor(this.client.user)
        : null;
    return permissions?.has(sendPermission) === true;
  }

  async notifyFile(
    channelId: string,
    content: string,
    file: { attachment: Buffer; name: string },
  ): Promise<void> {
    const channel = await this.client.channels.fetch(channelId);
    if (!channel?.isSendable()) throw new Error(`channel ${channelId} is not sendable`);
    const parts = chunk(content, DISCORD_LIMIT);
    await channel.send({
      content: parts[0] ?? '',
      files: [file],
      allowedMentions: { parse: [] },
    });
    for (const part of parts.slice(1)) {
      await channel.send({ content: part, allowedMentions: { parse: [] } });
    }
  }

  private async runImageRequest(
    userId: string,
    input: ImageInput,
    channelId: string,
    acknowledge: () => Promise<unknown>,
    reply: VideoReply,
  ): Promise<void> {
    if (!input.text.trim()) {
      await reply('Give me a prompt for the image.', true);
      return;
    }
    if (!this.image) {
      await reply('image needs OPENROUTER_API_KEY', true);
      return;
    }
    if (!(await this.canGenerateMedia(channelId, reply))) return;
    const scope = await this.optionScope(channelId);
    const blocked = await this.runImageGuard(userId, async () => {
      if (!this.reserveOptions('image', scope, userId)) return void (await reply(DAILY_LIMIT_MESSAGE, true));
      await acknowledge();
      try {
        const result = await this.image!(input);
        log('image', {
          bot: this.bot.name,
          style: result.style,
          options: result.options.length,
        });
        const set = this.taste.open({
          medium: 'image',
          request: input.text,
          requesterId: userId,
          ...scope,
          model: result.model,
          style: result.style,
          options: result.options.map(({ label, prompt }) => ({ label, prompt })),
        });
        await this.postOptions(
          channelId,
          set,
          `Image (${result.style})`,
          result.options.map((option, index) => ({
            attachment: option.bytes,
            name: imageFileName(index + 1, option.contentType),
          })),
        );
      } catch (error) {
        log('image failed', { bot: this.bot.name, style: input.style ?? 'auto', error: errorMessage(error) });
        await this.sendChannelMessage(channelId, `image failed: ${errorMessage(error)}`).catch((sendError) =>
          log('image delivery failed', { bot: this.bot.name, error: errorMessage(sendError) }),
        );
      }
    });
    if (blocked) await reply(imageBlockedMessage(blocked), true);
  }

  async postPromptBookVideo(channelId: string, result: VideoResult, url: string): Promise<void> {
    const summary = `Video prompt: ${result.prompt.replace(/[\r\n]+/g, ' ').trim()} · Model: ${result.model}`;
    const attach = result.bytes.length <= MAX_VIDEO_ATTACHMENT_BYTES;
    const channel = await this.client.channels.fetch(channelId);
    if (!channel?.isSendable()) throw new Error(`channel ${channelId} is not sendable`);
    await channel.send({
      content: attach ? summary : `${summary}\nVideo: ${url}`,
      ...(attach ? { files: [{ attachment: result.bytes, name: 'video.mp4' }] } : {}),
      allowedMentions: { parse: [] },
    });
  }

  private async canGenerateMedia(
    channelId: string,
    reply: VideoReply,
  ): Promise<boolean> {
    let channel;
    try {
      channel = await this.client.channels.fetch(channelId);
    } catch {
      channel = null;
    }
    if (channel?.isDMBased()) return true;
    const sendPermission = channel?.isThread()
      ? PermissionFlagsBits.SendMessagesInThreads
      : PermissionFlagsBits.SendMessages;
    const permissions =
      channel && this.client.user && 'permissionsFor' in channel
        ? channel.permissionsFor(this.client.user)
        : null;
    if (
      permissions?.has(sendPermission) &&
      permissions.has(PermissionFlagsBits.AttachFiles)
    ) {
      return true;
    }
    await reply('I need Attach Files permission here', true);
    return false;
  }

  private async runImageGuard(userId: string, run: () => Promise<void>): Promise<ImageGuardBlock | null> {
    const now = Date.now();
    for (const [id, cooldownUntil] of BotClient.imageCooldowns) {
      if (cooldownUntil <= now && !BotClient.imageUsers.has(id)) BotClient.imageCooldowns.delete(id);
    }
    const cooldownUntil = BotClient.imageCooldowns.get(userId) ?? 0;
    if (BotClient.imageUsers.has(userId) || cooldownUntil > now) {
      return { retryAfter: Math.max(1, Math.ceil((cooldownUntil > now ? cooldownUntil - now : 30_000) / 1000)) };
    }

    BotClient.imageUsers.add(userId);
    try {
      await run();
    } finally {
      BotClient.imageUsers.delete(userId);
      BotClient.imageCooldowns.set(userId, Date.now() + 30_000);
    }
    return null;
  }

  private async interactionError(
    interaction: ButtonInteraction | ChatInputCommandInteraction | ModalSubmitInteraction,
    error: unknown,
  ): Promise<void> {
    const command = interaction.isChatInputCommand()
      ? interaction.commandName
      : interaction.isModalSubmit()
        ? 'roll'
        : 'launch';
    log('interaction error', { bot: this.bot.name, command, error: errorMessage(error) });
    try {
      const reply = {
        content: 'The command could not be completed. Check the daemon log for the reason.',
        flags: MessageFlags.Ephemeral as const,
        allowedMentions: { parse: [] },
      };
      if (interaction.deferred || interaction.replied) await interaction.followUp(reply);
      else await interaction.reply(reply);
    } catch (replyError) {
      log('interaction error reply failed', {
        bot: this.bot.name,
        command,
        error: errorMessage(replyError),
      });
    }
  }

  /** Reads a reply aloud if this bot is still in that voice channel. */
  async say(channelId: string, text: string, ephemeral = false): Promise<void> {
    for (const s of this.voice.values()) if (s.channel.id === channelId) await s.say(text, ephemeral);
  }

  async login(): Promise<void> {
    const token = process.env[this.bot.tokenEnv];
    if (!token) throw new Error(`missing env ${this.bot.tokenEnv} for bot "${this.bot.name}"`);
    await this.client.login(token);
  }

  onThreadDeleted(listener: (threadId: string) => void): void {
    this.client.on(Events.Raw, (packet) => {
      const payload = packet as { t?: unknown; d?: { id?: unknown } };
      if (payload.t === 'THREAD_DELETE' && typeof payload.d?.id === 'string') listener(payload.d.id);
    });
  }

  async typing(channelId: string): Promise<void> {
    const ch = await this.client.channels.fetch(channelId);
    if (ch?.isSendable()) await ch.sendTyping();
  }

  createTelemeter(channelId: string, replyToMessageId?: string): Telemeter {
    return new Telemeter(async (content) => {
      const ch = await this.client.channels.fetch(channelId);
      if (!ch?.isSendable()) return null;
      return ch.send({
        content,
        allowedMentions: { parse: [] },
        ...(replyToMessageId
          ? { reply: { messageReference: replyToMessageId, failIfNotExists: false } }
          : {}),
      });
    });
  }

  async sendLaunch(
    channelId: string,
    app: { id: string; url: string },
    content = 'Open the published app:',
  ): Promise<void> {
    const ch = await this.client.channels.fetch(channelId);
    if (!ch?.isSendable()) throw new Error(`channel ${channelId} is not sendable`);
    let activities = false;
    let reason = 'application is unavailable';
    try {
      const application = await this.client.application?.fetch();
      if (application?.flags.has(ApplicationFlagsBitField.Flags.Embedded)) activities = true;
      else if (application) reason = 'Embedded flag is not enabled';
    } catch (error) {
      reason = errorMessage(error);
    }
    if (!activities) log('activity launch hidden', { bot: this.bot.name, appId: app.id, reason });
    const row = launchRow(app, activities);
    await ch.send({ content, components: [row], allowedMentions: { parse: [] } });
  }

  private async publishPromptActivity(
    channelId: string,
    prompts: string[],
    style: ImageStyle | VideoStyle,
    medium: PromptBookMedium = 'image',
  ): Promise<void> {
    const uniquePrompts = [...new Set(prompts.map((prompt) => prompt.trim()).filter(Boolean))].slice(0, 40);
    if (!this.createPromptBook || uniquePrompts.length === 0) return;
    try {
      const app = await this.createPromptBook({
        bot: this.bot.name,
        channelId,
        prompts: uniquePrompts,
        style,
        medium,
      });
      await this.setChannelApp?.(channelId, app.id);
      await this.sendLaunch(channelId, app, 'Open prompts');
    } catch (error) {
      log('prompt book publish failed', { bot: this.bot.name, error: errorMessage(error) });
    }
  }

  /** Sends chunks from `from` on. The nonce makes a retried chunk a no-op on Discord's side. */
  async deliver(
    channelId: string,
    rowid: number,
    text: string,
    from: number,
    onSent: (n: number) => void,
    personaDisplayName?: string,
    telemeter?: Telemeter,
  ): Promise<void> {
    const ch = await this.client.channels.fetch(channelId);
    if (!ch?.isSendable()) throw new Error(`channel ${channelId} is not sendable`);
    const prefix = personaDisplayName ? `**${personaDisplayName}:** ` : '';
    const parts = personaDisplayName
      ? chunk(text, DISCORD_LIMIT - prefix.length).map((part) => prefixPersonaChunk(part, personaDisplayName))
      : chunk(text);
    let start = from;
    if (start === 0 && telemeter && parts.length > 0) {
      const replaced = await telemeter.replace(parts[0]!);
      if (replaced) {
        onSent(1);
        start = 1;
      }
    }
    for (let i = start; i < parts.length; i++) {
      await ch.send({ content: parts[i]!, nonce: `${rowid}-${i}`, enforceNonce: true, allowedMentions: { parse: [] } });
      onSent(i + 1);
    }
  }

  async deliverAs(
    persona: PersonaConfig,
    channelId: string,
    threadId: string | null,
    rowid: number,
    text: string,
    from: number,
    onSent: (n: number) => void,
  ): Promise<void> {
    let parentId = channelId;
    let targetThreadId = threadId;
    const displayName = persona.displayName ?? persona.name;
    const prefix = `**${displayName}:** `;
    let sent = from;
    let hasCachedFailure = false;
    const fallback = async (error: unknown, cacheFailure = true): Promise<void> => {
      const message = errorMessage(error);
      if (cacheFailure) {
        this.personaWebhookFailures.set(parentId, { until: Date.now() + 5 * 60 * 1000, error: message });
        this.personaWebhooks.delete(parentId);
        this.personaWebhookLoads.delete(parentId);
      }
      log('persona webhook unavailable', {
        bot: this.bot.name,
        persona: persona.name,
        channel: channelId,
        error: message,
      });
      await this.deliver(channelId, rowid, text, sent, onSent, displayName);
    };
    let cachedFailure = '';
    let webhook: Webhook | undefined;
    try {
      const channel = await this.client.channels.fetch(channelId);
      if (!channel) throw new Error(`channel ${channelId} was not found`);
      const isThread = channel.isThread();
      parentId = isThread ? channel.parentId ?? channelId : channel.id;
      if (isThread && !targetThreadId) targetThreadId = channel.id;
      const failed = this.personaWebhookFailures.get(parentId);
      if (failed && failed.until > Date.now()) {
        cachedFailure = failed.error;
        hasCachedFailure = true;
      }
      if (failed && failed.until <= Date.now()) this.personaWebhookFailures.delete(parentId);
      webhook = this.personaWebhooks.get(parentId);
      if (webhook && webhook.channelId !== parentId) {
        this.personaWebhooks.delete(parentId);
        this.personaWebhookLoads.delete(parentId);
        webhook = undefined;
      }
      if (!hasCachedFailure && !webhook) {
        let loading = this.personaWebhookLoads.get(parentId);
        if (!loading) {
          loading = (async () => {
            const parent = isThread ? await this.client.channels.fetch(parentId) : channel;
            if (!parent) throw new Error(`parent channel ${parentId} was not found`);
            const webhookParent = parent as unknown as {
              fetchWebhooks?: () => Promise<{ find: (predicate: (candidate: Webhook) => boolean) => Webhook | undefined }>;
              createWebhook?: (options: { name: string }) => Promise<Webhook>;
            };
            if (typeof webhookParent.fetchWebhooks !== 'function' || typeof webhookParent.createWebhook !== 'function') {
              throw new Error(`channel ${parentId} does not support webhooks`);
            }
            const webhooks = await webhookParent.fetchWebhooks();
            const applicationId = this.client.application?.id;
            const botUserId = this.client.user?.id;
            const existing = webhooks.find(
              (candidate) =>
                candidate.channelId === parentId &&
                ((applicationId !== undefined && candidate.applicationId === applicationId) ||
                  (botUserId !== undefined && candidate.owner?.id === botUserId)),
            );
            return existing ?? (await webhookParent.createWebhook({ name: 'disco personas' }));
          })();
          this.personaWebhookLoads.set(parentId, loading);
        }
        try {
          webhook = await loading;
          this.personaWebhooks.set(parentId, webhook);
          if (this.personaWebhookLoads.get(parentId) === loading) this.personaWebhookLoads.delete(parentId);
        } catch (error) {
          if (this.personaWebhookLoads.get(parentId) === loading) this.personaWebhookLoads.delete(parentId);
          throw error;
        }
      }
    } catch (error) {
      await fallback(error);
      return;
    }
    if (hasCachedFailure) {
      await fallback(cachedFailure, false);
      return;
    }

    if (webhook!.channelId !== parentId) {
      this.personaWebhooks.delete(parentId);
      this.personaWebhookLoads.delete(parentId);
      await fallback(new Error(`webhook channel does not match parent channel ${parentId}`));
      return;
    }
    const parts = chunk(text, DISCORD_LIMIT - prefix.length);
    try {
      for (let i = from; i < parts.length; i++) {
        await webhook!.send({
          content: parts[i]!,
          username: displayName,
          avatarURL: persona.avatarUrl,
          ...(targetThreadId ? { threadId: targetThreadId } : {}),
          allowedMentions: { parse: [] },
        });
        sent = i + 1;
        onSent(sent);
      }
    } catch (error) {
      await fallback(error);
    }
  }

  destroy(): Promise<void> {
    for (const s of this.voice.values()) s.leave();
    this.rollSessionEndUnsubscribe?.();
    this.rollSessionEndUnsubscribe = undefined;
    return this.client.destroy();
  }
}

function rollBlockedMessage(retryAfter: number): string {
  return `Roll already running or on cooldown — try again in ${retryAfter}s.`;
}
