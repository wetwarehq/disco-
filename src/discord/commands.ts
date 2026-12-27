import { SlashCommandBuilder, type ApplicationCommandDataResolvable } from 'discord.js';
import type { Envelope } from '../envelope.js';
import type { VideoStyle } from '../tools/video.js';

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
    .setDescription('Create a Linear issue')
    .addStringOption((option) => option.setName('title').setDescription('Issue title').setRequired(true).setMaxLength(200))
    .addStringOption((option) => option.setName('description').setDescription('Issue description').setMaxLength(4000)),
  new SlashCommandBuilder()
    .setName('comment')
    .setDescription('Comment on a Linear issue')
    .addStringOption((option) => option.setName('issue').setDescription('Issue identifier, such as WET-198').setRequired(true))
    .addStringOption((option) => option.setName('text').setDescription('Comment text').setRequired(true).setMaxLength(4000)),
  new SlashCommandBuilder()
    .setName('linear')
    .setDescription('Read and update Linear issues')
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
    .setName('invest')
    .setDescription('Invest via Coinbase, Rainbow, or Hyperliquid (supports % sizing)')
    .addSubcommand((sub) =>
      sub
        .setName('start')
        .setDescription('Preview and approve an investment order (fixed or % amount)')
        .addStringOption((o) =>
          o
            .setName('venue')
            .setDescription('Venue to route to')
            .setRequired(true)
            .addChoices(
              { name: 'Coinbase', value: 'coinbase' },
              { name: 'Rainbow', value: 'rainbow' },
              { name: 'Hyperliquid', value: 'hyperliquid' },
            ),
        )
        .addStringOption((o) =>
          o.setName('from').setDescription('From amount & currency (e.g. $25 USDC, 50% SOL, $25)').setRequired(true),
        )
        .addStringOption((o) =>
          o.setName('to').setDescription('To currency (e.g. ETH, BTC, USDC)').setRequired(true),
        )
        .addStringOption((o) =>
          o
            .setName('side')
            .setDescription('Optional order side override')
            .addChoices(
              { name: 'buy', value: 'buy' },
              { name: 'sell', value: 'sell' },
              { name: 'swap', value: 'swap' },
              { name: 'long', value: 'long' },
              { name: 'short', value: 'short' },
              { name: 'close', value: 'close' },
            ),
        )
        .addStringOption((o) => o.setName('limit-price').setDescription('Optional limit price')),
    )
    .addSubcommand((sub) =>
      sub
        .setName('quote')
        .setDescription('Get a read-only quote without executing')
        .addStringOption((o) =>
          o
            .setName('venue')
            .setDescription('Venue')
            .setRequired(true)
            .addChoices(
              { name: 'Coinbase', value: 'coinbase' },
              { name: 'Rainbow', value: 'rainbow' },
              { name: 'Hyperliquid', value: 'hyperliquid' },
            ),
        )
        .addStringOption((o) =>
          o.setName('from').setDescription('From amount & currency (e.g. $25 USDC, 50% SOL, $25)').setRequired(true),
        )
        .addStringOption((o) =>
          o.setName('to').setDescription('To currency (e.g. ETH, BTC, USDC)').setRequired(true),
        )
        .addStringOption((o) =>
          o
            .setName('side')
            .setDescription('Optional side override')
            .addChoices(
              { name: 'buy', value: 'buy' },
              { name: 'sell', value: 'sell' },
              { name: 'swap', value: 'swap' },
              { name: 'long', value: 'long' },
              { name: 'short', value: 'short' },
            ),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('balances')
        .setDescription('Show invest venue balances')
        .addStringOption((o) =>
          o
            .setName('venue')
            .setDescription('Optional venue filter')
            .addChoices(
              { name: 'Coinbase', value: 'coinbase' },
              { name: 'Rainbow', value: 'rainbow' },
              { name: 'Hyperliquid', value: 'hyperliquid' },
            ),
        ),
    )
    .addSubcommand((sub) => sub.setName('positions').setDescription('Show open Hyperliquid positions'))
    .addSubcommand((sub) =>
      sub
        .setName('orders')
        .setDescription('Show open orders')
        .addStringOption((o) =>
          o
            .setName('venue')
            .setDescription('Optional venue filter')
            .addChoices(
              { name: 'Coinbase', value: 'coinbase' },
              { name: 'Hyperliquid', value: 'hyperliquid' },
            ),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('status')
        .setDescription('Check status of an approval or order')
        .addStringOption((o) => o.setName('id').setDescription('Approval ID').setRequired(true)),
    )
    .addSubcommand((sub) =>
      sub
        .setName('cancel')
        .setDescription('Cancel an open order')
        .addStringOption((o) =>
          o
            .setName('venue')
            .setDescription('Venue')
            .setRequired(true)
            .addChoices(
              { name: 'Coinbase', value: 'coinbase' },
              { name: 'Hyperliquid', value: 'hyperliquid' },
            ),
        )
        .addStringOption((o) => o.setName('order-id').setDescription('Venue order ID').setRequired(true)),
    )
    .addSubcommand((sub) => sub.setName('wallet').setDescription('Show Disco agent wallet addresses and venue status'))
    .addSubcommand((sub) => sub.setName('limits').setDescription('Show spend caps, 24h usage, and pause state'))
    .addSubcommand((sub) => sub.setName('pause').setDescription('Pause all trading writes'))
    .addSubcommand((sub) => sub.setName('resume').setDescription('Resume trading writes')),
  new SlashCommandBuilder()
    .setName('flip')
    .setDescription('Flip or exit via Kraken or Phantom (supports % sizing)')
    .addSubcommand((sub) =>
      sub
        .setName('end')
        .setDescription('Preview and approve a flip/exit order (fixed or % amount)')
        .addStringOption((o) =>
          o
            .setName('venue')
            .setDescription('Venue to route to')
            .setRequired(true)
            .addChoices(
              { name: 'Kraken', value: 'kraken' },
              { name: 'Phantom', value: 'phantom' },
            ),
        )
        .addStringOption((o) =>
          o.setName('from').setDescription('From amount & currency (e.g. 50% SOL, $25 USDC)').setRequired(true),
        )
        .addStringOption((o) =>
          o.setName('to').setDescription('To currency (e.g. USDC, SOL, BONK)').setRequired(true),
        )
        .addStringOption((o) =>
          o
            .setName('side')
            .setDescription('Optional order side override')
            .addChoices(
              { name: 'sell', value: 'sell' },
              { name: 'buy', value: 'buy' },
              { name: 'swap', value: 'swap' },
            ),
        )
        .addStringOption((o) => o.setName('limit-price').setDescription('Optional limit price (Kraken)')),
    )
    .addSubcommand((sub) =>
      sub
        .setName('quote')
        .setDescription('Get a read-only flip quote without executing')
        .addStringOption((o) =>
          o
            .setName('venue')
            .setDescription('Venue')
            .setRequired(true)
            .addChoices(
              { name: 'Kraken', value: 'kraken' },
              { name: 'Phantom', value: 'phantom' },
            ),
        )
        .addStringOption((o) =>
          o.setName('from').setDescription('From amount & currency (e.g. 50% SOL, $25 USDC)').setRequired(true),
        )
        .addStringOption((o) =>
          o.setName('to').setDescription('To currency (e.g. USDC, SOL, BONK)').setRequired(true),
        )
        .addStringOption((o) =>
          o
            .setName('side')
            .setDescription('Optional side override')
            .addChoices(
              { name: 'sell', value: 'sell' },
              { name: 'buy', value: 'buy' },
              { name: 'swap', value: 'swap' },
            ),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('balances')
        .setDescription('Show flip venue balances')
        .addStringOption((o) =>
          o
            .setName('venue')
            .setDescription('Optional venue filter')
            .addChoices(
              { name: 'Kraken', value: 'kraken' },
              { name: 'Phantom', value: 'phantom' },
            ),
        ),
    )
    .addSubcommand((sub) => sub.setName('orders').setDescription('Show open Kraken orders'))
    .addSubcommand((sub) =>
      sub
        .setName('status')
        .setDescription('Check status of a flip approval or order')
        .addStringOption((o) => o.setName('id').setDescription('Approval ID').setRequired(true)),
    )
    .addSubcommand((sub) =>
      sub
        .setName('cancel')
        .setDescription('Cancel an open Kraken order')
        .addStringOption((o) => o.setName('order-id').setDescription('Kraken order txid').setRequired(true)),
    )
    .addSubcommand((sub) => sub.setName('wallet').setDescription('Show Disco agent wallet addresses and venue status'))
    .addSubcommand((sub) => sub.setName('limits').setDescription('Show spend caps, 24h usage, and pause state'))
    .addSubcommand((sub) => sub.setName('pause').setDescription('Pause all trading writes'))
    .addSubcommand((sub) => sub.setName('resume').setDescription('Resume trading writes')),
  new SlashCommandBuilder()
    .setName('ensemble')
    .setDescription('Manage collaborative [agent]ensemble rooms')
    .addSubcommand((subcommand) =>
      subcommand
        .setName('start')
        .setDescription('Create an ensemble room for this channel or thread')
        .addStringOption((option) => option.setName('topic').setDescription('Optional room topic').setMaxLength(300))
        .addStringOption((option) => option.setName('room').setDescription('Optional custom room ID (lowercase slug)')),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('status')
        .setDescription('Show active ensemble room details')
        .addStringOption((option) => option.setName('room').setDescription('Room ID (defaults to current channel)')),
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('list').setDescription('List active ensemble rooms'),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('pad-read')
        .setDescription('Read the shared rustpad scratchpad for a room')
        .addStringOption((option) => option.setName('room').setDescription('Room ID (defaults to current channel)')),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('pad-append')
        .setDescription('Append text to the shared rustpad scratchpad')
        .addStringOption((option) => option.setName('text').setDescription('Text to append').setRequired(true).setMaxLength(4000))
        .addStringOption((option) => option.setName('room').setDescription('Room ID (defaults to current channel)')),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('tunnel')
        .setDescription('Expose a local port via bore [A2A] for this room')
        .addIntegerOption((option) =>
          option
            .setName('port')
            .setDescription('Local TCP port to tunnel (1-65535)')
            .setRequired(true)
            .setMinValue(1)
            .setMaxValue(65535),
        )
        .addStringOption((option) => option.setName('room').setDescription('Room ID (defaults to current channel)')),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('terminal')
        .setDescription('Start a shared sshx [A2A:code] terminal for this room')
        .addStringOption((option) => option.setName('room').setDescription('Room ID (defaults to current channel)')),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('surface')
        .setDescription('Publish a Percival [A2H] + JAX.js [Aa] Activity notebook for this room')
        .addStringOption((option) => option.setName('title').setDescription('Optional notebook title').setMaxLength(120))
        .addStringOption((option) => option.setName('room').setDescription('Room ID (defaults to current channel)')),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('workspace')
        .setDescription('Provision a Firecracker [/A] (or Docker fallback) workspace for this room')
        .addStringOption((option) => option.setName('room').setDescription('Room ID (defaults to current channel)')),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('stop')
        .setDescription('Close an active ensemble room')
        .addStringOption((option) => option.setName('room').setDescription('Room ID (defaults to current channel)')),
    ),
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
        if (command.name === 'roll-images') await commands.delete(command.id);
      }
    } catch (error) {
      console.log(
        JSON.stringify({
          t: new Date().toISOString(),
          msg: 'obsolete slash command removal failed',
          command: 'roll-images',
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
