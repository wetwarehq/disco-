import { ApplicationCommandOptionType, type ApplicationCommandDataResolvable } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import {
  COMMANDS,
  imageCommand,
  registerCommands,
  rollCommand,
  rollStoryCommand,
  slashEnvelope,
  videoCommand,
} from '../src/discord/commands.js';
import { ISSUE_ID } from '../src/tools/linear.js';

describe('COMMANDS', () => {
  it('defines the slash commands with their expected option types', () => {
    expect(COMMANDS.map((command) => command.name)).toEqual([
      'ask',
      'join',
      'leave',
      'roll',
      'video',
      'image',
      'issue',
      'research',
      'explain',
      'confirm',
      'check',
      'build',
      'recurse',
      'analyse',
      'explore',
      'stop',
      'wallet',
      'event',
      'memory',
      'emote',
    ]);
    const ask = COMMANDS[0]!;
    expect(ask.options).toMatchObject([
      { name: 'prompt', type: ApplicationCommandOptionType.String, required: true },
      { name: 'image', type: ApplicationCommandOptionType.Attachment },
    ]);
    expect(COMMANDS[1]!.options).toEqual([]);
    expect(COMMANDS[2]!.options).toEqual([]);
    expect(COMMANDS[3]!.description).toBe('Read a scene into a branching physics story');
    expect(COMMANDS[3]!.options).toMatchObject([
      { name: 'scene', type: ApplicationCommandOptionType.String },
      { name: 'image', type: ApplicationCommandOptionType.Attachment },
      { name: 'count', type: ApplicationCommandOptionType.Integer, min_value: 1, max_value: 8 },
    ]);
    expect(COMMANDS[3]!.options?.find((option) => option.name === 'count')?.description).toBe(
      'Shot prompt count (default 3)',
    );
    expect(COMMANDS[4]!.options).toMatchObject([
      { name: 'prompt', type: ApplicationCommandOptionType.String, required: true },
      {
        name: 'style',
        type: ApplicationCommandOptionType.String,
        choices: [
          { name: 'Photoreal', value: 'photoreal' },
          { name: 'Pseudoreal', value: 'pseudoreal' },
          { name: 'Anime', value: 'anime' },
        ],
      },
    ]);
    expect(COMMANDS[5]!.options).toMatchObject([
      { name: 'prompt', type: ApplicationCommandOptionType.String, required: true },
      {
        name: 'style',
        type: ApplicationCommandOptionType.String,
        choices: [
          { name: 'Photoreal', value: 'photoreal' },
          { name: 'Pseudoreal', value: 'pseudoreal' },
          { name: 'Anime', value: 'anime' },
        ],
      },
    ]);
    const issue = COMMANDS[6]!;
    expect(issue.options?.map((option) => option.name)).toEqual([
      'create', 'comment', 'view', 'search', 'update', 'edit-comment', 'archive', 'unarchive', 'projects', 'cycles', 'docs',
    ]);
    const createSub = issue.options?.find((option) => option.name === 'create');
    if (!createSub || createSub.type !== ApplicationCommandOptionType.Subcommand) throw new Error('missing create subcommand');
    expect(createSub.options).toMatchObject([
      { name: 'title', type: ApplicationCommandOptionType.String, required: true, max_length: 200 },
      { name: 'description', type: ApplicationCommandOptionType.String, max_length: 4000 },
    ]);
    const commentSub = issue.options?.find((option) => option.name === 'comment');
    if (!commentSub || commentSub.type !== ApplicationCommandOptionType.Subcommand) throw new Error('missing comment subcommand');
    expect(commentSub.options).toMatchObject([
      { name: 'issue', type: ApplicationCommandOptionType.String, required: true },
      { name: 'text', type: ApplicationCommandOptionType.String, required: true, max_length: 4000 },
    ]);
    const update = issue.options?.find((option) => option.name === 'update');
    if (!update || update.type !== ApplicationCommandOptionType.Subcommand) throw new Error('missing update subcommand');
    const updateOptions = update.options ?? [];
    expect(updateOptions.map((option) => option.name)).toEqual([
      'issue', 'status', 'assignee', 'priority', 'add-labels', 'remove-labels', 'title', 'description',
      'project', 'cycle', 'due', 'estimate', 'parent',
    ]);
    expect(updateOptions.find((option) => option.name === 'issue')).toMatchObject({
      type: ApplicationCommandOptionType.String,
      required: true,
    });
    expect(updateOptions.find((option) => option.name === 'priority')).toMatchObject({
      choices: [
        { name: 'None', value: 'none' },
        { name: 'Urgent', value: 'urgent' },
        { name: 'High', value: 'high' },
        { name: 'Medium', value: 'medium' },
        { name: 'Low', value: 'low' },
      ],
    });
    expect(updateOptions.find((option) => option.name === 'add-labels')).toMatchObject({
      type: ApplicationCommandOptionType.String,
    });
    expect(updateOptions.find((option) => option.name === 'cycle')).toMatchObject({
      type: ApplicationCommandOptionType.String,
    });
    expect(updateOptions.find((option) => option.name === 'estimate')).toMatchObject({
      type: ApplicationCommandOptionType.String,
    });
    const view = issue.options?.find((option) => option.name === 'view');
    if (!view || view.type !== ApplicationCommandOptionType.Subcommand) throw new Error('missing view subcommand');
    expect(view.options).toMatchObject([
      { name: 'issue', type: ApplicationCommandOptionType.String, required: true },
    ]);
    expect(COMMANDS[7]!.options).toMatchObject([
      { name: 'subject', type: ApplicationCommandOptionType.String, required: true, max_length: 500 },
      { name: 'issue', type: ApplicationCommandOptionType.String },
      {
        name: 'depth',
        type: ApplicationCommandOptionType.String,
        description: 'quick: abstracts only; deep (default): read top papers',
        choices: [
          { name: 'quick', value: 'quick' },
          { name: 'deep', value: 'deep' },
        ],
      },
    ]);
    expect(COMMANDS[8]!.options).toMatchObject([
      { name: 'target', type: ApplicationCommandOptionType.String, required: true, max_length: 2000 },
    ]);
    expect(COMMANDS[9]!.options).toMatchObject([
      { name: 'claim', type: ApplicationCommandOptionType.String, required: true, max_length: 1000 },
      {
        name: 'depth',
        type: ApplicationCommandOptionType.String,
        choices: [
          { name: 'quick', value: 'quick' },
          { name: 'deep', value: 'deep' },
        ],
      },
    ]);
    expect(COMMANDS[10]!.options).toMatchObject([
      { name: 'target', type: ApplicationCommandOptionType.String, required: true, max_length: 2000 },
    ]);
    expect(COMMANDS[11]!.options).toMatchObject([
      { name: 'repo', type: ApplicationCommandOptionType.String, required: true },
      { name: 'task', type: ApplicationCommandOptionType.String, required: true, max_length: 4000 },
    ]);
    expect(COMMANDS[12]!.options).toMatchObject([
      { name: 'feature', type: ApplicationCommandOptionType.String, required: true },
      {
        name: 'source',
        type: ApplicationCommandOptionType.String,
        required: true,
        choices: [
          { name: 'Antigravity', value: 'antigravity' },
          { name: 'Prime Intellect', value: 'prime-intellect' },
        ],
      },
      { name: 'repo', type: ApplicationCommandOptionType.String },
    ]);
    expect(COMMANDS[13]!.options).toMatchObject([
      { name: 'subject', type: ApplicationCommandOptionType.String, required: true, max_length: 4000 },
      { name: 'target', type: ApplicationCommandOptionType.String, max_length: 1000 },
      { name: 'data', type: ApplicationCommandOptionType.Attachment },
    ]);
    expect(COMMANDS[14]!.options).toMatchObject([
      { name: 'topic', type: ApplicationCommandOptionType.String, max_length: 500 },
    ]);
    expect(COMMANDS[15]!.options).toEqual([]);
    expect(ISSUE_ID.test('WET-198')).toBe(true);
    expect(ISSUE_ID.test('wet198')).toBe(false);
    expect(ISSUE_ID.test('WET-')).toBe(false);
  });
});

describe('registerCommands', () => {
  it('creates every command separately and never bulk-overwrites commands', async () => {
    const registrar = {
      create: vi.fn(async (_def: ApplicationCommandDataResolvable) => ({})),
      set: vi.fn(),
    };
    await registerCommands(registrar);
    expect(registrar.create).toHaveBeenCalledTimes(20);
    expect(registrar.set).not.toHaveBeenCalled();
  });

  it('continues creating commands after an individual failure', async () => {
    const create = vi.fn<(_def: ApplicationCommandDataResolvable) => Promise<unknown>>()
      .mockRejectedValueOnce(new Error('temporary failure'))
      .mockResolvedValue({});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await registerCommands({ create });
    expect(create).toHaveBeenCalledTimes(20);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('removes retired slash commands without replacing the command set', async () => {
    const create = vi.fn(async () => {});
    const remove = vi.fn(async (_id: string) => {});
    await registerCommands({
      create,
      fetch: async () =>
        new Map([
          ['legacy', { id: 'legacy', name: 'roll-images' }],
          ['ens', { id: 'ens', name: 'ensemble' }],
          ['lin', { id: 'lin', name: 'linear' }],
          ['com', { id: 'com', name: 'comment' }],
          ['old-invest', { id: 'old-invest', name: 'invest' }],
          ['old-flip', { id: 'old-flip', name: 'flip' }],
          ['launch', { id: 'launch', name: 'launch' }],
        ]),
      delete: remove,
    });
    expect(remove.mock.calls).toEqual([
      ['legacy'],
      ['ens'],
      ['lin'],
      ['com'],
      ['old-invest'],
      ['old-flip'],
    ]);
    expect(create).toHaveBeenCalledTimes(20);
  });
});

describe('rollCommand', () => {
  it('parses a Discord user mention before the alias', () => {
    expect(rollCommand('<@123> roll-images cat')).toBe('cat');
  });

  it('accepts an alias without text', () => {
    expect(rollCommand('<@123> roll-images')).toBe('');
  });

  it('matches case-insensitively', () => {
    expect(rollCommand('<@123> ROLL-IMAGES night sky')).toBe('night sky');
  });

  it('returns null for other commands', () => {
    expect(rollCommand('<@123> join')).toBeNull();
    expect(rollCommand('<@123>, roll-images cat')).toBe('cat');
  });
});

describe('rollStoryCommand', () => {
  it('parses a scene after the Discord mention', () => {
    expect(rollStoryCommand('<@123> roll a ball across the room')).toBe('a ball across the room');
  });

  it('accepts an empty scene and does not capture roll-images', () => {
    expect(rollStoryCommand('<@123> roll')).toBe('');
    expect(rollStoryCommand('<@123> roll-images cat')).toBeNull();
    expect(rollStoryCommand('<@123> join')).toBeNull();
  });
});

describe('videoCommand', () => {
  it('parses a Discord mention and optional style prefix', () => {
    expect(videoCommand('<@123> video make a spaceship')).toEqual({ text: 'make a spaceship' });
    expect(videoCommand('<@!123> VIDEO anime: a fox jumps over a moon')).toEqual({
      text: 'a fox jumps over a moon',
      style: 'anime',
    });
  });

  it('returns null for commands outside the video alias', () => {
    expect(videoCommand('<@123> join')).toBeNull();
    expect(videoCommand('<@123> video')).toEqual({ text: '' });
  });
});

describe('imageCommand', () => {
  it('parses an image alias and optional style prefix', () => {
    expect(imageCommand('<@123> image a red fox')).toEqual({ text: 'a red fox' });
    expect(imageCommand('<@!123> IMAGE pseudoreal: a glass forest')).toEqual({
      text: 'a glass forest',
      style: 'pseudoreal',
    });
  });

  it('returns null for other aliases', () => {
    expect(imageCommand('<@123> video a fox')).toBeNull();
  });
});

describe('slashEnvelope', () => {
  const input = {
    id: 'i-1',
    guildId: 'g-1',
    channelId: 't-1',
    parentId: 'c-1',
    isThread: true,
    userId: 'u-1',
    userName: 'planner',
    prompt: 'Describe this image.',
    attachment: { name: 'image.png', url: 'https://example.test/image.png', contentType: 'image/png' },
  };

  it('maps thread and attachment data into an envelope', () => {
    expect(slashEnvelope('disco', input)).toMatchObject({
      id: 'disco:slash:i-1',
      bot: 'disco',
      guildId: 'g-1',
      channelId: 't-1',
      parentChannelId: 'c-1',
      threadId: 't-1',
      userId: 'u-1',
      userName: 'planner',
      text: 'Describe this image.',
      attachments: [{ name: 'image.png', url: 'https://example.test/image.png', contentType: 'image/png' }],
      hops: 0,
    });
  });

  it('uses the channel as parent and clears threadId outside threads', () => {
    const envelope = slashEnvelope('disco', { ...input, isThread: false, parentId: null });
    expect(envelope.parentChannelId).toBe('t-1');
    expect(envelope.threadId).toBeNull();
  });
});
