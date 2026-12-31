import { ApplicationCommandOptionType, type ApplicationCommandDataResolvable } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import {
  COMMANDS,
  imageCommand,
  registerCommands,
  rollStoryCommand,
  slashEnvelope,
  videoCommand,
} from '../src/discord/commands.js';
import { ISSUE_ID } from '../src/tools/linear.js';

describe('COMMANDS', () => {
  it('defines the simplified slash commands with their expected option types', () => {
    expect(COMMANDS.map((command) => command.name)).toEqual([
      'ask',
      'voice',
      'roll',
      'video',
      'image',
      'issue',
      'research',
      'build',
      'analyse',
      'explore',
      'wallet',
      'host',
      'events',
      'emote',
      'news',
      'investigate',
      'simulate',
    ]);
    const ask = COMMANDS[0]!;
    expect(ask.options).toMatchObject([
      { name: 'prompt', type: ApplicationCommandOptionType.String, required: true },
      { name: 'image', type: ApplicationCommandOptionType.Attachment },
    ]);
    const voice = COMMANDS[1]!;
    expect(voice.options?.map((option) => option.name)).toEqual(['join', 'leave']);
    const roll = COMMANDS[2]!;
    expect(roll.description).toBe('Read a scene into a branching physics story');
    expect(roll.options).toMatchObject([
      { name: 'scene', type: ApplicationCommandOptionType.String, required: true },
    ]);
    const video = COMMANDS[3]!;
    expect(video.description).toBe('Generate a short video from text');
    expect(video.options).toMatchObject([
      { name: 'prompt', type: ApplicationCommandOptionType.String, required: true },
      {
        name: 'style',
        choices: [
          { name: 'Anime (Kling 4.5)', value: 'anime' },
          { name: 'Pseudoreal (HappyWan)', value: 'pseudoreal' },
          { name: 'Photoreal (Muse)', value: 'photoreal' },
        ],
      },
    ]);
    const image = COMMANDS[4]!;
    expect(image.description).toBe('Write a Midjourney prompt from text');
    expect(image.options).toMatchObject([
      { name: 'prompt', type: ApplicationCommandOptionType.String, required: true },
      {
        name: 'style',
        choices: [
          { name: 'Anime', value: 'anime' },
          { name: 'Real', value: 'photoreal' },
        ],
      },
    ]);
    const issue = COMMANDS[5]!;
    expect(issue.options?.map((option) => option.name)).toEqual([
      'create', 'comment', 'view', 'search', 'update', 'archive',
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
    expect(COMMANDS[6]!.options).toMatchObject([
      { name: 'subject', type: ApplicationCommandOptionType.String, required: true, max_length: 2000 },
      {
        name: 'mode',
        type: ApplicationCommandOptionType.String,
        choices: [
          { name: 'Research', value: 'research' },
          { name: 'Explain', value: 'explain' },
          { name: 'Confirm claim', value: 'confirm' },
          { name: 'Check defects', value: 'check' },
        ],
      },
      { name: 'issue', type: ApplicationCommandOptionType.String },
      {
        name: 'depth',
        type: ApplicationCommandOptionType.String,
        choices: [
          { name: 'quick', value: 'quick' },
          { name: 'deep', value: 'deep' },
        ],
      },
    ]);
    expect(COMMANDS[7]!.options).toMatchObject([
      { name: 'task', type: ApplicationCommandOptionType.String, required: true, max_length: 4000 },
      { name: 'repo', type: ApplicationCommandOptionType.String },
    ]);
    expect(COMMANDS[8]!.options).toMatchObject([
      { name: 'subject', type: ApplicationCommandOptionType.String, required: true, max_length: 4000 },
      { name: 'target', type: ApplicationCommandOptionType.String, max_length: 1000 },
      { name: 'data', type: ApplicationCommandOptionType.Attachment },
    ]);
    expect(COMMANDS[9]!.options?.map((option) => option.name)).toEqual(['start', 'stop']);
    expect(COMMANDS[10]!.options?.map((option) => option.name)).toEqual(['pay', 'invest', 'retrieve', 'balance', 'receive', 'connect', 'status', 'disconnect']);
    const host = COMMANDS[11]!;
    expect(host.options?.map((option) => option.name)).toEqual(['run', 'status']);
    const run = host.options?.find((option) => option.name === 'run');
    if (!run || run.type !== ApplicationCommandOptionType.Subcommand) throw new Error('missing host run subcommand');
    expect(run.options).toMatchObject([
      { name: 'command', type: ApplicationCommandOptionType.String, required: true, max_length: 1500 },
      { name: 'keys', type: ApplicationCommandOptionType.String, max_length: 500 },
    ]);
    const status = host.options?.find((option) => option.name === 'status');
    if (!status || status.type !== ApplicationCommandOptionType.Subcommand) throw new Error('missing host status subcommand');
    expect(status.options).toMatchObject([
      { name: 'id', type: ApplicationCommandOptionType.String, required: true, max_length: 100 },
    ]);
    expect(COMMANDS[12]!.options).toMatchObject([
      { name: 'context', type: ApplicationCommandOptionType.String, max_length: 4000 },
      { name: 'people', type: ApplicationCommandOptionType.String, max_length: 2000 },
      { name: 'location', type: ApplicationCommandOptionType.String, max_length: 500 },
      { name: 'time', type: ApplicationCommandOptionType.String, max_length: 200 },
    ]);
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
    expect(registrar.create).toHaveBeenCalledTimes(17);
    expect(registrar.set).not.toHaveBeenCalled();
  });

  it('continues creating commands after an individual failure', async () => {
    const create = vi.fn<(_def: ApplicationCommandDataResolvable) => Promise<unknown>>()
      .mockRejectedValueOnce(new Error('temporary failure'))
      .mockResolvedValue({});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await registerCommands({ create });
    expect(create).toHaveBeenCalledTimes(17);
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
          ['old-join', { id: 'old-join', name: 'join' }],
          ['old-leave', { id: 'old-leave', name: 'leave' }],
          ['active-image', { id: 'active-image', name: 'image' }],
          ['active-video', { id: 'active-video', name: 'video' }],
          ['old-explain', { id: 'old-explain', name: 'explain' }],
          ['old-confirm', { id: 'old-confirm', name: 'confirm' }],
          ['old-check', { id: 'old-check', name: 'check' }],
          ['old-stop', { id: 'old-stop', name: 'stop' }],
          ['old-recurse', { id: 'old-recurse', name: 'recurse' }],
          ['old-memory', { id: 'old-memory', name: 'memory' }],
          ['old-improve', { id: 'old-improve', name: 'improve' }],
          ['active-emote', { id: 'active-emote', name: 'emote' }],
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
      ['old-join'],
      ['old-leave'],
      ['old-explain'],
      ['old-confirm'],
      ['old-check'],
      ['old-stop'],
      ['old-recurse'],
      ['old-memory'],
      ['old-improve'],
    ]);
    expect(create).toHaveBeenCalledTimes(17);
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
  it('parses real as photoreal and treats pseudoreal as ordinary prompt text', () => {
    expect(imageCommand('<@123> image a red fox')).toEqual({ text: 'a red fox' });
    expect(imageCommand('<@!123> IMAGE real: a glass forest')).toEqual({
      text: 'a glass forest',
      style: 'photoreal',
    });
    expect(imageCommand('<@123> image pseudoreal: a glass forest')).toEqual({
      text: 'pseudoreal: a glass forest',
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

  it('preserves an explicit task override for /simulate', () => {
    const envelope = slashEnvelope('disco', { ...input, task: 'simulation' });
    expect(envelope.task).toBe('simulation');
  });
});
