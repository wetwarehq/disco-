import { SlashCommandBuilder, type ApplicationCommandDataResolvable } from 'discord.js';
import type { Envelope } from '../envelope.js';
import type { VideoStyle } from '../tools/video.js';

const RETIRED_COMMANDS = new Set([
  'roll-images',
  'invest',
  'flip',
  'ensemble',
  'linear',
  'comment',
  'join',
  'leave',
  'image',
  'video',
  'explain',
  'confirm',
  'check',
  'stop',
  'recurse',
  'memory',
]);

export const COMMANDS = [
  new SlashCommandBuilder()
    .setName('ask')
    .setDescription('Ask Disco a question')
    .addStringOption((option) => option.setName('prompt').setDescription('What should Disco do?').setRequired(true))
    .addAttachmentOption((option) => option.setName('image').setDescription('An optional image for context')),
  new SlashCommandBuilder()
    .setName('voice')
    .setDescription('Join or leave your voice channel')
    .addSubcommand((subcommand) => subcommand.setName('join').setDescription('Join your current voice channel'))
    .addSubcommand((subcommand) => subcommand.setName('leave').setDescription('Leave the voice channel')),
  new SlashCommandBuilder()
    .setName('roll')
    .setDescription('Read a scene into a branching physics story (anime/film, image/video)')
    .addStringOption((option) => option.setName('scene').setDescription('A scene for the physics engine'))
    .addAttachmentOption((option) => option.setName('image').setDescription('An optional image for image-only fallback'))
    .addIntegerOption((option) => option.setName('count').setDescription('Shot prompt count (default 3)').setMinValue(1).setMaxValue(8)),
  new SlashCommandBuilder()
    .setName('issue')
    .setDescription('Create, read, comment on, and update Linear issues')
    .addSubcommand((subcommand) =>
      subcommand
        .setName('create')
        .setDescription('Create a Linear issue')
        .addStringOption((option) => option.setName('title').setDescription('Issue title').setRequired(true).setMaxLength(200))
        .addStringOption((option) => option.setName('description').setDescription('Issue description').setMaxLength(4000)),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('comment')
        .setDescription('Comment on a Linear issue')
        .addStringOption((option) => option.setName('issue').setDescription('Issue identifier, such as WET-198').setRequired(true))
        .addStringOption((option) => option.setName('text').setDescription('Comment text').setRequired(true).setMaxLength(4000)),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('view')
        .setDescription('View a Linear issue')
        .addStringOption((option) => option.setName('issue').setDescription('Issue identifier').setRequired(true)),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('search')
        .setDescription('Search Linear issues')
        .addStringOption((option) => option.setName('query').setDescription('Text to search'))
        .addStringOption((option) => option.setName('team').setDescription('Team key'))
        .addStringOption((option) => option.setName('status').setDescription('Workflow status'))
        .addStringOption((option) => option.setName('assignee').setDescription('Name, email or id:<user id>'))
        .addStringOption((option) => option.setName('label').setDescription('Label name')),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('update')
        .setDescription('Update a Linear issue')
        .addStringOption((option) => option.setName('issue').setDescription('Issue identifier').setRequired(true))
        .addStringOption((option) => option.setName('status').setDescription('Workflow status'))
        .addStringOption((option) => option.setName('assignee').setDescription('Name or none to unassign'))
        .addStringOption((option) =>
          option
            .setName('priority')
            .setDescription('Issue priority')
            .addChoices(
              { name: 'None', value: 'none' },
              { name: 'Urgent', value: 'urgent' },
              { name: 'High', value: 'high' },
              { name: 'Medium', value: 'medium' },
              { name: 'Low', value: 'low' },
            ),
        )
        .addStringOption((option) => option.setName('add-labels').setDescription('Comma-separated label names'))
        .addStringOption((option) => option.setName('remove-labels').setDescription('Comma-separated label names'))
        .addStringOption((option) => option.setName('title').setDescription('New title').setMaxLength(200))
        .addStringOption((option) => option.setName('description').setDescription('New description').setMaxLength(4000))
        .addStringOption((option) => option.setName('project').setDescription('Project name or none to clear'))
        .addStringOption((option) => option.setName('cycle').setDescription('Cycle number or none to clear'))
        .addStringOption((option) => option.setName('due').setDescription('YYYY-MM-DD or none to clear'))
        .addStringOption((option) => option.setName('estimate').setDescription('Estimate number or none to clear'))
        .addStringOption((option) => option.setName('parent').setDescription('Parent issue ID or none to clear')),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('archive')
        .setDescription('Archive a Linear issue')
        .addStringOption((option) => option.setName('issue').setDescription('Issue identifier').setRequired(true)),
    ),
  new SlashCommandBuilder()
    .setName('research')
    .setDescription('Research a subject, explain a target, confirm a claim, or check for defects')
    .addStringOption((option) =>
      option.setName('subject').setDescription('Subject, claim, URL, Linear ID, or target').setRequired(true).setMaxLength(2000),
    )
    .addStringOption((option) =>
      option
        .setName('mode')
        .setDescription('Analysis mode (default: research)')
        .addChoices(
          { name: 'Research', value: 'research' },
          { name: 'Explain', value: 'explain' },
          { name: 'Confirm claim', value: 'confirm' },
          { name: 'Check defects', value: 'check' },
        ),
    )
    .addStringOption((option) => option.setName('issue').setDescription('Optionally add the report to a Linear issue (research mode only)'))
    .addStringOption((option) =>
      option
        .setName('depth')
        .setDescription('quick: abstracts only; deep: read top papers (research & confirm modes)')
        .addChoices(
          { name: 'quick', value: 'quick' },
          { name: 'deep', value: 'deep' },
        ),
    ),
  new SlashCommandBuilder()
    .setName('build')
    .setDescription('Build a repository change or distil a source feature into a pull request')
    .addStringOption((option) =>
      option
        .setName('task')
        .setDescription('Change to make, or feature to distil (max 500 chars with source)')
        .setRequired(true)
        .setMaxLength(4000),
    )
    .addStringOption((option) => option.setName('repo').setDescription('Allowed GitHub repository, owner/repo'))
    .addStringOption((option) =>
      option
        .setName('source')
        .setDescription('Optional upstream source to distil from (recurse mode)')
        .addChoices(
          { name: 'Antigravity', value: 'antigravity' },
          { name: 'Prime Intellect', value: 'prime-intellect' },
          { name: 'Agora (verifiers + lattice RSI)', value: 'agora' },
        ),
    ),
  new SlashCommandBuilder()
    .setName('analyse')
    .setDescription('Germinate an interactive collaborative notebook Activity (Tables, Graphs, Diagrams)')
    .addStringOption((option) =>
      option.setName('subject').setDescription('Question, topic, or analysis prompt').setRequired(true).setMaxLength(4000),
    )
    .addStringOption((option) =>
      option.setName('target').setDescription('Optional URL, Linear issue ID, or GitHub repo/PR').setMaxLength(1000),
    )
    .addAttachmentOption((option) =>
      option.setName('data').setDescription('Optional CSV, JSON, or text data attachment'),
    ),
  new SlashCommandBuilder()
    .setName('explore')
    .setDescription('Start or stop an automatic conversation in a thread')
    .addSubcommand((subcommand) =>
      subcommand
        .setName('start')
        .setDescription('Start an automatic conversation in a new thread')
        .addStringOption((option) => option.setName('topic').setDescription('Optional conversation topic').setMaxLength(500)),
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('stop').setDescription('Stop automatic replies in this explore thread'),
    ),
  new SlashCommandBuilder()
    .setName('wallet')
    .setDescription('Pay x402 links, buy tickers, check balances and link your own wallet')
    .addSubcommand((sub) =>
      sub
        .setName('pay')
        .setDescription("Show an x402 link's price, then pay from Disco's wallet once you approve")
        .addStringOption((option) =>
          option.setName('url').setDescription('https link to pay for').setRequired(true).setMaxLength(1000),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('invest')
        .setDescription("Buy a ticker with USDC from Disco's wallet once you approve; leave empty for status")
        .addStringOption((option) =>
          option.setName('ticker').setDescription('What to buy').setMaxLength(12).setAutocomplete(true),
        )
        .addNumberOption((option) =>
          option.setName('usd').setDescription('USDC to spend').setMinValue(0.01).setMaxValue(100000),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('retrieve')
        .setDescription("Sell all of a ticker Disco holds for USDC, paid to the main wallet once you approve")
        .addStringOption((option) =>
          option.setName('ticker').setDescription('What to sell').setRequired(true).setMaxLength(12).setAutocomplete(true),
        )
        .addStringOption((option) =>
          option.setName('address').setDescription('Another allowed payout wallet; leave empty for the main wallet').setMaxLength(42),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('balance')
        .setDescription("Show what Disco's wallet holds on each chain")
        .addStringOption((option) =>
          option.setName('chain').setDescription('Chain name, e.g. base; leave empty for all').setMaxLength(20),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('receive')
        .setDescription("Show Disco's address to fund on each chain")
        .addStringOption((option) =>
          option.setName('chain').setDescription('Chain name, e.g. base; leave empty for all').setMaxLength(20),
        ),
    )
    .addSubcommand((sub) => sub.setName('connect').setDescription('Link a wallet with a private WalletConnect QR code'))
    .addSubcommand((sub) => sub.setName('status').setDescription('Show your linked wallet'))
    .addSubcommand((sub) => sub.setName('disconnect').setDescription('Unlink your wallet')),
  new SlashCommandBuilder()
    .setName('event')
    .setDescription('Manage Luma events and guests')
    .addSubcommand((sub) =>
      sub
        .setName('list')
        .setDescription('List Luma calendar events')
        .addStringOption((o) =>
          o
            .setName('filter')
            .setDescription('Which events to show (default: upcoming)')
            .addChoices(
              { name: 'Upcoming', value: 'upcoming' },
              { name: 'Past', value: 'past' },
              { name: 'All', value: 'all' },
            ),
        )
        .addIntegerOption((o) =>
          o.setName('limit').setDescription('Maximum events to show (1-25)').setMinValue(1).setMaxValue(25),
        )
        .addStringOption((o) =>
          o.setName('cursor').setDescription('Pagination cursor for next page').setMaxLength(200),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('view')
        .setDescription('View details for a Luma event')
        .addStringOption((o) =>
          o.setName('event').setDescription('Event ID (evt-...), slug, or Luma URL').setRequired(true).setMaxLength(300),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('create')
        .setDescription('Create a new Luma event')
        .addStringOption((o) => o.setName('name').setDescription('Event title').setRequired(true).setMaxLength(200))
        .addStringOption((o) =>
          o
            .setName('start')
            .setDescription('Start time (YYYY-MM-DD HH:MM or ISO 8601)')
            .setRequired(true)
            .setMaxLength(64),
        )
        .addStringOption((o) =>
          o.setName('end').setDescription('End time (YYYY-MM-DD HH:MM or ISO 8601)').setMaxLength(64),
        )
        .addStringOption((o) =>
          o.setName('timezone').setDescription('IANA timezone (default: Australia/Sydney)').setMaxLength(64),
        )
        .addStringOption((o) => o.setName('location').setDescription('In-person address').setMaxLength(300))
        .addStringOption((o) => o.setName('meeting-url').setDescription('Online meeting URL').setMaxLength(300))
        .addStringOption((o) => o.setName('description').setDescription('Markdown description').setMaxLength(4000))
        .addStringOption((o) =>
          o
            .setName('visibility')
            .setDescription('Event visibility')
            .addChoices(
              { name: 'Public', value: 'public' },
              { name: 'Members only', value: 'members-only' },
              { name: 'Private', value: 'private' },
            ),
        )
        .addIntegerOption((o) => o.setName('capacity').setDescription('Max guest capacity').setMinValue(1)),
    )
    .addSubcommand((sub) =>
      sub
        .setName('update')
        .setDescription('Update an existing Luma event')
        .addStringOption((o) =>
          o.setName('event').setDescription('Event ID (evt-...), slug, or Luma URL').setRequired(true).setMaxLength(300),
        )
        .addStringOption((o) => o.setName('name').setDescription('New event title').setMaxLength(200))
        .addStringOption((o) =>
          o.setName('start').setDescription('New start time (YYYY-MM-DD HH:MM or ISO 8601)').setMaxLength(64),
        )
        .addStringOption((o) =>
          o.setName('end').setDescription('New end time (YYYY-MM-DD HH:MM or ISO 8601)').setMaxLength(64),
        )
        .addStringOption((o) => o.setName('timezone').setDescription('IANA timezone').setMaxLength(64))
        .addStringOption((o) => o.setName('location').setDescription('In-person address').setMaxLength(300))
        .addStringOption((o) => o.setName('meeting-url').setDescription('Online meeting URL').setMaxLength(300))
        .addStringOption((o) => o.setName('description').setDescription('Markdown description').setMaxLength(4000))
        .addStringOption((o) =>
          o
            .setName('visibility')
            .setDescription('Event visibility')
            .addChoices(
              { name: 'Public', value: 'public' },
              { name: 'Members only', value: 'members-only' },
              { name: 'Private', value: 'private' },
            ),
        )
        .addIntegerOption((o) => o.setName('capacity').setDescription('Max guest capacity').setMinValue(1)),
    )
    .addSubcommand((sub) =>
      sub
        .setName('guests')
        .setDescription('List guests for a Luma event')
        .addStringOption((o) =>
          o.setName('event').setDescription('Event ID (evt-...), slug, or Luma URL').setRequired(true).setMaxLength(300),
        )
        .addStringOption((o) =>
          o
            .setName('status')
            .setDescription('Filter by approval status')
            .addChoices(
              { name: 'Approved (Going)', value: 'approved' },
              { name: 'Pending approval', value: 'pending_approval' },
              { name: 'Waitlist', value: 'waitlist' },
              { name: 'Invited', value: 'invited' },
              { name: 'Declined', value: 'declined' },
            ),
        )
        .addIntegerOption((o) =>
          o.setName('limit').setDescription('Maximum guests to show (1-50)').setMinValue(1).setMaxValue(50),
        )
        .addStringOption((o) =>
          o.setName('cursor').setDescription('Pagination cursor for next page').setMaxLength(200),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('invite')
        .setDescription('Send Luma invites to one or more emails')
        .addStringOption((o) =>
          o.setName('event').setDescription('Event ID (evt-...), slug, or Luma URL').setRequired(true).setMaxLength(300),
        )
        .addStringOption((o) =>
          o.setName('emails').setDescription('Comma-separated email addresses').setRequired(true).setMaxLength(1000),
        )
        .addStringOption((o) =>
          o.setName('message').setDescription('Optional personal invite note (max 200 chars)').setMaxLength(200),
        ),
    ),
  new SlashCommandBuilder()
    .setName('emote')
    .setDescription('Generate and add a custom server emoji from a name or description')
    .addStringOption((option) =>
      option
        .setName('name')
        .setDescription('Emoji name or a short description, e.g. disco_ball or "a happy disco ball"')
        .setRequired(true)
        .setMinLength(1)
        .setMaxLength(100),
    ),
  new SlashCommandBuilder()
    .setName('news')
    .setDescription('🗞️ Privately report and summarise the latest updates from followed feeds')
    .addIntegerOption((option) =>
      option.setName('limit').setDescription('Maximum updates to show (1-25, default 10)').setMinValue(1).setMaxValue(25),
    ),
  new SlashCommandBuilder()
    .setName('investigate')
    .setDescription('Academic review of a dual-use technology: mechanisms, misuse potential, defences')
    .addStringOption((option) =>
      option.setName('subject').setDescription('Technology or question to investigate').setRequired(true).setMaxLength(2000),
    )
    .addStringOption((option) => option.setName('issue').setDescription('Optionally add the report to a Linear issue'))
    .addStringOption((option) =>
      option
        .setName('depth')
        .setDescription('quick: abstracts only; deep: read top papers')
        .addChoices(
          { name: 'quick', value: 'quick' },
          { name: 'deep', value: 'deep' },
        ),
    ),
  new SlashCommandBuilder()
    .setName('improve')
    .setDescription('🪩 Represent & introspect source code as an MLIR lattice for recursive self-improvement')
    .addStringOption((option) =>
      option
        .setName('goal')
        .setDescription('What to introspect or improve (optional; defaults to full lattice audit)')
        .setMaxLength(2000),
    )
    .addStringOption((option) =>
      option
        .setName('mode')
        .setDescription('introspect (read-only MLIR report, default) or apply (sandboxed PR)')
        .addChoices(
          { name: 'introspect', value: 'introspect' },
          { name: 'apply', value: 'apply' },
        ),
    )
    .addStringOption((option) =>
      option
        .setName('repo')
        .setDescription('GitHub owner/repo (defaults to wetwarehq/disco-)')
        .setMaxLength(200),
    )
    .addStringOption((option) =>
      option
        .setName('path')
        .setDescription('Optional relative path prefix to focus lowering (e.g. src/tools/)')
        .setMaxLength(200),
    )
    .addStringOption((option) =>
      option
        .setName('dialect')
        .setDescription('Optional MLIR dialect filter for printed IR')
        .addChoices(
          { name: 'ts', value: 'ts' },
          { name: 'py', value: 'py' },
          { name: 'sh', value: 'sh' },
          { name: 'doc', value: 'doc' },
          { name: 'dep', value: 'dep' },
          { name: 'call', value: 'call' },
          { name: 'effect', value: 'effect' },
        ),
    ),
].map((command) => command.toJSON());

export async function registerCommands(commands: {
  create(def: ApplicationCommandDataResolvable): Promise<unknown>;
  fetch?(): Promise<{ values(): Iterable<{ id: string; name: string }> }>;
  delete?(id: string): Promise<unknown>;
}): Promise<void> {
  if (commands.fetch && commands.delete) {
    try {
      const registered = await commands.fetch();
      for (const command of registered.values()) {
        if (!RETIRED_COMMANDS.has(command.name)) continue;
        try {
          await commands.delete(command.id);
        } catch (error) {
          console.log(
            JSON.stringify({
              t: new Date().toISOString(),
              msg: 'obsolete slash command removal failed',
              command: command.name,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        }
      }
    } catch (error) {
      console.log(
        JSON.stringify({
          t: new Date().toISOString(),
          msg: 'obsolete slash command removal failed',
          commands: [...RETIRED_COMMANDS],
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }
  for (const def of COMMANDS) {
    try {
      await commands.create(def);
    } catch (error) {
      console.log(
        JSON.stringify({
          t: new Date().toISOString(),
          msg: 'slash command registration failed',
          command: def.name,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }
}

/** Drops Discord mention tokens and the punctuation that often follows them (`@disco, join`). */
export function stripMentions(raw: string): string {
  return raw.replace(/<@[!&]?\d+>[\s,:;.!-]*/g, ' ').trim();
}

export function rollCommand(rawContent: string): string | null {
  const content = stripMentions(rawContent);
  const match = /^roll-images\b\s*([\s\S]*)$/i.exec(content);
  return match?.[1] ?? null;
}

export function rollStoryCommand(rawContent: string): string | null {
  const content = stripMentions(rawContent);
  const match = /^roll(?!-images)\b\s*([\s\S]*)$/i.exec(content);
  return match?.[1] ?? null;
}

export function videoCommand(rawContent: string): { text: string; style?: VideoStyle } | null {
  const content = stripMentions(rawContent);
  const match = /^video\b\s*([\s\S]*)$/i.exec(content);
  if (!match) return null;
  const remainder = match[1] ?? '';
  const prefixed = /^(photoreal|pseudoreal|anime)\s*:\s*([\s\S]*)$/i.exec(remainder);
  if (!prefixed) return { text: remainder };
  return { text: prefixed[2] ?? '', style: prefixed[1]!.toLowerCase() as VideoStyle };
}

export function imageCommand(rawContent: string): { text: string; style?: VideoStyle } | null {
  const content = stripMentions(rawContent);
  const match = /^image\b\s*([\s\S]*)$/i.exec(content);
  if (!match) return null;
  const remainder = match[1] ?? '';
  const prefixed = /^(photoreal|pseudoreal|anime)\s*:\s*([\s\S]*)$/i.exec(remainder);
  if (!prefixed) return { text: remainder };
  return { text: prefixed[2] ?? '', style: prefixed[1]!.toLowerCase() as VideoStyle };
}

export function slashEnvelope(
  bot: string,
  interaction: {
    id: string;
    guildId: string | null;
    channelId: string;
    parentId: string | null;
    isThread: boolean;
    userId: string;
    userName: string;
    prompt: string;
    attachment?: { name: string; url: string; contentType?: string };
  },
): Envelope {
  return {
    id: `${bot}:slash:${interaction.id}`,
    bot,
    guildId: interaction.guildId,
    channelId: interaction.channelId,
    parentChannelId: interaction.isThread ? (interaction.parentId ?? interaction.channelId) : interaction.channelId,
    threadId: interaction.isThread ? interaction.channelId : null,
    userId: interaction.userId,
    userName: interaction.userName,
    text: interaction.prompt,
    attachments: interaction.attachment
      ? [
          {
            name: interaction.attachment.name,
            url: interaction.attachment.url,
            contentType: interaction.attachment.contentType,
          },
        ]
      : [],
    ...(interaction.guildId === null ? { ephemeral: true } : {}),
    hops: 0,
  };
}
