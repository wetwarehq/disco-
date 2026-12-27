import { SlashCommandBuilder, type ApplicationCommandDataResolvable } from 'discord.js';
import type { Envelope } from '../envelope.js';
import type { VideoStyle } from '../tools/video.js';

const RETIRED_COMMANDS = new Set(['roll-images', 'invest', 'flip', 'ensemble', 'linear', 'comment']);

export const COMMANDS = [
  new SlashCommandBuilder()
    .setName('ask')
    .setDescription('Ask Disco a question')
    .addStringOption((option) => option.setName('prompt').setDescription('What should Disco do?').setRequired(true))
    .addAttachmentOption((option) => option.setName('image').setDescription('An optional image for context')),
  new SlashCommandBuilder().setName('join').setDescription('Join your current voice channel'),
  new SlashCommandBuilder().setName('leave').setDescription('Leave the voice channel'),
  new SlashCommandBuilder()
    .setName('roll')
    .setDescription('Read a scene into a branching physics story')
    .addStringOption((option) => option.setName('scene').setDescription('A scene for the physics engine'))
    .addAttachmentOption((option) => option.setName('image').setDescription('An optional image for image-only fallback'))
    .addIntegerOption((option) => option.setName('count').setDescription('Shot prompt count (default 3)').setMinValue(1).setMaxValue(8)),
  new SlashCommandBuilder()
    .setName('video')
    .setDescription('Generate a short video from a prompt')
    .addStringOption((option) => option.setName('prompt').setDescription('What should happen in the video?').setRequired(true))
    .addStringOption((option) =>
      option
        .setName('style')
        .setDescription('Video style')
        .addChoices(
          { name: 'Photoreal', value: 'photoreal' },
          { name: 'Pseudoreal', value: 'pseudoreal' },
          { name: 'Anime', value: 'anime' },
        ),
    ),
  new SlashCommandBuilder()
    .setName('image')
    .setDescription('Generate an image from a prompt')
    .addStringOption((option) => option.setName('prompt').setDescription('What should the image show?').setRequired(true))
    .addStringOption((option) =>
      option
        .setName('style')
        .setDescription('Image style')
        .addChoices(
          { name: 'Photoreal', value: 'photoreal' },
          { name: 'Pseudoreal', value: 'pseudoreal' },
          { name: 'Anime', value: 'anime' },
        ),
    ),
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
        .setName('edit-comment')
        .setDescription('Edit a Linear comment')
        .addStringOption((option) => option.setName('comment').setDescription('Comment UUID or Linear comment URL').setRequired(true))
        .addStringOption((option) => option.setName('text').setDescription('New comment body').setRequired(true).setMaxLength(4000)),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('archive')
        .setDescription('Archive a Linear issue')
        .addStringOption((option) => option.setName('issue').setDescription('Issue identifier').setRequired(true)),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('unarchive')
        .setDescription('Unarchive a Linear issue')
        .addStringOption((option) => option.setName('issue').setDescription('Issue identifier').setRequired(true)),
    )
    .addSubcommand((subcommand) => subcommand.setName('projects').setDescription('List Linear projects'))
    .addSubcommand((subcommand) =>
      subcommand
        .setName('cycles')
        .setDescription('List upcoming cycles')
        .addStringOption((option) => option.setName('team').setDescription('Team key; defaults to the configured team')),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('docs')
        .setDescription('Search Linear documents')
        .addStringOption((option) => option.setName('query').setDescription('Document title search')),
    ),
  new SlashCommandBuilder()
    .setName('research')
    .setDescription('Research a subject using arXiv and the web')
    .addStringOption((option) =>
      option.setName('subject').setDescription('What to research').setRequired(true).setMaxLength(500),
    )
    .addStringOption((option) => option.setName('issue').setDescription('Optionally add the report to a Linear issue'))
    .addStringOption((option) =>
      option
        .setName('depth')
        .setDescription('quick: abstracts only; deep (default): read top papers')
        .addChoices(
          { name: 'quick', value: 'quick' },
          { name: 'deep', value: 'deep' },
        ),
    ),
  new SlashCommandBuilder()
    .setName('explain')
    .setDescription('Explain a target in plain language')
    .addStringOption((option) =>
      option.setName('target').setDescription('A URL, Linear ID, or a question in your own words').setRequired(true).setMaxLength(2000),
    ),
  new SlashCommandBuilder()
    .setName('confirm')
    .setDescription('Check a claim against research sources')
    .addStringOption((option) => option.setName('claim').setDescription('Claim to check').setRequired(true).setMaxLength(1000))
    .addStringOption((option) =>
      option
        .setName('depth')
        .setDescription('quick (default) or deep')
        .addChoices(
          { name: 'quick', value: 'quick' },
          { name: 'deep', value: 'deep' },
        ),
    ),
  new SlashCommandBuilder()
    .setName('check')
    .setDescription('Check a target for concrete defects')
    .addStringOption((option) =>
      option.setName('target').setDescription('Text, Linear issue ID, GitHub PR or repository URL').setRequired(true).setMaxLength(2000),
    ),
  new SlashCommandBuilder()
    .setName('build')
    .setDescription('Build a repository change and open a pull request')
    .addStringOption((option) => option.setName('repo').setDescription('Allowed GitHub repository, owner/repo').setRequired(true))
    .addStringOption((option) => option.setName('task').setDescription('Change to make').setRequired(true).setMaxLength(4000)),
  new SlashCommandBuilder()
    .setName('recurse')
    .setDescription('Distil a source feature and build it in an allowed repository')
    .addStringOption((option) => option.setName('feature').setDescription('Feature to distil').setRequired(true).setMaxLength(500))
    .addStringOption((option) =>
      option
        .setName('source')
        .setDescription('Source to distil from')
        .setRequired(true)
        .addChoices(
          { name: 'Antigravity', value: 'antigravity' },
          { name: 'Prime Intellect', value: 'prime-intellect' },
        ),
    )
    .addStringOption((option) => option.setName('repo').setDescription('Allowed target repository, owner/repo')),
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
    .setDescription('Start an automatic conversation in a new thread')
    .addStringOption((option) => option.setName('topic').setDescription('Optional conversation topic').setMaxLength(500)),
  new SlashCommandBuilder().setName('stop').setDescription('Stop automatic replies in this explore thread'),
  new SlashCommandBuilder()
    .setName('wallet')
    .setDescription('Pay x402 links and link your own wallet')
    .addSubcommand((sub) =>
      sub
        .setName('pay')
        .setDescription("Show an x402 link's price, then pay from Disco's wallet once you approve")
        .addStringOption((option) =>
          option.setName('url').setDescription('https link to pay for').setRequired(true).setMaxLength(1000),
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
    )
    .addSubcommand((sub) =>
      sub
        .setName('add-guest')
        .setDescription('Add a guest directly to a Luma event')
        .addStringOption((o) =>
          o.setName('event').setDescription('Event ID (evt-...), slug, or Luma URL').setRequired(true).setMaxLength(300),
        )
        .addStringOption((o) => o.setName('email').setDescription('Guest email').setRequired(true).setMaxLength(254))
        .addStringOption((o) => o.setName('name').setDescription('Guest name').setMaxLength(120))
        .addStringOption((o) =>
          o
            .setName('status')
            .setDescription('Initial approval status (default: approved)')
            .addChoices(
              { name: 'Approved (Going)', value: 'approved' },
              { name: 'Pending approval', value: 'pending_approval' },
              { name: 'Waitlist', value: 'waitlist' },
            ),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('guest-status')
        .setDescription('Approve, decline, or waitlist a Luma guest')
        .addStringOption((o) =>
          o.setName('event').setDescription('Event ID (evt-...), slug, or Luma URL').setRequired(true).setMaxLength(300),
        )
        .addStringOption((o) =>
          o.setName('guest').setDescription('Guest ID (gst-...) or email').setRequired(true).setMaxLength(254),
        )
        .addStringOption((o) =>
          o
            .setName('status')
            .setDescription('New guest status')
            .setRequired(true)
            .addChoices(
              { name: 'Approved (Going)', value: 'approved' },
              { name: 'Declined', value: 'declined' },
              { name: 'Pending approval', value: 'pending_approval' },
              { name: 'Waitlist', value: 'waitlist' },
            ),
        )
        .addStringOption((o) => o.setName('message').setDescription('Optional note emailed to guest').setMaxLength(500)),
    )
    .addSubcommand((sub) => sub.setName('calendar').setDescription('Show connected Luma calendar info')),
  new SlashCommandBuilder()
    .setName('memory')
    .setDescription('Join-semilattice DAH memory graph (add, search, profile, forget, root)')
    .addSubcommand((subcommand) =>
      subcommand
        .setName('add')
        .setDescription('Add a document/fact to memory')
        .addStringOption((option) =>
          option.setName('content').setDescription('Fact or document content').setRequired(true).setMaxLength(4000),
        )
        .addStringOption((option) =>
          option.setName('namespace').setDescription('Namespace (defaults to user:<you>)'),
        )
        .addBooleanOption((option) =>
          option.setName('instant').setDescription('Extract memories immediately instead of dynamic batching'),
        ),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('search')
        .setDescription('Search memories and document chunks')
        .addStringOption((option) =>
          option.setName('query').setDescription('Search query').setRequired(true).setMaxLength(500),
        )
        .addStringOption((option) =>
          option.setName('namespace').setDescription('Namespace (defaults to composite user + channel)'),
        )
        .addStringOption((option) =>
          option
            .setName('mode')
            .setDescription('Retrieval mode')
            .addChoices(
              { name: 'Hybrid', value: 'hybrid' },
              { name: 'Memories', value: 'memories' },
              { name: 'Chunks', value: 'chunks' },
            ),
        ),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('profile')
        .setDescription('Show projected static + dynamic memory profile')
        .addStringOption((option) =>
          option.setName('namespace').setDescription('Namespace (defaults to user:<you>)'),
        ),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('forget')
        .setDescription('Soft-forget a memory by ID/vid prefix or query')
        .addStringOption((option) =>
          option.setName('target').setDescription('Memory vid/id prefix or topic query').setRequired(true),
        )
        .addStringOption((option) =>
          option.setName('namespace').setDescription('Namespace (defaults to user:<you>)'),
        )
        .addBooleanOption((option) =>
          option.setName('apply').setDescription('Apply semantic forget (default false = dry-run preview)'),
        ),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('root')
        .setDescription('Show join-semilattice DAH root and graph stats')
        .addStringOption((option) =>
          option.setName('namespace').setDescription('Namespace (defaults to user:<you>)'),
        ),
    ),
  new SlashCommandBuilder()
    .setName('emote')
    .setDescription('Read and write server emojis and message reactions')
    .addSubcommand((subcommand) =>
      subcommand.setName('list').setDescription('List custom emojis in this server'),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('create')
        .setDescription('Create a custom server emoji from an attachment or HTTPS image URL')
        .addStringOption((option) =>
          option
            .setName('name')
            .setDescription('Emoji name (2–32 letters, digits, or underscores)')
            .setRequired(true)
            .setMinLength(2)
            .setMaxLength(32),
        )
        .addAttachmentOption((option) => option.setName('image').setDescription('Image file (PNG, JPEG, GIF, or WebP, max 256 KB)'))
        .addStringOption((option) => option.setName('url').setDescription('Public HTTPS image URL (max 256 KB)')),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('rename')
        .setDescription('Rename a custom server emoji')
        .addStringOption((option) =>
          option.setName('emoji').setDescription('Existing emoji name, :name:, <:name:id>, or ID').setRequired(true),
        )
        .addStringOption((option) =>
          option
            .setName('name')
            .setDescription('New emoji name (2–32 letters, digits, or underscores)')
            .setRequired(true)
            .setMinLength(2)
            .setMaxLength(32),
        ),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('delete')
        .setDescription('Delete a custom server emoji')
        .addStringOption((option) =>
          option.setName('emoji').setDescription('Emoji name, :name:, <:name:id>, or ID').setRequired(true),
        ),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('react')
        .setDescription('Add an emoji reaction to a message')
        .addStringOption((option) =>
          option.setName('emoji').setDescription('Unicode emoji, :name:, <:name:id>, or emoji ID').setRequired(true),
        )
        .addStringOption((option) =>
          option.setName('message').setDescription('Target message ID (defaults to the latest message in this channel)'),
        ),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('unreact')
        .setDescription("Remove the bot's emoji reaction from a message")
        .addStringOption((option) =>
          option.setName('emoji').setDescription('Unicode emoji, :name:, <:name:id>, or emoji ID').setRequired(true),
        )
        .addStringOption((option) =>
          option.setName('message').setDescription('Target message ID (defaults to the latest message in this channel)'),
        ),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('reactions')
        .setDescription('List emoji reactions on a message')
        .addStringOption((option) =>
          option.setName('message').setDescription('Target message ID (defaults to the latest message in this channel)'),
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
