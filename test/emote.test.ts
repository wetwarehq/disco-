import { describe, expect, it, vi } from 'vitest';
import { Events, MessageFlags, PermissionFlagsBits, type ChatInputCommandInteraction } from 'discord.js';
import {
  fetchEmojiImage,
  findGuildEmoji,
  formatGuildEmojisContext,
  formatGuildEmojiTable,
  formatReactionsTable,
  MAX_EMOJI_IMAGE_BYTES,
  parseEmoteDirectives,
  parseEmojiInput,
  resolveEmoji,
  validateEmojiName,
  type GuildEmojiInfo,
} from '../src/discord/emote.js';
import { BotClient } from '../src/discord/gateway.js';

const sampleEmojis: GuildEmojiInfo[] = [
  {
    id: '123456789012345678',
    name: 'party_blob',
    animated: true,
    format: '<a:party_blob:123456789012345678>',
    url: 'https://cdn.discordapp.com/emojis/123456789012345678.gif',
    available: true,
    managed: false,
  },
  {
    id: '987654321098765432',
    name: 'wetware',
    animated: false,
    format: '<:wetware:987654321098765432>',
    url: 'https://cdn.discordapp.com/emojis/987654321098765432.webp',
    available: true,
    managed: false,
  },
];

describe('emote helpers', () => {
  it('validates and normalizes emoji names', () => {
    expect(validateEmojiName('party_blob')).toBe('party_blob');
    expect(validateEmojiName(':wetware_2:')).toBe('wetware_2');
    expect(() => validateEmojiName('a')).toThrow(/2–32/);
    expect(() => validateEmojiName('bad-name')).toThrow(/2–32/);
    expect(() => validateEmojiName('x'.repeat(33))).toThrow(/2–32/);
  });

  it('parses custom, named, snowflake, and unicode emoji inputs', () => {
    expect(parseEmojiInput('<a:party_blob:123456789012345678>')).toEqual({
      kind: 'custom',
      animated: true,
      name: 'party_blob',
      id: '123456789012345678',
    });
    expect(parseEmojiInput('<:wetware:987654321098765432>')).toEqual({
      kind: 'custom',
      animated: false,
      name: 'wetware',
      id: '987654321098765432',
    });
    expect(parseEmojiInput(':party_blob:')).toEqual({ kind: 'name', name: 'party_blob' });
    expect(parseEmojiInput('123456789012345678')).toEqual({
      kind: 'custom',
      animated: false,
      name: '',
      id: '123456789012345678',
    });
    expect(parseEmojiInput('🪩')).toEqual({ kind: 'unicode', emoji: '🪩' });
  });

  it('resolves emojis against guild emojis and unicode', () => {
    expect(findGuildEmoji('PARTY_BLOB', sampleEmojis)?.id).toBe('123456789012345678');
    expect(resolveEmoji(':party_blob:', sampleEmojis)).toEqual({
      identifier: '<a:party_blob:123456789012345678>',
      id: '123456789012345678',
      display: '<a:party_blob:123456789012345678>',
    });
    expect(resolveEmoji('123456789012345678', sampleEmojis)).toEqual({
      identifier: '<a:party_blob:123456789012345678>',
      id: '123456789012345678',
      display: '<a:party_blob:123456789012345678>',
    });
    expect(resolveEmoji('🪩', sampleEmojis)).toEqual({
      identifier: '🪩',
      display: '🪩',
    });
    expect(() => resolveEmoji(':missing_emote:', sampleEmojis)).toThrow(/Unknown server emoji/);
    expect(() => resolveEmoji('111111111111111111', sampleEmojis)).toThrow(/Unknown server emoji ID/);
    expect(resolveEmoji('111111111111111111', sampleEmojis, { allowBareId: true })).toEqual({
      identifier: '111111111111111111',
      id: '111111111111111111',
      display: '111111111111111111',
    });
  });

  it('parses and strips fenced emote directives (capped at 5)', () => {
    const reply = [
      'Shipped!',
      '',
      '```emote',
      'react 🪩',
      'react :party_blob:',
      'unreact ⏳',
      'react 🔥',
      'react 🚀',
      'react 👀',
      '```',
    ].join('\n');
    const parsed = parseEmoteDirectives(reply);
    expect(parsed.visible).toBe('Shipped!');
    expect(parsed.directives).toEqual([
      { kind: 'react', emoji: '🪩' },
      { kind: 'react', emoji: ':party_blob:' },
      { kind: 'unreact', emoji: '⏳' },
      { kind: 'react', emoji: '🔥' },
      { kind: 'react', emoji: '🚀' },
    ]);
  });

  it('returns empty visible text for reaction-only emote directives', () => {
    const parsed = parseEmoteDirectives('```emote\nreact 👍\n```');
    expect(parsed.visible).toBe('');
    expect(parsed.directives).toEqual([{ kind: 'react', emoji: '👍' }]);
  });

  it('formats guild emoji context and Markdown tables', () => {
    const ctx = formatGuildEmojisContext(sampleEmojis);
    expect(ctx).toContain('# Server emojis (read-write)');
    expect(ctx).toContain(':party_blob: = <a:party_blob:123456789012345678>');
    expect(ctx).toContain(':wetware: = <:wetware:987654321098765432>');

    const emojiTable = formatGuildEmojiTable(sampleEmojis);
    expect(emojiTable).toContain('| Emoji | Name | ID | Animated |');
    expect(emojiTable).toContain('`:party_blob:`');

    const reactionTable = formatReactionsTable([
      { emoji: '🪩', id: null, name: '🪩', animated: false, count: 2, me: true, users: ['alice', 'disco'] },
    ]);
    expect(reactionTable).toContain('| Emoji | Count | Bot | Users |');
    expect(reactionTable).toContain('alice, disco');
  });

  it('downloads valid emoji images and rejects unsafe URLs, wrong types, or >256KB files', async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const okFetch = vi.fn(async () => new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } }));
    const downloaded = await fetchEmojiImage('https://example.com/icon.png', okFetch);
    expect(downloaded.contentType).toBe('image/png');
    expect(downloaded.bytes.equals(pngBytes)).toBe(true);

    await expect(fetchEmojiImage('http://example.com/icon.png', okFetch)).rejects.toThrow(/https/);
    await expect(fetchEmojiImage('https://127.0.0.1/icon.png', okFetch)).rejects.toThrow(/not public/);

    const badTypeFetch = vi.fn(async () => new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html' } }));
    await expect(fetchEmojiImage('https://example.com/page', badTypeFetch)).rejects.toThrow(/Unsupported emoji image type/);

    const bigBytes = Buffer.alloc(MAX_EMOJI_IMAGE_BYTES + 1, 1);
    const tooBigFetch = vi.fn(async () => new Response(bigBytes, { status: 200, headers: { 'content-type': 'image/png' } }));
    await expect(fetchEmojiImage('https://example.com/big.png', tooBigFetch)).rejects.toThrow(/256 KB/);
  });
});

describe('BotClient read-write emojis & /emote command', () => {
  function makeBot() {
    const bot = new BotClient(
      { name: 'disco', tokenEnv: 'DISCORD_TOKEN_DISCO', role: '', channels: [] },
      vi.fn(),
    );
    Object.defineProperty(bot.client, 'user', {
      value: { id: '111111111111111111', username: 'disco' },
      configurable: true,
    });
    return bot;
  }

  it('lists, creates, renames, and deletes custom guild emojis', async () => {
    const bot = makeBot();
    const edit = vi.fn(async ({ name }: { name: string }) => ({
      id: '987654321098765432',
      name,
      animated: false,
      available: true,
      managed: false,
      imageURL: () => 'https://cdn.discordapp.com/emojis/987654321098765432.webp',
      toString: () => `<:${name}:987654321098765432>`,
    }));
    const del = vi.fn(async () => {});
    const existing = new Map([
      [
        '987654321098765432',
        {
          id: '987654321098765432',
          name: 'wetware',
          animated: false,
          available: true,
          managed: false,
          imageURL: () => 'https://cdn.discordapp.com/emojis/987654321098765432.webp',
          toString: () => '<:wetware:987654321098765432>',
          edit,
          delete: del,
        },
      ],
    ]);
    const create = vi.fn(async ({ name }: { name: string }) => ({
      id: '555555555555555555',
      name,
      animated: false,
      available: true,
      managed: false,
      imageURL: () => 'https://cdn.discordapp.com/emojis/555555555555555555.webp',
      toString: () => `<:${name}:555555555555555555>`,
    }));
    vi.spyOn(bot.client.guilds, 'fetch').mockResolvedValue({
      emojis: {
        fetch: vi.fn(async () => existing),
        create,
      },
    } as never);

    const listed = await bot.listGuildEmojis('222222222222222222');
    expect(listed).toHaveLength(1);
    expect(listed[0]!.name).toBe('wetware');

    const created = await bot.createGuildEmoji('222222222222222222', {
      name: 'disco_ball',
      image: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    });
    expect(created.format).toBe('<:disco_ball:555555555555555555>');
    expect(create).toHaveBeenCalledWith({
      attachment: expect.stringMatching(/^data:image\/png;base64,/),
      name: 'disco_ball',
    });

    const renamed = await bot.renameGuildEmoji('222222222222222222', ':wetware:', 'wetware_v2');
    expect(renamed.name).toBe('wetware_v2');
    expect(edit).toHaveBeenCalledWith({ name: 'wetware_v2' });

    const deleted = await bot.deleteGuildEmoji('222222222222222222', 'wetware');
    expect(deleted.id).toBe('987654321098765432');
    expect(del).toHaveBeenCalledTimes(1);
  });

  it('reads, adds, and removes message reactions', async () => {
    const bot = makeBot();
    const react = vi.fn(async () => {});
    const removeUser = vi.fn(async () => {});
    const reactionEntry = {
      emoji: { id: null, name: '🪩', animated: false, toString: () => '🪩' },
      count: 3,
      countDetails: { normal: 2, burst: 1 },
      me: true,
      users: {
        fetch: vi.fn(async (opts?: { type?: number }) =>
          opts?.type === 1
            ? new Map([['2', { id: '2', username: 'superfan' }]])
            : new Map([
                ['1', { id: '1', username: 'mc' }],
                ['3', { id: '3', username: 'mc' }],
              ]),
        ),
        remove: removeUser,
      },
    };
    const message = {
      id: '333333333333333333',
      guildId: null,
      react,
      reactions: {
        cache: new Map([['🪩', reactionEntry]]),
        resolve: vi.fn((id: string) => (id === '🪩' ? reactionEntry : null)),
      },
    };
    vi.spyOn(bot.client.channels, 'fetch').mockResolvedValue({
      isTextBased: () => true,
      messages: {
        fetch: vi.fn(async () => message),
      },
    } as never);

    const reactions = await bot.getMessageReactions('444444444444444444', '333333333333333333', true);
    expect(reactions).toEqual([
      { emoji: '🪩', id: null, name: '🪩', animated: false, count: 3, me: true, users: ['mc', 'mc', 'superfan'] },
    ]);

    const added = await bot.reactToMessage('444444444444444444', '333333333333333333', '🪩');
    expect(added).toEqual({ emoji: '🪩', messageId: '333333333333333333' });
    expect(react).toHaveBeenCalledWith('🪩');

    const removed = await bot.unreactFromMessage('444444444444444444', '333333333333333333', '🪩');
    expect(removed).toEqual({ emoji: '🪩', messageId: '333333333333333333' });
    expect(removeUser).toHaveBeenCalledWith('111111111111111111');
  });

  it('rejects /emote create when user lacks CreateGuildExpressions permission', async () => {
    const bot = makeBot();
    const reply = vi.fn(async () => {});
    const interaction = {
      isModalSubmit: () => false,
      isButton: () => false,
      isChatInputCommand: () => true,
      commandName: 'emote',
      guildId: '222222222222222222',
      channelId: '444444444444444444',
      user: { id: '999', username: 'mc' },
      memberPermissions: { has: (p: bigint) => p === PermissionFlagsBits.ManageGuildExpressions },
      appPermissions: { has: (p: bigint) => p === PermissionFlagsBits.CreateGuildExpressions },
      options: {
        getSubcommand: () => 'create',
      },
      reply,
    } as unknown as ChatInputCommandInteraction;

    bot.client.emit(Events.InteractionCreate, interaction);
    await vi.waitFor(() => expect(reply).toHaveBeenCalledTimes(1));
    expect(reply).toHaveBeenCalledWith({
      content: 'You need the **Create Expressions** permission to create server emojis.',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  });

  it('rejects /emote reactions when member lacks ReadMessageHistory permission', async () => {
    const bot = makeBot();
    const reply = vi.fn(async () => {});
    const interaction = {
      isModalSubmit: () => false,
      isButton: () => false,
      isChatInputCommand: () => true,
      commandName: 'emote',
      guildId: '222222222222222222',
      channelId: '444444444444444444',
      user: { id: '999', username: 'mc' },
      memberPermissions: { has: () => false },
      appPermissions: { has: () => true },
      options: {
        getSubcommand: () => 'reactions',
      },
      reply,
    } as unknown as ChatInputCommandInteraction;

    bot.client.emit(Events.InteractionCreate, interaction);
    await vi.waitFor(() => expect(reply).toHaveBeenCalledTimes(1));
    expect(reply).toHaveBeenCalledWith({
      content: 'You need the **Read Message History** permission to access message reactions here.',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  });
});
