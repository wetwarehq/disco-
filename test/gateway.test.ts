import { afterEach, describe, expect, it, vi } from 'vitest';
import { Events, MessageFlags, PermissionFlagsBits, type ButtonInteraction, type ChatInputCommandInteraction, type Webhook } from 'discord.js';
import { chunk, DISCORD_LIMIT } from '../src/discord/chunk.js';
import {
  BotClient,
  launchRow,
  parseDotCallsign,
  personaForUsername,
  prefixPersonaChunk,
  voiceCommand,
  voiceEnvelope,
} from '../src/discord/gateway.js';
import type { PersonaConfig } from '../src/fleet/config.js';
import type { BuildRequest, BuildStartResult } from '../src/tools/build.js';
import type { VideoResult } from '../src/tools/video.js';
import type { RubricDef, RubricResult } from '../src/tools/rubrics.js';
import { LinearResolveError } from '../src/tools/linear.js';
import { parseLinearWritePlan, type LinearIntentOp } from '../src/tools/linear-intent.js';
import type { LinearOps } from '../src/tools/linear-ops.js';
import type { ParsedTextResult } from '../src/tools/parse-run.js';
import type { ParseResult } from '../src/tools/parse.js';
import type { AnalyzeRunners } from '../src/tools/analyze.js';
import type { ExploreThread, Queue } from '../src/queue/queue.js';
import type { Envelope } from '../src/envelope.js';

const app = { id: 'my-app', url: 'https://apps.example/a/my-app/' };
type ExploreStore = Pick<
  Queue,
  'startExploreThread' | 'getExploreThread' | 'touchExploreThread' | 'stopExploreThread'
>;

function makeExploreStore(): ExploreStore {
  const rows = new Map<string, ExploreThread>();
  return {
    startExploreThread: vi.fn((thread: ExploreThread) => {
      rows.set(thread.threadId, thread);
    }),
    getExploreThread: vi.fn((threadId: string) => rows.get(threadId) ?? null),
    touchExploreThread: vi.fn((threadId: string, now = Date.now()) => {
      const thread = rows.get(threadId);
      if (!thread) return false;
      rows.set(threadId, { ...thread, lastActivity: now });
      return true;
    }),
    stopExploreThread: vi.fn((threadId: string) => rows.delete(threadId)),
  };
}

describe('launchRow', () => {
  it('includes the Discord launch button when Activities are enabled', () => {
    const buttons = launchRow(app, true).toJSON().components;
    expect(buttons).toHaveLength(2);
    expect(buttons[0]).toMatchObject({ custom_id: 'launch:my-app', label: 'Launch in Discord' });
    expect(buttons[1]).toMatchObject({
      label: 'Open in browser',
      style: 5,
      url: app.url,
    });
  });

  it('includes only the browser link when Activities are disabled', () => {
    const buttons = launchRow(app, false).toJSON().components;
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toMatchObject({
      label: 'Open in browser',
      style: 5,
      url: app.url,
    });
  });
});

describe('voiceCommand', () => {
  it('strips Discord mention tokens from raw message content', () => {
    expect(voiceCommand('<@!123> join voice')).toBe('join');
    expect(voiceCommand('<@123> hello')).toBeNull();
    expect(voiceCommand('<@123>, join')).toBe('join');
    expect(voiceCommand('<@123>: leave voice')).toBe('leave');
  });
});

describe('temp mode ingress', () => {
  const clients: BotClient[] = [];

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.destroy()));
    vi.restoreAllMocks();
  });

  const makeBot = (onMessage = vi.fn(), messageOwner = true) => {
    const bot = new BotClient(
      { name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] },
      onMessage,
      null,
      undefined,
      undefined,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      messageOwner,
    );
    clients.push(bot);
    return { bot, onMessage };
  };

  const message = (content: string, guildId: string | null = 'guild') => ({
    id: `message-${content}`,
    author: { bot: false, id: 'user', username: 'alice' },
    system: false,
    content,
    cleanContent: content,
    channel: { isThread: () => false },
    channelId: 'channel',
    guildId,
    mentions: { has: () => false },
    attachments: new Map(),
    reference: null,
  });

  it.each(['.hi', '. hi'])('treats %s as an ephemeral addressed guild message', (content) => {
    expect(parseDotCallsign(content)).toBe('hi');
    const { bot, onMessage } = makeBot();

    bot.client.emit(Events.MessageCreate, message(content) as never);

    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ text: 'hi', ephemeral: true }), true);
  });

  it.each(['...', '.', '..x'])('does not parse %s as a guild callsign', (content) => {
    expect(parseDotCallsign(content)).toBeNull();
    const { bot, onMessage } = makeBot();

    bot.client.emit(Events.MessageCreate, message(content) as never);

    expect(onMessage).toHaveBeenCalledOnce();
    expect(onMessage.mock.calls[0]?.[0]).toMatchObject({ text: content });
    expect(onMessage.mock.calls[0]?.[0]).not.toHaveProperty('ephemeral');
    expect(onMessage.mock.calls[0]?.[1]).toBe(false);
  });

  it('routes guild dot callsigns only through the first-bot owner', () => {
    const first = makeBot();
    const other = makeBot(vi.fn(), false);
    const incoming = message('. hi');

    first.bot.client.emit(Events.MessageCreate, incoming as never);
    other.bot.client.emit(Events.MessageCreate, incoming as never);

    expect(first.onMessage).toHaveBeenCalledOnce();
    expect(other.onMessage).not.toHaveBeenCalled();
  });

  it('marks DM messages ephemeral and strips a dot prefix', () => {
    const { bot, onMessage } = makeBot();
    bot.client.emit(Events.MessageCreate, message('. hi', null) as never);

    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ text: 'hi', ephemeral: true }), true);

    const plain = makeBot();
    plain.bot.client.emit(Events.MessageCreate, message('hello', null) as never);
    expect(plain.onMessage).toHaveBeenCalledWith(expect.objectContaining({ text: 'hello', ephemeral: true }), false);
  });

  it('marks voice envelopes ephemeral', () => {
    expect(voiceEnvelope('disco', 'guild', 'voice', 'user', 'alice', 'hello')).toMatchObject({
      guildId: 'guild',
      channelId: 'voice',
      text: 'hello',
      voice: true,
      ephemeral: true,
    });
  });
});

describe('/explore and active explore threads', () => {
  const clients: BotClient[] = [];

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.destroy()));
    vi.restoreAllMocks();
  });

  const makeClient = (
    onMessage = vi.fn(),
    store = makeExploreStore(),
    nameThread: ((subject: string) => Promise<string>) | null = null,
    botName = 'disco',
    routesWithoutMention: ((envelope: Envelope) => boolean) | null = null,
  ) => {
    const client = new BotClient(
      { name: botName, tokenEnv: 'TOKEN', role: '', channels: [] },
      onMessage,
      null,
      undefined,
      undefined,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      nameThread,
      true,
      null,
      store,
      routesWithoutMention ?? (() => false),
    );
    clients.push(client);
    return client;
  };

  const makeInteraction = ({
    commandName = 'explore',
    topic = 'A new feature',
    guildId = 'guild-1',
    channel = null,
  }: {
    commandName?: string;
    topic?: string | null;
    guildId?: string | null;
    channel?: unknown;
  } = {}) => {
    const starter = {
      startThread: vi.fn(async () => ({ id: 'thread-1' })),
      delete: vi.fn(async () => {}),
    };
    const textChannel = channel ?? {
      id: 'channel-1',
      isTextBased: () => true,
      isThread: () => false,
      isSendable: () => true,
      send: vi.fn(async () => starter),
    };
    const mocks = {
      commandName,
      guildId,
      channelId: 'channel-1',
      user: { id: 'user-1', username: 'alice' },
      options: { getString: (name: string) => (name === 'topic' ? topic : null) },
      appPermissions: { has: vi.fn().mockReturnValue(true) },
      reply: vi.fn(async (_options: unknown) => {}),
      deferReply: vi.fn(async (_options?: unknown) => {}),
      editReply: vi.fn(async (_options: unknown) => {}),
      followUp: vi.fn(async (_options: unknown) => {}),
      channel: textChannel,
    };
    return { interaction: mocks as unknown as ChatInputCommandInteraction, mocks, starter, textChannel };
  };

  const handle = (client: BotClient, interaction: ChatInputCommandInteraction) =>
    (client as unknown as { handleChatInput: (interaction: ChatInputCommandInteraction) => Promise<void> })
      .handleChatInput(interaction);

  const message = ({
    content = 'hello',
    threadId = 'thread-1',
    guildId = 'guild-1',
    authorBot = false,
    system = false,
    mentioned = false,
    reference = null,
  }: {
    content?: string;
    threadId?: string | null;
    guildId?: string | null;
    authorBot?: boolean;
    system?: boolean;
    mentioned?: boolean;
    reference?: { messageId: string } | null;
  } = {}) => ({
    id: `message-${content}`,
    author: { bot: authorBot, id: 'user-1', username: 'alice' },
    system,
    content,
    cleanContent: content,
    channel: {
      id: threadId ?? 'channel-1',
      parentId: 'channel-1',
      isThread: () => threadId !== null,
      isSendable: () => true,
      send: vi.fn(async () => ({})),
    },
    channelId: threadId ?? 'channel-1',
    guildId,
    mentions: { has: () => mentioned },
    attachments: new Map(),
    reference,
    reply: vi.fn(async (_options: unknown) => {}),
  });

  it('creates an auto-named thread and persists the starting bot', async () => {
    const store = makeExploreStore();
    const nameThread = vi.fn(async () => 'feature-ideas-chat');
    const client = makeClient(vi.fn(), store, nameThread);
    const { interaction, mocks, starter, textChannel } = makeInteraction();

    await handle(client, interaction);

    expect(nameThread).toHaveBeenCalledWith('A new feature');
    expect((textChannel as { send: ReturnType<typeof vi.fn> }).send).toHaveBeenCalledWith({
      content: 'Explore: A new feature',
      allowedMentions: { parse: [] },
    });
    expect(starter.startThread).toHaveBeenCalledWith({
      name: 'feature-ideas-chat',
      autoArchiveDuration: 1440,
    });
    expect(store.startExploreThread).toHaveBeenCalledWith({
      threadId: 'thread-1',
      bot: 'disco',
      guildId: 'guild-1',
      startedBy: 'user-1',
      lastActivity: expect.any(Number),
    });
    expect(mocks.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(mocks.editReply).toHaveBeenCalledWith({
      content: 'Cruise control on. <#thread-1>',
      allowedMentions: { parse: [] },
    });
  });

  it('refuses cruise control where the normal route already replies', async () => {
    const store = makeExploreStore();
    const routesWithoutMention = vi.fn((envelope: Envelope) => envelope.parentChannelId === 'channel-1');
    const client = makeClient(vi.fn(), store, null, 'disco', routesWithoutMention);
    const explore = makeInteraction();

    await handle(client, explore.interaction);

    expect(explore.mocks.reply).toHaveBeenCalledWith({
      content: 'This channel already replies to every message.',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
    expect((explore.textChannel as { send: ReturnType<typeof vi.fn> }).send).not.toHaveBeenCalled();
    expect(store.startExploreThread).not.toHaveBeenCalled();

    store.startExploreThread({
      threadId: 'thread-1',
      bot: 'disco',
      guildId: 'guild-1',
      startedBy: 'user-1',
      lastActivity: Date.now(),
    });
    const stop = makeInteraction({
      commandName: 'stop',
      channel: { id: 'thread-1', parentId: 'channel-1', isThread: () => true },
    });
    await handle(client, stop.interaction);
    expect(stop.mocks.reply).toHaveBeenCalledWith({
      content: "This channel always replies; cruise control can't be turned off here.",
      allowedMentions: { parse: [] },
    });

    Object.defineProperty(client.client, 'user', { configurable: true, value: { id: '123' } });
    const mentionStop = message({ content: '<@123> stop', mentioned: true });
    client.client.emit(Events.MessageCreate, mentionStop as never);
    expect(mentionStop.reply).toHaveBeenCalledWith({
      content: "This channel always replies; cruise control can't be turned off here.",
      allowedMentions: { parse: [] },
    });
    expect(store.stopExploreThread).not.toHaveBeenCalled();
    expect(store.getExploreThread('thread-1')).not.toBeNull();
  });

  it('lets another fleet bot stop an explore thread in its always-on channel', async () => {
    const store = makeExploreStore();
    store.startExploreThread({
      threadId: 'thread-1',
      bot: 'disco',
      guildId: 'guild-1',
      startedBy: 'user-1',
      lastActivity: Date.now(),
    });
    const routesWithoutMention = vi.fn(() => true);
    const client = makeClient(vi.fn(), store, null, 'other-bot', routesWithoutMention);
    const stop = makeInteraction({
      commandName: 'stop',
      channel: { id: 'thread-1', parentId: 'channel-1', isThread: () => true },
    });

    await handle(client, stop.interaction);

    expect(routesWithoutMention).not.toHaveBeenCalled();
    expect(stop.mocks.reply).toHaveBeenCalledWith({
      content: 'Cruise control off. Mention me to continue.',
      allowedMentions: { parse: [] },
    });
    expect(store.stopExploreThread).toHaveBeenCalledWith('thread-1');
    expect(store.getExploreThread('thread-1')).toBeNull();
  });

  it('refuses DMs and voice mode', async () => {
    const dmClient = makeClient();
    const dm = makeInteraction({ guildId: null });
    await handle(dmClient, dm.interaction);
    expect(dm.mocks.reply).toHaveBeenCalledWith({
      content: 'DMs already reply to every message.',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });

    const voiceClient = makeClient();
    (voiceClient as unknown as { voice: Map<string, { leave: () => void }> }).voice.set('guild-1', {
      leave: vi.fn(),
    });
    const voice = makeInteraction();
    await handle(voiceClient, voice.interaction);
    expect(voice.mocks.reply).toHaveBeenCalledWith({
      content: 'Cruise control is unavailable in voice mode.',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  });

  it('reports thread creation failures ephemerally with the reason', async () => {
    const client = makeClient();
    const { interaction, mocks, starter } = makeInteraction();
    starter.startThread.mockRejectedValue(new Error('Missing permission'));

    await handle(client, interaction);

    expect(starter.delete).toHaveBeenCalledOnce();
    expect(mocks.editReply).toHaveBeenCalledWith({
      content: "Couldn't create explore thread: Missing permission",
      allowedMentions: { parse: [] },
    });
  });

  it('autoresponds through the normal path only in the starting bot’s thread', () => {
    const store = makeExploreStore();
    store.startExploreThread({
      threadId: 'thread-1',
      bot: 'disco',
      guildId: 'guild-1',
      startedBy: 'user-1',
      lastActivity: Date.now(),
    });
    const onMessage = vi.fn();
    const owner = makeClient(onMessage, store);
    owner.client.emit(Events.MessageCreate, message() as never);
    expect(onMessage).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: 'thread-1', channelId: 'thread-1', text: 'hello' }),
      true,
    );
    expect(store.touchExploreThread).toHaveBeenCalledWith('thread-1');

    const outsideMessage = vi.fn();
    const outside = makeClient(outsideMessage, store);
    outside.client.emit(Events.MessageCreate, message({ threadId: null }) as never);
    expect(outsideMessage).toHaveBeenCalledWith(expect.objectContaining({ threadId: null }), false);

    const otherMessage = vi.fn();
    const other = makeClient(otherMessage, store, null, 'other-bot');
    other.client.emit(Events.MessageCreate, message() as never);
    expect(otherMessage).not.toHaveBeenCalled();
  });

  it('routes unmentioned replies in explore threads through personaReply', () => {
    const store = makeExploreStore();
    store.startExploreThread({
      threadId: 'thread-1',
      bot: 'disco',
      guildId: 'guild-1',
      startedBy: 'user-1',
      lastActivity: Date.now(),
    });
    const onMessage = vi.fn();
    const client = makeClient(onMessage, store);
    const personaReply = vi.fn(async (_message: unknown, _messageId: string) => {});
    (client as unknown as {
      personaReply: (message: unknown, messageId: string) => Promise<void>;
    }).personaReply = personaReply;
    const reply = message({ reference: { messageId: 'persona-message' } });

    client.client.emit(Events.MessageCreate, reply as never);

    expect(personaReply).toHaveBeenCalledWith(reply, 'persona-message');
    expect(onMessage).not.toHaveBeenCalled();
  });

  it('ignores bot and system messages and keeps dot turns temporary', () => {
    const store = makeExploreStore();
    store.startExploreThread({
      threadId: 'thread-1',
      bot: 'disco',
      guildId: 'guild-1',
      startedBy: 'user-1',
      lastActivity: Date.now(),
    });
    const ignored = vi.fn();
    const client = makeClient(ignored, store);
    client.client.emit(Events.MessageCreate, message({ authorBot: true }) as never);
    client.client.emit(Events.MessageCreate, message({ system: true }) as never);
    expect(ignored).not.toHaveBeenCalled();

    const onMessage = vi.fn();
    const tempClient = makeClient(onMessage, store);
    tempClient.client.emit(Events.MessageCreate, message({ content: '. temporary' }) as never);
    expect(onMessage).toHaveBeenCalledOnce();
    expect(onMessage).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'temporary', ephemeral: true, threadId: 'thread-1' }),
      true,
    );
  });

  it('stops on /stop or @disco stop and refuses /stop elsewhere', async () => {
    const store = makeExploreStore();
    store.startExploreThread({
      threadId: 'thread-1',
      bot: 'disco',
      guildId: 'guild-1',
      startedBy: 'user-1',
      lastActivity: Date.now(),
    });
    const onMessage = vi.fn();
    const client = makeClient(onMessage, store);
    const threadStop = makeInteraction({
      commandName: 'stop',
      channel: { id: 'thread-1', isThread: () => true },
    });
    await handle(client, threadStop.interaction);
    expect(threadStop.mocks.reply).toHaveBeenCalledWith({
      content: 'Cruise control off. Mention me to continue.',
      allowedMentions: { parse: [] },
    });
    expect(store.getExploreThread('thread-1')).toBeNull();
    client.client.emit(Events.MessageCreate, message() as never);
    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ threadId: 'thread-1' }), false);

    const outsideStop = makeInteraction({
      commandName: 'stop',
      channel: { id: 'channel-1', isThread: () => false },
    });
    await handle(client, outsideStop.interaction);
    expect(outsideStop.mocks.reply).toHaveBeenCalledWith({
      content: 'No cruise control here.',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });

    store.startExploreThread({
      threadId: 'thread-1',
      bot: 'disco',
      guildId: 'guild-1',
      startedBy: 'user-1',
      lastActivity: Date.now(),
    });
    Object.defineProperty(client.client, 'user', { configurable: true, value: { id: '123' } });
    const mentionStop = message({ content: '<@123> stop', mentioned: true });
    client.client.emit(Events.MessageCreate, mentionStop as never);
    expect(store.getExploreThread('thread-1')).toBeNull();
    expect(mentionStop.reply).toHaveBeenCalledWith({
      content: 'Cruise control off. Mention me to continue.',
      allowedMentions: { parse: [] },
    });
  });
});

describe('launchApp', () => {
  let client: BotClient | undefined;

  afterEach(async () => {
    if (client) await client.destroy();
    client = undefined;
    vi.restoreAllMocks();
  });

  const launchApp = (interaction: ButtonInteraction, id: string) =>
    (client as unknown as { launchApp: (interaction: ButtonInteraction, id: string) => Promise<void> }).launchApp(
      interaction,
      id,
    );

  function makeInteraction(reply: ReturnType<typeof vi.fn>) {
    return {
      launchActivity: vi.fn().mockRejectedValue(Object.assign(new Error('Activities are not enabled'), { code: 50035 })),
      deferred: false,
      replied: false,
      reply,
      followUp: vi.fn(),
    } as unknown as ButtonInteraction;
  }

  it('replies ephemerally with the browser URL after a launch failure', async () => {
    client = new BotClient({ name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] }, () => {}, null, vi.fn(), 'https://apps.example/');
    const reply = vi.fn().mockResolvedValue(undefined);
    const interaction = makeInteraction(reply);

    await expect(launchApp(interaction, app.id)).resolves.toBeUndefined();
    expect(reply).toHaveBeenCalledWith({
      content: 'Unable to launch the Activity. Open it in your browser: https://apps.example/a/my-app/',
      flags: MessageFlags.Ephemeral,
    });
  });

  it('swallows a rejected fallback reply', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    client = new BotClient({ name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] }, () => {}, null, vi.fn());
    const reply = vi.fn().mockRejectedValue(new Error('Unknown interaction'));

    await expect(launchApp(makeInteraction(reply), app.id)).resolves.toBeUndefined();
  });
});

describe('/ask permissions', () => {
  let client: BotClient | undefined;

  afterEach(async () => {
    if (client) await client.destroy();
    client = undefined;
    vi.restoreAllMocks();
  });

  it.each([
    { isThread: false, permission: PermissionFlagsBits.SendMessages },
    { isThread: true, permission: PermissionFlagsBits.SendMessagesInThreads },
  ])('replies ephemerally without enqueueing when send permission is missing', async ({ isThread, permission }) => {
    const onMessage = vi.fn();
    client = new BotClient({ name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] }, onMessage);
    const reply = vi.fn().mockResolvedValue(undefined);
    const has = vi.fn().mockReturnValue(false);
    const interaction = {
      commandName: 'ask',
      appPermissions: { has },
      channel: { isThread: () => isThread },
      options: { getString: () => 'Do a thing', getAttachment: () => null },
      reply,
    } as unknown as ChatInputCommandInteraction;
    const handleChatInput = (
      client as unknown as {
        handleChatInput: (interaction: ChatInputCommandInteraction) => Promise<void>;
      }
    ).handleChatInput.bind(client);

    await handleChatInput(interaction);

    expect(has).toHaveBeenCalledWith(permission);
    expect(reply).toHaveBeenCalledWith({
      content: "I can't post in this channel.",
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
    expect(onMessage).not.toHaveBeenCalled();
  });
  it('marks a DM slash /ask envelope ephemeral', async () => {
    const onMessage = vi.fn();
    client = new BotClient({ name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] }, onMessage);
    const interaction = {
      commandName: 'ask',
      id: 'dm-ask',
      guildId: null,
      channelId: 'dm-channel',
      user: { id: 'user-1', username: 'alice' },
      appPermissions: { has: () => true },
      channel: { isThread: () => false },
      options: { getString: () => 'Answer privately', getAttachment: () => null },
      reply: vi.fn().mockResolvedValue(undefined),
    } as unknown as ChatInputCommandInteraction;
    const handleChatInput = (
      client as unknown as {
        handleChatInput: (interaction: ChatInputCommandInteraction) => Promise<void>;
      }
    ).handleChatInput.bind(client);

    await handleChatInput(interaction);

    expect(onMessage).toHaveBeenCalledWith(
      expect.objectContaining({ guildId: null, text: 'Answer privately', ephemeral: true }),
      true,
    );
  });

  it('parses slash /ask URLs before enqueueing and sends a Markdown follow-up', async () => {
    const onMessage = vi.fn();
    client = new BotClient({ name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] }, onMessage);
    const parsed: ParseResult = {
      url: 'https://example.com/page',
      title: 'Example page',
      pages: [{ url: 'https://example.com/page', title: 'Example page', markdown: 'Page body' }],
      markdown: '# Example page\n\nPage body',
      truncated: false,
    };
    (client as unknown as { parse: (url: string) => Promise<ParseResult> }).parse = vi.fn(async () => parsed);
    const reply = vi.fn().mockResolvedValue(undefined);
    const followUp = vi.fn().mockResolvedValue(undefined);
    const interaction = {
      id: 'interaction-1',
      commandName: 'ask',
      guildId: 'guild-1',
      channelId: 'channel-1',
      user: { id: 'user-1', username: 'alice' },
      appPermissions: { has: vi.fn().mockReturnValue(true) },
      channel: { isThread: () => false },
      options: {
        getString: () => 'Explain https://example.com/page',
        getAttachment: () => null,
      },
      reply,
      followUp,
    } as unknown as ChatInputCommandInteraction;
    const handle = (
      client as unknown as { handleChatInput: (interaction: ChatInputCommandInteraction) => Promise<void> }
    ).handleChatInput.bind(client);

    await handle(interaction);

    expect(followUp).toHaveBeenCalledWith({
      content: 'Parsed Example page (1 pages)',
      allowedMentions: { parse: [] },
      files: [{ attachment: Buffer.from(parsed.markdown, 'utf8'), name: 'context-example.com-example-page.md' }],
    });
    expect(onMessage).toHaveBeenCalledWith(
      expect.objectContaining({ context: { url: parsed.url, title: parsed.title, markdown: parsed.markdown } }),
      true,
    );
  });

  it('retains slash /ask context when AttachFiles permission is missing', async () => {
    const onMessage = vi.fn();
    client = new BotClient({ name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] }, onMessage);
    const parsed: ParseResult = {
      url: 'https://example.com/page',
      title: 'Example page',
      pages: [{ url: 'https://example.com/page', title: 'Example page', markdown: 'Page body' }],
      markdown: 'Page body',
      truncated: false,
    };
    (client as unknown as { parse: (url: string) => Promise<ParseResult> }).parse = async () => parsed;
    const followUp = vi.fn().mockResolvedValue(undefined);
    const interaction = {
      id: 'interaction-2',
      commandName: 'ask',
      guildId: 'guild-1',
      channelId: 'channel-1',
      user: { id: 'user-1', username: 'alice' },
      appPermissions: { has: vi.fn((permission) => permission !== PermissionFlagsBits.AttachFiles) },
      channel: { isThread: () => false },
      options: { getString: () => 'Explain https://example.com/page', getAttachment: () => null },
      reply: vi.fn().mockResolvedValue(undefined),
      followUp,
    } as unknown as ChatInputCommandInteraction;
    const handle = (
      client as unknown as { handleChatInput: (interaction: ChatInputCommandInteraction) => Promise<void> }
    ).handleChatInput.bind(client);

    await handle(interaction);

    expect(followUp).toHaveBeenCalledWith({
      content: 'Parsed Example page (1 pages)',
      allowedMentions: { parse: [] },
    });
    expect(onMessage.mock.calls[0]?.[0]).toMatchObject({ context: { markdown: parsed.markdown } });
  });

  it('caps the parsed page title in the slash /ask follow-up', async () => {
    const onMessage = vi.fn();
    client = new BotClient({ name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] }, onMessage);
    const parsed: ParseResult = {
      url: 'https://example.com/page',
      title: 'T'.repeat(151),
      pages: [{ url: 'https://example.com/page', title: 'Page', markdown: 'Page body' }],
      markdown: 'Page body',
      truncated: false,
    };
    (client as unknown as { parse: (url: string) => Promise<ParseResult> }).parse = async () => parsed;
    const followUp = vi.fn().mockResolvedValue(undefined);
    const interaction = {
      id: 'interaction-3',
      commandName: 'ask',
      guildId: 'guild-1',
      channelId: 'channel-1',
      user: { id: 'user-1', username: 'alice' },
      appPermissions: {
        has: vi.fn((permission) => permission !== PermissionFlagsBits.AttachFiles),
      },
      channel: { isThread: () => false },
      options: { getString: () => 'Explain https://example.com/page', getAttachment: () => null },
      reply: vi.fn().mockResolvedValue(undefined),
      followUp,
    } as unknown as ChatInputCommandInteraction;
    const handle = (
      client as unknown as { handleChatInput: (interaction: ChatInputCommandInteraction) => Promise<void> }
    ).handleChatInput.bind(client);

    await handle(interaction);

    expect(followUp).toHaveBeenCalledWith({
      content: `Parsed ${'T'.repeat(149)}… (1 pages)`,
      allowedMentions: { parse: [] },
    });
  });

  it('queues slash /ask context when the parsed-page follow-up fails', async () => {
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    const onMessage = vi.fn();
    client = new BotClient({ name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] }, onMessage);
    const parsed: ParseResult = {
      url: 'https://example.com/page',
      title: 'Example page',
      pages: [{ url: 'https://example.com/page', title: 'Example page', markdown: 'Page body' }],
      markdown: 'Page body',
      truncated: false,
    };
    (client as unknown as { parse: (url: string) => Promise<ParseResult> }).parse = async () => parsed;
    const followUp = vi.fn().mockRejectedValue(new Error('Discord unavailable'));
    const interaction = {
      id: 'interaction-4',
      commandName: 'ask',
      guildId: 'guild-1',
      channelId: 'channel-1',
      user: { id: 'user-1', username: 'alice' },
      appPermissions: {
        has: vi.fn((permission) => permission !== PermissionFlagsBits.AttachFiles),
      },
      channel: { isThread: () => false },
      options: { getString: () => 'Explain https://example.com/page', getAttachment: () => null },
      reply: vi.fn().mockResolvedValue(undefined),
      followUp,
    } as unknown as ChatInputCommandInteraction;
    const handle = (
      client as unknown as { handleChatInput: (interaction: ChatInputCommandInteraction) => Promise<void> }
    ).handleChatInput.bind(client);

    await handle(interaction);

    expect(followUp).toHaveBeenCalledOnce();
    expect(onMessage).toHaveBeenCalledWith(
      expect.objectContaining({ context: { url: parsed.url, title: parsed.title, markdown: parsed.markdown } }),
      true,
    );
    expect(output.mock.calls.flat().join(' ')).toContain('Discord unavailable');
  });

  it('continues slash /ask without parsed context when parsing fails', async () => {
    const onMessage = vi.fn();
    client = new BotClient({ name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] }, onMessage);
    (client as unknown as { parse: (url: string) => Promise<ParseResult> }).parse = async () => {
      throw new Error('parser failed');
    };
    const interaction = {
      id: 'interaction-3',
      commandName: 'ask',
      guildId: 'guild-1',
      channelId: 'channel-1',
      user: { id: 'user-1', username: 'alice' },
      appPermissions: { has: vi.fn().mockReturnValue(true) },
      channel: { isThread: () => false },
      options: { getString: () => 'Explain https://example.com/page', getAttachment: () => null },
      reply: vi.fn().mockResolvedValue(undefined),
      followUp: vi.fn().mockResolvedValue(undefined),
    } as unknown as ChatInputCommandInteraction;
    const handle = (
      client as unknown as { handleChatInput: (interaction: ChatInputCommandInteraction) => Promise<void> }
    ).handleChatInput.bind(client);

    await handle(interaction);

    expect(interaction.followUp).not.toHaveBeenCalled();
    expect(onMessage.mock.calls[0]?.[0].context).toBeUndefined();
  });

  it('keeps parsed context ephemeral for a DM slash /ask', async () => {
    const onMessage = vi.fn();
    client = new BotClient({ name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] }, onMessage);
    const parsed: ParseResult = {
      url: 'https://example.com/page',
      title: 'Example page',
      pages: [{ url: 'https://example.com/page', title: 'Example page', markdown: 'Page body' }],
      markdown: '# Example page\n\nPage body',
      truncated: false,
    };
    (client as unknown as { parse: (url: string) => Promise<ParseResult> }).parse = async () => parsed;
    const interaction = {
      id: 'dm-ask-parsed',
      commandName: 'ask',
      guildId: null,
      channelId: 'dm-channel',
      user: { id: 'user-1', username: 'alice' },
      appPermissions: { has: vi.fn().mockReturnValue(true) },
      channel: { isThread: () => false },
      options: { getString: () => 'Explain https://example.com/page', getAttachment: () => null },
      reply: vi.fn().mockResolvedValue(undefined),
      followUp: vi.fn().mockResolvedValue(undefined),
    } as unknown as ChatInputCommandInteraction;
    const handle = (
      client as unknown as { handleChatInput: (interaction: ChatInputCommandInteraction) => Promise<void> }
    ).handleChatInput.bind(client);

    await handle(interaction);

    expect(onMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        ephemeral: true,
        context: { url: parsed.url, title: parsed.title, markdown: parsed.markdown },
      }),
      true,
    );
  });
});

describe('/issue and /comment', () => {
  let client: BotClient | undefined;

  afterEach(async () => {
    if (client) await client.destroy();
    client = undefined;
    vi.restoreAllMocks();
  });

  const makeClient = (
    linear: {
      client: {
        createIssue: (input: { teamKey: string; title: string; description: string }) => Promise<{ identifier: string; url: string }>;
        comment: (identifier: string, body: string) => Promise<{ url: string }>;
      };
      teamKey: string | null;
    } | null,
  ) =>
    new BotClient(
      { name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] },
      () => {},
      null,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      linear,
    );

  const makeInteraction = (commandName: string, values: Record<string, string | null>) => ({
    interaction: {
      commandName,
      user: { username: 'alice' },
      options: { getString: (name: string) => values[name] ?? null },
      reply: vi.fn(async (_options: unknown) => {}),
      deferReply: vi.fn(async () => {}),
      editReply: vi.fn(async (_options: unknown) => {}),
    } as unknown as ChatInputCommandInteraction,
  });

  const handle = (target: BotClient, interaction: ChatInputCommandInteraction) =>
    (
      target as unknown as {
        handleChatInput: (interaction: ChatInputCommandInteraction) => Promise<void>;
      }
    ).handleChatInput(interaction);

  it('creates issues with Discord attribution and safe reply mentions', async () => {
    const createIssue = vi.fn(async () => ({ identifier: 'WET-123', url: 'https://linear.app/issue/WET-123' }));
    const comment = vi.fn(async () => ({ url: 'https://linear.app/comment/1' }));
    client = makeClient({ client: { createIssue, comment }, teamKey: 'WET' });
    const { interaction } = makeInteraction('issue', { title: 'A title', description: 'A description' });

    await handle(client, interaction);

    expect(createIssue).toHaveBeenCalledWith({
      teamKey: 'WET',
      title: 'A title',
      description: 'A description\n\n— filed from Discord by alice',
    });
    expect(interaction.deferReply).toHaveBeenCalledOnce();
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Created **WET-123**: <https://linear.app/issue/WET-123>',
      allowedMentions: { parse: [] },
    });
  });

  it('normalizes issue IDs and appends Discord attribution to comments', async () => {
    const createIssue = vi.fn(async () => ({ identifier: 'WET-123', url: 'https://linear.app/issue/WET-123' }));
    const comment = vi.fn(async () => ({ url: 'https://linear.app/comment/1' }));
    client = makeClient({ client: { createIssue, comment }, teamKey: 'WET' });
    const { interaction } = makeInteraction('comment', { issue: ' wet-198 ', text: 'A note' });

    await handle(client, interaction);

    expect(comment).toHaveBeenCalledWith('WET-198', 'A note\n\n— alice via Discord');
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Commented on **WET-198**: <https://linear.app/comment/1>',
      allowedMentions: { parse: [] },
    });
  });

  it('replies ephemerally for invalid IDs or missing configuration', async () => {
    const api = {
      createIssue: vi.fn(async () => ({ identifier: 'WET-123', url: 'https://linear.app/issue/WET-123' })),
      comment: vi.fn(async () => ({ url: 'https://linear.app/comment/1' })),
    };
    client = makeClient({ client: api, teamKey: 'WET' });
    const invalid = makeInteraction('comment', { issue: 'wet198', text: 'A note' });
    await handle(client, invalid.interaction);
    expect(invalid.interaction.reply).toHaveBeenCalledWith({
      content: 'Invalid Linear issue ID.',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });

    await client.destroy();
    client = makeClient(null);
    const unconfigured = makeInteraction('issue', { title: 'A title', description: null });
    await handle(client, unconfigured.interaction);
    expect(unconfigured.interaction.reply).toHaveBeenCalledWith({
      content: "Linear isn't configured.",
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  });

  it('hides Linear failures from users and logs the error', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const api = {
      createIssue: vi.fn(async () => {
        throw new Error('Linear unavailable');
      }),
      comment: vi.fn(async () => ({ url: 'https://linear.app/comment/1' })),
    };
    client = makeClient({ client: api, teamKey: 'WET' });
    const { interaction } = makeInteraction('issue', { title: 'A title', description: null });

    await handle(client, interaction);

    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Linear request failed.',
      allowedMentions: { parse: [] },
    });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('Linear unavailable'));
  });
});

describe('/research', () => {
  let client: BotClient | undefined;

  afterEach(async () => {
    if (client) await client.destroy();
    client = undefined;
    vi.restoreAllMocks();
  });

  const makeClient = (
    runResearch: ((subject: string, options?: { depth?: 'quick' | 'deep' }) => Promise<ParsedTextResult>) | null,
    linear: {
      client: {
        createIssue: (input: { teamKey: string; title: string; description: string }) => Promise<{ identifier: string; url: string }>;
        comment: (identifier: string, body: string) => Promise<{ url: string }>;
      };
      teamKey: string | null;
    } | null = null,
    nameThread: ((subject: string) => Promise<string>) | null = null,
  ) =>
    new BotClient(
      { name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] },
      () => {},
      null,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      linear,
      null,
      runResearch,
      null,
      null,
      nameThread,
    );

  const makeInteraction = (subject: string, issue: string | null, depth: string | null = null) => {
    const mocks = {
      commandName: 'research',
      user: { username: 'alice' },
      options: {
        getString: (name: string) =>
          name === 'subject' ? subject : name === 'issue' ? issue : name === 'depth' ? depth : null,
      },
      reply: vi.fn(async (_options: unknown) => {}),
      deferReply: vi.fn(async () => {}),
      editReply: vi.fn(async (_options: unknown) => {}),
      followUp: vi.fn(async (_options: unknown) => {}),
      guildId: null as string | null,
      channel: null as unknown,
      appPermissions: { has: vi.fn().mockReturnValue(false) },
      fetchReply: vi.fn(async () => undefined as unknown),
    };
    return { interaction: mocks as unknown as ChatInputCommandInteraction, mocks };
  };

  const enableThread = (mocks: ReturnType<typeof makeInteraction>['mocks']) => {
    const thread = { send: vi.fn(async (_options: unknown) => {}) };
    const startThread = vi.fn(async (_options: unknown) => thread);
    mocks.guildId = 'guild-id';
    mocks.channel = { isTextBased: () => true, isThread: () => false };
    mocks.appPermissions.has.mockReturnValue(true);
    mocks.fetchReply.mockResolvedValue({ startThread });
    return { thread, startThread };
  };

  const handle = (target: BotClient, interaction: ChatInputCommandInteraction) =>
    (
      target as unknown as {
        handleChatInput: (interaction: ChatInputCommandInteraction) => Promise<void>;
      }
    ).handleChatInput(interaction);

  it('rejects invalid issue IDs ephemerally before running research', async () => {
    const runResearch = vi.fn(async () => ({ text: 'report' }));
    const comment = vi.fn(async () => ({ url: 'https://linear.app/comment/1' }));
    client = makeClient(runResearch, { client: { createIssue: vi.fn(), comment }, teamKey: null });
    const { interaction, mocks } = makeInteraction('frontier topic', 'wet198');

    await handle(client, interaction);

    expect(interaction.reply).toHaveBeenCalledWith({
      content: 'Invalid Linear issue ID.',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
    expect(mocks.deferReply).not.toHaveBeenCalled();
    expect(runResearch).not.toHaveBeenCalled();
    expect(comment).not.toHaveBeenCalled();
  });

  it('chunks the report at Discord limits and comments the full report on Linear', async () => {
    const report = `### research::frontier (2026-12-26)\n\n${Array.from(
      { length: 4 },
      (_, index) => `## section ${index + 1}\n${'x'.repeat(1700)}`,
    ).join('\n\n')}`;
    const runResearch = vi.fn(async () => ({ text: report }));
    const comment = vi.fn(async () => ({ url: 'https://linear.app/comment/1' }));
    client = makeClient(runResearch, { client: { createIssue: vi.fn(), comment }, teamKey: null });
    const { interaction, mocks } = makeInteraction('frontier topic', ' wet-198 ');

    await handle(client, interaction);

    const chunks = chunk(report, DISCORD_LIMIT);
    const discordMessages = [
      ...mocks.editReply.mock.calls.map(([message]) => message as { content: string; allowedMentions: unknown }),
      ...mocks.followUp.mock.calls.map(([message]) => message as { content: string; allowedMentions: unknown }),
    ];
    expect(runResearch).toHaveBeenCalledWith('frontier topic', { depth: 'deep' });
    expect(comment).toHaveBeenCalledWith('WET-198', `${report}\n\n— requested by alice via Discord`);
    expect(discordMessages.map((message) => message.content)).toEqual([
      ...chunks,
      'Posted to **WET-198**: <https://linear.app/comment/1>',
    ]);
    expect(mocks.editReply.mock.invocationCallOrder[0]!).toBeLessThan(comment.mock.invocationCallOrder[0]!);
    expect(discordMessages.every((message) => message.content.length <= 2000)).toBe(true);
    expect(discordMessages.every((message) => Boolean(message.allowedMentions))).toBe(true);
    expect(mocks.editReply).toHaveBeenCalledWith({ content: chunks[0], allowedMentions: { parse: [] } });
  });

  it('passes an explicitly selected depth to the research runner', async () => {
    const runResearch = vi.fn(async () => ({ text: 'report' }));
    client = makeClient(runResearch);
    const { interaction } = makeInteraction('frontier topic', null, 'quick');

    await handle(client, interaction);

    expect(runResearch).toHaveBeenCalledWith('frontier topic', { depth: 'quick' });
  });

  it('sends the attachment and report chunks in a thread, then posts Linear status there', async () => {
    const report = 'A complete research report.';
    const context = {
      url: 'https://example.com/page',
      title: 'Page title',
      pages: 1,
      markdown: '# Page title\n\nPage body',
      fileName: 'context-example.com-page-title.md',
    };
    const callOrder: string[] = [];
    const runResearch = vi.fn(async () => {
      callOrder.push('research');
      return { text: report, context };
    });
    const nameThread = vi.fn(async () => {
      callOrder.push('name');
      return 'neural-systems-🧠';
    });
    const comment = vi.fn(async () => ({ url: 'https://linear.app/comment/1' }));
    client = makeClient(runResearch, { client: { createIssue: vi.fn(), comment }, teamKey: null }, nameThread);
    const { interaction, mocks } = makeInteraction('Neural systems', 'WET-198');
    const { thread, startThread } = enableThread(mocks);

    await handle(client, interaction);

    expect(mocks.editReply).toHaveBeenCalledWith({
      content: '**Research:** Neural systems — full report in thread',
      allowedMentions: { parse: [] },
    });
    expect(startThread).toHaveBeenCalledWith({ name: 'neural-systems-🧠', autoArchiveDuration: 1440 });
    expect(thread.send).toHaveBeenCalledTimes(3);
    const attachmentMessage = thread.send.mock.calls[0]![0] as {
      files: { attachment: Buffer; name: string }[];
    };
    expect(attachmentMessage.files).toHaveLength(2);
    expect(attachmentMessage.files[0]?.name).toBe('research-neural-systems.md');
    expect(attachmentMessage.files[0]?.attachment.toString()).toBe(report);
    expect(attachmentMessage.files[1]?.name).toBe(context.fileName);
    expect(attachmentMessage.files[1]?.attachment.toString()).toBe(context.markdown);
    expect(thread.send.mock.calls[1]![0]).toEqual({ content: report, allowedMentions: { parse: [] } });
    expect(thread.send.mock.calls[2]![0]).toEqual({
      content: 'Posted to **WET-198**: <https://linear.app/comment/1>',
      allowedMentions: { parse: [] },
    });
    expect(mocks.followUp).not.toHaveBeenCalled();
    expect(runResearch).toHaveBeenCalledWith('Neural systems', { depth: 'deep' });
    expect(nameThread).toHaveBeenCalledWith('Neural systems');
    expect(callOrder).toEqual(['name', 'research']);
  });

  it('uses the fallback thread name when name generation rejects', async () => {
    const runResearch = vi.fn(async () => ({ text: 'The report.' }));
    const nameThread = vi.fn(async () => {
      throw new Error('name generation failed');
    });
    client = makeClient(runResearch, null, nameThread);
    const { interaction, mocks } = makeInteraction('Frontier topic', null);
    const { startThread } = enableThread(mocks);

    await handle(client, interaction);

    expect(startThread).toHaveBeenCalledWith({ name: 'frontier-topic-research-🧵', autoArchiveDuration: 1440 });
  });

  it('falls back to reply chunks without naming when thread attachment permission is missing', async () => {
    const report = 'x'.repeat(DISCORD_LIMIT + 1);
    const runResearch = vi.fn(async () => ({ text: report }));
    const nameThread = vi.fn(async () => 'frontier-topic-🧵');
    client = makeClient(runResearch, null, nameThread);
    const { interaction, mocks } = makeInteraction('frontier topic', null);
    const startThread = vi.fn(async () => ({ send: vi.fn(async (_options: unknown) => {}) }));
    mocks.guildId = 'guild-id';
    mocks.channel = { isTextBased: () => true, isThread: () => false };
    mocks.appPermissions.has.mockImplementation(
      (permission) => permission !== PermissionFlagsBits.AttachFiles,
    );
    mocks.fetchReply.mockResolvedValue({ startThread });

    await handle(client, interaction);

    const chunks = chunk(report, DISCORD_LIMIT);
    expect(mocks.appPermissions.has).toHaveBeenCalledWith(PermissionFlagsBits.CreatePublicThreads);
    expect(mocks.appPermissions.has).toHaveBeenCalledWith(PermissionFlagsBits.SendMessagesInThreads);
    expect(mocks.appPermissions.has).toHaveBeenCalledWith(PermissionFlagsBits.AttachFiles);
    expect(mocks.appPermissions.has).toHaveBeenCalledTimes(3);
    expect(startThread).not.toHaveBeenCalled();
    expect(nameThread).not.toHaveBeenCalled();
    expect(mocks.editReply).toHaveBeenCalledWith({
      content: chunks[0],
      allowedMentions: { parse: [] },
    });
    expect(mocks.followUp).toHaveBeenCalledWith({
      content: chunks[1],
      allowedMentions: { parse: [] },
    });
  });

  it('falls back to reply chunks when thread creation throws', async () => {
    const runResearch = vi.fn(async () => ({ text: 'The report.' }));
    client = makeClient(runResearch);
    const { interaction, mocks } = makeInteraction('frontier topic', null);
    const startThread = vi.fn(async () => {
      throw new Error('thread unavailable');
    });
    mocks.guildId = 'guild-id';
    mocks.channel = { isTextBased: () => true, isThread: () => false };
    mocks.appPermissions.has.mockReturnValue(true);
    mocks.fetchReply.mockResolvedValue({ startThread });

    await handle(client, interaction);

    expect(startThread).toHaveBeenCalled();
    expect(mocks.editReply).toHaveBeenLastCalledWith({
      content: 'The report.',
      allowedMentions: { parse: [] },
    });
    expect(mocks.followUp).not.toHaveBeenCalled();
  });

  it('falls back to follow-up chunks when posting to a created thread fails', async () => {
    const report = 'Thread report.';
    const runResearch = vi.fn(async () => ({ text: report }));
    client = makeClient(runResearch);
    const { interaction, mocks } = makeInteraction('frontier topic', null);
    const thread = {
      send: vi
        .fn(async (_options: unknown) => {})
        .mockRejectedValueOnce(new Error('thread send failed')),
    };
    const startThread = vi.fn(async () => thread);
    mocks.guildId = 'guild-id';
    mocks.channel = { isTextBased: () => true, isThread: () => false };
    mocks.appPermissions.has.mockReturnValue(true);
    mocks.fetchReply.mockResolvedValue({ startThread });

    await handle(client, interaction);

    expect(mocks.followUp).toHaveBeenNthCalledWith(1, {
      content: 'Thread posting failed.',
      allowedMentions: { parse: [] },
    });
    expect(mocks.followUp).toHaveBeenNthCalledWith(2, {
      content: report,
      allowedMentions: { parse: [] },
    });
  });

  it('delivers the report when a Linear comment fails', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const report = '### research::frontier (2026-12-26)\n\nThe finished report.';
    const runResearch = vi.fn(async () => ({ text: report }));
    const comment = vi.fn(async () => {
      throw new Error('Linear unavailable');
    });
    client = makeClient(runResearch, { client: { createIssue: vi.fn(), comment }, teamKey: null });
    const { interaction, mocks } = makeInteraction('frontier topic', 'WET-198');

    await handle(client, interaction);

    expect(mocks.editReply).toHaveBeenCalledWith({ content: report, allowedMentions: { parse: [] } });
    expect(mocks.followUp).toHaveBeenCalledWith({
      content: 'Linear comment failed.',
      allowedMentions: { parse: [] },
    });
    expect(mocks.editReply.mock.invocationCallOrder[0]!).toBeLessThan(mocks.followUp.mock.invocationCallOrder[0]!);
    expect(log.mock.calls.flat().join(' ')).toContain('Linear unavailable');
  });

  it('returns a generic failure and does not log thrown secret text', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const runResearch = vi.fn(async () => {
      throw new Error('openrouter-secret-token');
    });
    client = makeClient(runResearch);
    const { interaction, mocks } = makeInteraction('frontier topic', null);

    await handle(client, interaction);

    expect(mocks.editReply).toHaveBeenCalledWith({
      content: 'Research failed.',
      allowedMentions: { parse: [] },
    });
    expect(log.mock.calls.flat().join(' ')).not.toContain('openrouter-secret-token');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('research failed'));
  });
});

describe('/build', () => {
  let client: BotClient | undefined;

  afterEach(async () => {
    if (client) await client.destroy();
    client = undefined;
    vi.restoreAllMocks();
  });

  const buildInteraction = (values: Record<string, string>) =>
    ({
      id: 'interaction-1',
      commandName: 'build',
      guildId: 'guild-1',
      channelId: 'channel-1',
      channel: { isThread: () => false },
      user: { id: 'user-1', username: 'alice' },
      options: { getString: (name: string) => values[name] ?? null },
      reply: vi.fn(async (_options: unknown) => {}),
    }) as unknown as ChatInputCommandInteraction;

  const handle = (target: BotClient, interaction: ChatInputCommandInteraction) =>
    (
      target as unknown as {
        handleChatInput: (interaction: ChatInputCommandInteraction) => Promise<void>;
      }
    ).handleChatInput(interaction);

  const makeClient = (start: (request: BuildRequest, acknowledge: () => Promise<unknown>) => Promise<BuildStartResult>) =>
    new BotClient(
      { name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] },
      () => {},
      null,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      null,
      { start },
    );

  it('acknowledges a running build publicly and passes the Discord task context', async () => {
    const start = vi.fn(async (_request: BuildRequest, acknowledge: () => Promise<unknown>) => {
      await acknowledge();
      return { status: 'started' } as const;
    });
    client = makeClient(start);
    const interaction = buildInteraction({ repo: 'wetwareorg/helix', task: 'Add health checks' });

    await handle(client, interaction);

    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({
        repo: 'wetwareorg/helix',
        task: 'Add health checks',
        username: 'alice',
        channelId: 'channel-1',
        envelope: expect.objectContaining({ bot: 'disco', text: 'Add health checks', userId: 'user-1' }),
      }),
      expect.any(Function),
    );
    expect(interaction.reply).toHaveBeenCalledWith({
      content: 'Building on wetwareorg/helix…',
      allowedMentions: { parse: [] },
    });
  });

  it('returns ephemeral responses for disallowed, unconfigured and concurrent builds', async () => {
    const statuses: BuildStartResult[] = [
      { status: 'disallowed', allowed: ['wetwareorg/helix', 'wetwareorg/web'] },
      { status: 'unconfigured' },
      { status: 'busy' },
    ];
    const start = vi.fn(async () => statuses.shift()!);
    client = makeClient(start);
    const interaction = buildInteraction({ repo: 'wetwareorg/other', task: 'Make a change' });

    await handle(client, interaction);
    expect(interaction.reply).toHaveBeenLastCalledWith({
      content: 'Allowed repos: wetwareorg/helix, wetwareorg/web',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
    const unconfigured = buildInteraction({ repo: 'wetwareorg/helix', task: 'Make a change' });
    await handle(client, unconfigured);
    expect(unconfigured.reply).toHaveBeenCalledWith({
      content: "GitHub builds aren't configured.",
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
    const busy = buildInteraction({ repo: 'wetwareorg/helix', task: 'Make a change' });
    await handle(client, busy);
    expect(busy.reply).toHaveBeenCalledWith({
      content: 'A build is already running.',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  });
});
describe('Linear notification delivery', () => {
  let client: BotClient | undefined;

  afterEach(async () => {
    if (client) await client.destroy();
    client = undefined;
    vi.restoreAllMocks();
  });

  it('sends webhook notifications without enabling Discord mentions', async () => {
    client = new BotClient({ name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] }, () => {});
    const send = vi.fn(async () => {});
    vi.spyOn(client.client.channels, 'fetch').mockResolvedValue(
      { isSendable: () => true, send } as never,
    );

    await client.notify('channel-1', '@everyone');

    expect(send).toHaveBeenCalledWith({ content: '@everyone', allowedMentions: { parse: [] } });
  });

  it('sends file notifications with mentions disabled', async () => {
    client = new BotClient({ name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] }, () => {});
    const send = vi.fn(async () => {});
    vi.spyOn(client.client.channels, 'fetch').mockResolvedValue({ isSendable: () => true, send } as never);
    const file = { attachment: Buffer.from('report'), name: 'research-report.md' };

    await client.notifyFile('channel-1', '**Research (hook):** topic', file);

    expect(send).toHaveBeenCalledWith({
      content: '**Research (hook):** topic',
      files: [file],
      allowedMentions: { parse: [] },
    });
  });
});

describe('persona helpers', () => {
  const personas: PersonaConfig[] = [
    { name: 'planner', displayName: 'Planner', role: 'Make plans.' },
    { name: 'engineer', role: 'Build software.' },
  ];

  it('prefixes fallback chunks with the persona display name', () => {
    expect(prefixPersonaChunk('A reply.', 'Planner')).toBe('**Planner:** A reply.');
  });

  it('maps webhook usernames to configured personas', () => {
    expect(personaForUsername('Planner', personas)).toBe(personas[0]);
    expect(personaForUsername('engineer', personas)).toBe(personas[1]);
    expect(personaForUsername('Unknown', personas)).toBeUndefined();
  });
});

describe('roll guard', () => {
  let client: BotClient | undefined;

  afterEach(async () => {
    if (client) await client.destroy();
    client = undefined;
    vi.restoreAllMocks();
  });

  it('blocks a second roll for the same user and does not call the roll operation again', async () => {
    let finishRoll!: (prompts: string[]) => void;
    const pendingRoll = new Promise<string[]>((resolve) => {
      finishRoll = resolve;
    });
    const roll = vi.fn(() => pendingRoll);
    client = new BotClient(
      { name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] },
      () => {},
      null,
      vi.fn(),
      'https://apps.example/',
      roll,
    );
    const internals = client as unknown as {
        runRollGuard: (userId: string, run: () => Promise<void>) => Promise<number | null>;
        rollMessage: (say: (content: string) => Promise<unknown>, text?: string) => Promise<void>;
      };
    const runRollGuard = internals.runRollGuard.bind(client);
    const rollMessage = internals.rollMessage.bind(client);
    const say = vi.fn().mockResolvedValue(undefined);

    const first = runRollGuard('user-1', () => rollMessage(say, 'cat'));
    expect(roll).toHaveBeenCalledTimes(1);
    await expect(runRollGuard('user-1', () => rollMessage(say, 'cat'))).resolves.toBeGreaterThan(0);
    finishRoll(['prompt']);
    await expect(first).resolves.toBeNull();
    await expect(runRollGuard('user-1', () => rollMessage(say, 'cat'))).resolves.toBeGreaterThan(0);
    expect(roll).toHaveBeenCalledTimes(1);
  });
});

describe('video guard', () => {
  let client: BotClient | undefined;

  afterEach(async () => {
    if (client) await client.destroy();
    client = undefined;
    vi.restoreAllMocks();
  });

  it('blocks a second video during generation and during cooldown', async () => {
    let finishVideo!: () => void;
    const pendingVideo = new Promise<void>((resolve) => {
      finishVideo = resolve;
    });
    const generateVideo = vi.fn(() => pendingVideo);
    client = new BotClient(
      { name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] },
      () => {},
      null,
      vi.fn(),
      'https://apps.example/',
      null,
      vi.fn(),
    );
    const internals = client as unknown as {
      runVideoGuard: (
        userId: string,
        run: () => Promise<void>,
      ) => Promise<{ kind: 'user'; retryAfter: number } | { kind: 'fleet' } | null>;
    };
    const runVideoGuard = internals.runVideoGuard.bind(client);
    const first = runVideoGuard('video-user-1', () => generateVideo());

    await expect(runVideoGuard('video-user-1', () => generateVideo())).resolves.toMatchObject({ kind: 'user' });
    finishVideo();
    await expect(first).resolves.toBeNull();
    await expect(runVideoGuard('video-user-1', () => generateVideo())).resolves.toMatchObject({ kind: 'user' });
    expect(generateVideo).toHaveBeenCalledTimes(1);
  });

  it('limits concurrent generations across the fleet to two', async () => {
    const finishes: (() => void)[] = [];
    const run = () =>
      new Promise<void>((resolve) => {
        finishes.push(resolve);
      });
    client = new BotClient({ name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] }, () => {});
    const internals = client as unknown as {
      runVideoGuard: (
        userId: string,
        operation: () => Promise<void>,
      ) => Promise<{ kind: 'user'; retryAfter: number } | { kind: 'fleet' } | null>;
    };
    const runVideoGuard = internals.runVideoGuard.bind(client);
    const first = runVideoGuard('video-user-2', run);
    const second = runVideoGuard('video-user-3', run);
    await expect(runVideoGuard('video-user-4', run)).resolves.toEqual({ kind: 'fleet' });
    expect(finishes).toHaveLength(2);
    finishes.forEach((finish) => finish());
    await expect(Promise.all([first, second])).resolves.toEqual([null, null]);
  });
});

describe('image guard', () => {
  let client: BotClient | undefined;

  afterEach(async () => {
    if (client) await client.destroy();
    client = undefined;
    vi.restoreAllMocks();
  });

  it('blocks a second image during generation and during its separate cooldown', async () => {
    let finishImage!: () => void;
    const pendingImage = new Promise<void>((resolve) => {
      finishImage = resolve;
    });
    const generateImage = vi.fn(() => pendingImage);
    client = new BotClient({ name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] }, () => {});
    const internals = client as unknown as {
      runImageGuard: (
        userId: string,
        run: () => Promise<void>,
      ) => Promise<{ retryAfter: number } | null>;
    };
    const runImageGuard = internals.runImageGuard.bind(client);
    const first = runImageGuard('image-user-1', () => generateImage());

    await expect(runImageGuard('image-user-1', () => generateImage())).resolves.toMatchObject({ retryAfter: 30 });
    finishImage();
    await expect(first).resolves.toBeNull();
    await expect(runImageGuard('image-user-1', () => generateImage())).resolves.toMatchObject({ retryAfter: 30 });
    expect(generateImage).toHaveBeenCalledTimes(1);
  });
});

describe('media permissions', () => {
  let client: BotClient | undefined;

  afterEach(async () => {
    if (client) await client.destroy();
    client = undefined;
    vi.restoreAllMocks();
  });

  it.each(['video', 'image'] as const)('stops %s generation when guild permissions are missing', async (kind) => {
    const video = vi.fn();
    const image = vi.fn();
    client = new BotClient(
      { name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] },
      () => {},
      null,
      vi.fn(),
      'https://apps.example/',
      null,
      video,
      image,
    );
    Object.defineProperty(client.client, 'user', { configurable: true, value: { id: 'bot-user' } });
    const permissions = { has: vi.fn((permission: bigint) => permission !== PermissionFlagsBits.AttachFiles) };
    const channel = {
      isDMBased: () => false,
      isThread: () => false,
      permissionsFor: vi.fn(() => permissions),
    };
    vi.spyOn(client.client.channels, 'fetch').mockResolvedValue(channel as never);
    const acknowledge = vi.fn().mockResolvedValue(undefined);
    const reply = vi.fn().mockResolvedValue(undefined);
    const internals = client as unknown as {
      runVideoRequest: (
        userId: string,
        input: { text: string },
        channelId: string,
        acknowledge: () => Promise<unknown>,
        reply: (content: string, ephemeral?: boolean) => Promise<unknown>,
      ) => Promise<void>;
      runImageRequest: (
        userId: string,
        input: { text: string },
        channelId: string,
        acknowledge: () => Promise<unknown>,
        reply: (content: string, ephemeral?: boolean) => Promise<unknown>,
      ) => Promise<void>;
    };

    await internals[kind === 'video' ? 'runVideoRequest' : 'runImageRequest'](
      'user-1',
      { text: 'a small blue bird' },
      'channel-1',
      acknowledge,
      reply,
    );

    expect(permissions.has).toHaveBeenCalledWith(PermissionFlagsBits.SendMessages);
    expect(permissions.has).toHaveBeenCalledWith(PermissionFlagsBits.AttachFiles);
    expect(reply).toHaveBeenCalledWith('I need Attach Files permission here', true);
    expect(acknowledge).not.toHaveBeenCalled();
    expect(video).not.toHaveBeenCalled();
    expect(image).not.toHaveBeenCalled();
  });

  it('allows media work in DMs without guild permission checks', async () => {
    client = new BotClient({ name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] }, () => {});
    const channel = { isDMBased: () => true };
    vi.spyOn(client.client.channels, 'fetch').mockResolvedValue(channel as never);
    const reply = vi.fn().mockResolvedValue(undefined);
    const canGenerateMedia = (
      client as unknown as {
        canGenerateMedia: (channelId: string, reply: (content: string, ephemeral?: boolean) => Promise<unknown>) => Promise<boolean>;
      }
    ).canGenerateMedia.bind(client);

    await expect(canGenerateMedia('dm-channel', reply)).resolves.toBe(true);
    expect(reply).not.toHaveBeenCalled();
  });

  it('allows media work in writable threads', async () => {
    client = new BotClient({ name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] }, () => {});
    Object.defineProperty(client.client, 'user', { configurable: true, value: { id: 'bot-user' } });
    const permissions = { has: vi.fn(() => true) };
    const channel = {
      isDMBased: () => false,
      isThread: () => true,
      permissionsFor: vi.fn(() => permissions),
    };
    vi.spyOn(client.client.channels, 'fetch').mockResolvedValue(channel as never);
    const reply = vi.fn().mockResolvedValue(undefined);
    const canGenerateMedia = (
      client as unknown as {
        canGenerateMedia: (channelId: string, reply: (content: string, ephemeral?: boolean) => Promise<unknown>) => Promise<boolean>;
      }
    ).canGenerateMedia.bind(client);

    await expect(canGenerateMedia('thread-channel', reply)).resolves.toBe(true);

    expect(permissions.has).toHaveBeenCalledWith(PermissionFlagsBits.SendMessagesInThreads);
    expect(permissions.has).toHaveBeenCalledWith(PermissionFlagsBits.AttachFiles);
    expect(reply).not.toHaveBeenCalled();
  });

  it('blocks media work in threads without SendMessagesInThreads', async () => {
    client = new BotClient({ name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] }, () => {});
    Object.defineProperty(client.client, 'user', { configurable: true, value: { id: 'bot-user' } });
    const permissions = {
      has: vi.fn((permission: bigint) => permission !== PermissionFlagsBits.SendMessagesInThreads),
    };
    const channel = {
      isDMBased: () => false,
      isThread: () => true,
      permissionsFor: vi.fn(() => permissions),
    };
    vi.spyOn(client.client.channels, 'fetch').mockResolvedValue(channel as never);
    const reply = vi.fn().mockResolvedValue(undefined);
    const canGenerateMedia = (
      client as unknown as {
        canGenerateMedia: (channelId: string, reply: (content: string, ephemeral?: boolean) => Promise<unknown>) => Promise<boolean>;
      }
    ).canGenerateMedia.bind(client);

    await expect(canGenerateMedia('thread-channel', reply)).resolves.toBe(false);

    expect(permissions.has).toHaveBeenCalledWith(PermissionFlagsBits.SendMessagesInThreads);
    expect(reply).toHaveBeenCalledWith('I need Attach Files permission here', true);
  });
});

describe('canNotify', () => {
  let client: BotClient | undefined;

  afterEach(async () => {
    if (client) await client.destroy();
    client = undefined;
    vi.restoreAllMocks();
  });

  it.each([
    { thread: false, permission: PermissionFlagsBits.SendMessages },
    { thread: true, permission: PermissionFlagsBits.SendMessagesInThreads },
  ])('checks the matching guild send permission for thread=$thread', async ({ thread, permission }) => {
    client = new BotClient({ name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] }, () => {});
    Object.defineProperty(client.client, 'user', { configurable: true, value: { id: 'bot-user' } });
    const permissions = { has: vi.fn((value: bigint) => value === permission) };
    const channel = {
      isSendable: () => true,
      isDMBased: () => false,
      isThread: () => thread,
      permissionsFor: vi.fn(() => permissions),
    };
    vi.spyOn(client.client.channels, 'fetch').mockResolvedValue(channel as never);

    await expect(client.canNotify('channel-1')).resolves.toBe(true);
    expect(channel.permissionsFor).toHaveBeenCalledWith(client.client.user);
    expect(permissions.has).toHaveBeenCalledWith(permission);
  });

  it('returns false for failed or non-sendable channel fetches and permits sendable DMs', async () => {
    client = new BotClient({ name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] }, () => {});
    const fetch = vi.spyOn(client.client.channels, 'fetch');
    fetch.mockRejectedValueOnce(new Error('channel unavailable'));
    await expect(client.canNotify('missing')).resolves.toBe(false);
    fetch.mockResolvedValueOnce({ isSendable: () => false } as never);
    await expect(client.canNotify('not-sendable')).resolves.toBe(false);
    fetch.mockResolvedValueOnce({ isSendable: () => true, isDMBased: () => true } as never);
    await expect(client.canNotify('dm')).resolves.toBe(true);
  });
});

describe('deliverAs', () => {
  let client: BotClient | undefined;

  afterEach(async () => {
    if (client) await client.destroy();
    client = undefined;
    vi.restoreAllMocks();
  });

  it('replaces a cached webhook that belongs to a different channel', async () => {
    client = new BotClient({ name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] }, () => {});
    const cached = { channelId: 'other-channel', send: vi.fn() } as unknown as Webhook;
    const fresh = { channelId: 'target-channel', send: vi.fn().mockResolvedValue(undefined) } as unknown as Webhook;
    const parent = {
      id: 'target-channel',
      isThread: () => false,
      fetchWebhooks: vi.fn().mockResolvedValue({ find: () => undefined }),
      createWebhook: vi.fn().mockResolvedValue(fresh),
    };
    const internals = client as unknown as { personaWebhooks: Map<string, Webhook> };
    internals.personaWebhooks.set('target-channel', cached);
    vi.spyOn(client.client.channels, 'fetch').mockResolvedValue(parent as never);

    await client.deliverAs(
      { name: 'planner', displayName: 'Planner', role: 'Plan work.' },
      'target-channel',
      null,
      1,
      'A plan.',
      0,
      vi.fn(),
    );

    expect(parent.createWebhook).toHaveBeenCalledWith({ name: 'disco personas' });
    expect(cached.send).not.toHaveBeenCalled();
    expect(fresh.send).toHaveBeenCalledWith({
      content: 'A plan.',
      username: 'Planner',
      avatarURL: undefined,
      allowedMentions: { parse: [] },
    });
  });
});

describe('deliverVideo', () => {
  let client: BotClient | undefined;

  afterEach(async () => {
    if (client) await client.destroy();
    client = undefined;
    vi.restoreAllMocks();
  });

  it('sets the channel Activity to the published video before sending launch controls', async () => {
    const events: string[] = [];
    const publishVideo = vi.fn(async () => {
      events.push('publish');
      return app;
    });
    const setChannelApp = vi.fn(async (channelId: string, appId: string) => {
      events.push(`set:${channelId}:${appId}`);
    });
    client = new BotClient(
      { name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] },
      () => {},
      null,
      vi.fn(),
      'https://apps.example/',
      null,
      null,
      null,
      publishVideo,
      setChannelApp,
    );
    const channel = {
      isSendable: () => true,
      send: vi.fn(async () => {
        events.push('message');
      }),
    };
    vi.spyOn(client.client.channels, 'fetch').mockResolvedValue(channel as never);
    vi.spyOn(client, 'sendLaunch').mockImplementation(async () => {
      events.push('launch');
    });
    const deliverVideo = (
      client as unknown as { deliverVideo: (channelId: string, result: VideoResult) => Promise<void> }
    ).deliverVideo.bind(client);
    const result: VideoResult = {
      style: 'photoreal',
      prompt: 'A blue kite crosses a sunset.',
      model: 'openart/muse-video-2',
      duration: 4,
      bytes: Buffer.alloc(10 * 1024 * 1024 + 1),
    };

    await deliverVideo('channel-1', result);

    expect(setChannelApp).toHaveBeenCalledWith('channel-1', app.id);
    expect(events).toEqual(['publish', `set:channel-1:${app.id}`, 'message', 'launch']);
  });
});

describe('rubric callsigns', () => {
  let client: BotClient | undefined;

  afterEach(async () => {
    if (client) await client.destroy();
    client = undefined;
    vi.restoreAllMocks();
  });

  const result: RubricResult = {
    name: 'from-core',
    returns: 'RETURNS score [0,1]',
    target: { kind: 'text', label: 'target' },
    overall: 0.75,
    scores: [{ id: 'WET-189', title: 'Core work', score: 0.75, reason: 'Advances core work.' }],
    weakest: { id: 'WET-189', title: 'Core work', score: 0.75, reason: 'Advances core work.' },
  };
  const definitions: RubricDef[] = [{ name: 'from-core', returns: 'RETURNS score', criteria: ['WET-189'] }];
  const access = {
    run: vi.fn(async () => result),
    list: vi.fn(async () => definitions),
  };
  const makeMessage = (
    content: string,
    userId = 'user-1',
    options: { guildId?: string | null; canAttach?: boolean } = {},
  ) => {
    const status = { edit: vi.fn(async () => {}) };
    const reply = vi.fn(async () => status);
    const channel = {
      isSendable: () => true,
      isThread: () => false,
      send: vi.fn(),
      permissionsFor: vi.fn(() => ({ has: vi.fn().mockReturnValue(options.canAttach ?? true) })),
    };
    return {
      message: {
        id: 'message-1',
        author: { bot: false, id: userId, username: 'alice' },
        system: false,
        content,
        cleanContent: content,
        channel,
        channelId: 'channel-1',
        guildId: options.guildId ?? null,
        mentions: { has: () => false },
        attachments: new Map(),
        reply,
      },
      reply,
      status,
      channel,
    };
  };
  const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  const makeClient = (onMessage = vi.fn()) => {
    client = new BotClient(
      { name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] },
      onMessage,
      null,
      vi.fn(),
      undefined,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      access,
    );
    return { bot: client, onMessage };
  };

  it('scores :from-core targets and edits the status reply', async () => {
    const { bot } = makeClient();
    const sent = makeMessage(':from-core x');
    bot.client.emit(Events.MessageCreate, sent.message as never);
    await flush();
    expect(access.run).toHaveBeenCalledWith('from-core', 'x');
    expect(sent.reply).toHaveBeenCalledWith({
      content: 'Scoring against :from-core…',
      allowedMentions: { parse: [] },
    });
    expect(sent.status.edit).toHaveBeenCalledWith({
      content: expect.stringContaining('### :from-core — 0.75'),
      allowedMentions: { parse: [] },
    });
  });

  it('keeps rubric scores when a guild channel cannot attach files', async () => {
    const { bot } = makeClient();
    const withContext: RubricResult = {
      ...result,
      context: {
        url: 'https://example.com/page',
        title: 'Page',
        pages: 1,
        markdown: '# Page',
        fileName: 'context-example.com-page.md',
      },
    };
    access.run.mockResolvedValueOnce(withContext);
    const sent = makeMessage(':from-core x', 'user-1', { guildId: 'guild-1', canAttach: false });

    bot.client.emit(Events.MessageCreate, sent.message as never);
    await flush();

    expect(sent.status.edit).toHaveBeenCalledWith({
      content: expect.stringContaining('### :from-core — 0.75'),
      allowedMentions: { parse: [] },
    });
    expect(sent.channel.permissionsFor).toHaveBeenCalled();
  });

  it('lists rubrics, gives usage for a missing target, and falls through unknown callsigns', async () => {
    const { bot, onMessage } = makeClient();
    const listed = makeMessage(':rubrics');
    bot.client.emit(Events.MessageCreate, listed.message as never);
    await flush();
    expect(listed.reply).toHaveBeenCalledWith({
      content: 'Rubrics: :from-core',
      allowedMentions: { parse: [] },
    });
    const usage = makeMessage(':from-core');
    bot.client.emit(Events.MessageCreate, usage.message as never);
    await flush();
    expect(usage.reply).toHaveBeenCalledWith({
      content: 'Usage: :from-core <text | Linear ID | GitHub PR/repo URL>',
      allowedMentions: { parse: [] },
    });
    const unknown = makeMessage(':foo x');
    bot.client.emit(Events.MessageCreate, unknown.message as never);
    await flush();
    expect(onMessage).toHaveBeenCalledOnce();
  });

  it('falls through when listing rubrics fails without replying', async () => {
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    access.list.mockRejectedValueOnce(new Error('Linear unavailable'));
    const { bot, onMessage } = makeClient();
    const message = makeMessage(':from-core x');

    bot.client.emit(Events.MessageCreate, message.message as never);
    await flush();

    expect(message.reply).not.toHaveBeenCalled();
    expect(onMessage).toHaveBeenCalledOnce();
    expect(output).toHaveBeenCalled();
  });

  it('prevents concurrent scoring per user and hides scoring failures', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    let release!: (value: RubricResult) => void;
    access.run.mockImplementation(
      () => new Promise<RubricResult>((resolve) => (release = resolve)),
    );
    const { bot } = makeClient();
    const first = makeMessage(':from-core x');
    bot.client.emit(Events.MessageCreate, first.message as never);
    await flush();
    const second = makeMessage(':from-core y');
    bot.client.emit(Events.MessageCreate, second.message as never);
    await flush();
    expect(second.reply).toHaveBeenCalledWith({
      content: 'Already scoring one rubric for you.',
      allowedMentions: { parse: [] },
    });
    release(result);
    await flush();

    access.run.mockRejectedValueOnce(new Error('upstream details'));
    const failed = makeMessage(':from-core z', 'user-2');
    bot.client.emit(Events.MessageCreate, failed.message as never);
    await flush();
    expect(failed.status.edit).toHaveBeenCalledWith({
      content: 'Rubric scoring failed.',
      allowedMentions: { parse: [] },
    });
  });

  it('lets smileys fall through to normal message routing', async () => {
    const { bot, onMessage } = makeClient();
    bot.client.emit(Events.MessageCreate, makeMessage(':)', 'smiley').message as never);
    await flush();
    expect(onMessage).toHaveBeenCalledOnce();
  });
});

describe('/explain, /check and /confirm', () => {
  let client: BotClient | undefined;

  afterEach(async () => {
    if (client) await client.destroy();
    client = undefined;
    vi.restoreAllMocks();
  });

  const makeClient = (analyze: AnalyzeRunners | null, onMessage = () => {}) =>
    new BotClient(
      { name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] },
      onMessage,
      null,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      null,
      null,
      null,
      null,
      analyze,
    );

  const makeInteraction = (commandName: 'explain' | 'check' | 'confirm', target = 'a target') => {
    const mocks = {
      commandName,
      options: {
        getString: (name: string) =>
          name === 'claim' ? 'a claim' : name === 'target' ? target : null,
      },
      reply: vi.fn(async (_options: unknown) => {}),
      deferReply: vi.fn(async () => {}),
      editReply: vi.fn(async (_options: unknown) => {}),
      followUp: vi.fn(async (_options: unknown) => {}),
    };
    return { interaction: mocks as unknown as ChatInputCommandInteraction, mocks };
  };

  const handle = (target: BotClient, interaction: ChatInputCommandInteraction) =>
    (
      target as unknown as {
        handleChatInput: (interaction: ChatInputCommandInteraction) => Promise<void>;
      }
    ).handleChatInput(interaction);

  const cases = [
    { command: 'explain', failure: 'Explain failed.' },
    { command: 'check', failure: 'Check failed.' },
    { command: 'confirm', failure: 'Confirm failed.' },
  ] as const;

  it.each(cases)('chunks the $command result into safe replies', async ({ command }) => {
    const output = 'x'.repeat(DISCORD_LIMIT + 1);
    const analyze = {
      explain: vi.fn(async () => ({ text: output })),
      check: vi.fn(async () => ({ text: output })),
      confirm: vi.fn(async () => ({ text: output })),
    };
    client = makeClient(analyze);
    const { interaction, mocks } = makeInteraction(command);

    await handle(client, interaction);

    const chunks = chunk(output, DISCORD_LIMIT);
    expect(mocks.deferReply).toHaveBeenCalledOnce();
    expect(mocks.editReply).toHaveBeenCalledWith({ content: chunks[0], allowedMentions: { parse: [] } });
    expect(mocks.followUp).toHaveBeenCalledWith({ content: chunks[1], allowedMentions: { parse: [] } });
    if (command === 'explain') expect(analyze.explain).toHaveBeenCalledWith('a target');
    if (command === 'check') expect(analyze.check).toHaveBeenCalledWith('a target');
    if (command === 'confirm') expect(analyze.confirm).toHaveBeenCalledWith('a claim', { depth: 'quick' });
  });

  it('routes a natural-language DM /explain directly without enqueueing a turn', async () => {
    const input = 'What are the tradeoffs of vector databases?';
    const onMessage = vi.fn();
    const analyze: AnalyzeRunners = {
      explain: vi.fn(async () => ({ text: 'Explained.' })),
      check: vi.fn(async () => ({ text: 'Checked.' })),
      confirm: vi.fn(async () => ({ text: 'Confirmed.' })),
    };
    client = makeClient(analyze, onMessage);
    const { interaction, mocks } = makeInteraction('explain', input);
    Object.assign(mocks, { guildId: null });

    await handle(client, interaction);

    expect(analyze.explain).toHaveBeenCalledWith(input);
    expect(onMessage).not.toHaveBeenCalled();
    expect(mocks.editReply).toHaveBeenCalledWith({ content: 'Explained.', allowedMentions: { parse: [] } });
  });

  it('attaches parsed Markdown to the first analysis reply when permitted', async () => {
    const context = {
      url: 'https://example.com/page',
      title: 'Page title',
      pages: 1,
      markdown: '# Page title\n\nPage body',
      fileName: 'context-example.com-page-title.md',
    };
    const analyze: AnalyzeRunners = {
      explain: vi.fn(async () => ({ text: 'Explained.', context })),
      check: vi.fn(async () => ({ text: 'Checked.' })),
      confirm: vi.fn(async () => ({ text: 'Confirmed.' })),
    };
    client = makeClient(analyze);
    const { interaction, mocks } = makeInteraction('explain');
    (interaction as unknown as { appPermissions: { has: () => boolean } }).appPermissions = { has: () => true };

    await handle(client, interaction);

    expect(mocks.editReply).toHaveBeenCalledWith({
      content: 'Explained.',
      allowedMentions: { parse: [] },
      files: [{ attachment: Buffer.from(context.markdown, 'utf8'), name: context.fileName }],
    });
  });

  it.each(cases)('hides upstream failures for $command', async ({ command, failure }) => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = new Error('private upstream details');
    const analyze = {
      explain: vi.fn(async () => {
        throw error;
      }),
      check: vi.fn(async () => {
        throw error;
      }),
      confirm: vi.fn(async () => {
        throw error;
      }),
    };
    client = makeClient(analyze);
    const { interaction, mocks } = makeInteraction(command);

    await handle(client, interaction);

    expect(mocks.editReply).toHaveBeenCalledWith({ content: failure, allowedMentions: { parse: [] } });
    expect(JSON.stringify(mocks.editReply.mock.calls)).not.toContain('private upstream details');
  });

  it('reports when analysis tools are not configured', async () => {
    client = makeClient(null);
    const { interaction, mocks } = makeInteraction('explain');

    await handle(client, interaction);

    expect(mocks.reply).toHaveBeenCalledWith({
      content: "/explain isn't configured.",
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
    expect(mocks.deferReply).not.toHaveBeenCalled();
  });
});

describe('/linear and natural-language Linear writes', () => {
  let client: BotClient | undefined;

  afterEach(async () => {
    if (client) await client.destroy();
    client = undefined;
    vi.restoreAllMocks();
  });

  function makeLinearBot(
    onMessage: (envelope: unknown, mentioned: boolean) => void,
    ops: Partial<LinearOps>,
    plan?: (request: string, context: { today: string; requester: string }, validationText: string) => Promise<
      LinearIntentOp[] | null
    >,
  ) {
    return new BotClient(
      { name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] },
      onMessage,
      null,
      vi.fn(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        client: {
          createIssue: vi.fn(async () => ({ identifier: 'WET-1', url: 'https://linear.app/issue/WET-1' })),
          comment: vi.fn(async () => ({ url: 'https://linear.app/comment/1' })),
        },
        teamKey: 'WET',
        ops: ops as LinearOps,
        ...(plan ? { plan } : {}),
      },
    );
  }

  function interaction(subcommand: string, values: Record<string, string | null>) {
    return {
      commandName: 'linear',
      user: { id: 'discord-user', username: 'alice', globalName: 'Alice' },
      options: {
        getSubcommand: () => subcommand,
        getString: (name: string) => values[name] ?? null,
      },
      deferReply: vi.fn(async () => {}),
      editReply: vi.fn(async () => {}),
      followUp: vi.fn(async () => {}),
    } as unknown as ChatInputCommandInteraction;
  }

  const handle = (target: BotClient, value: ChatInputCommandInteraction) =>
    (target as unknown as { handleChatInput: (interaction: ChatInputCommandInteraction) => Promise<void> })
      .handleChatInput(value);

  it('parses none values in /linear update and replies publicly', async () => {
    const ops = {
      update: vi.fn(async (_actor, identifier, changes) => ({
        identifier,
        url: 'https://linear.app/issue/WET-198',
        summary: Object.entries(changes).map(([field, value]) => `${field} → ${value ?? 'none'}`),
      })),
    };
    client = makeLinearBot(vi.fn(), ops);
    const command = interaction('update', {
      issue: ' wet-198 ',
      status: null,
      assignee: 'none',
      priority: 'none',
      'add-labels': null,
      'remove-labels': null,
      title: null,
      description: null,
      project: 'none',
      cycle: 'none',
      due: 'none',
      estimate: 'none',
      parent: 'none',
    });

    await handle(client, command);

    expect(ops.update).toHaveBeenCalledWith(
      { name: 'Alice', discordId: 'discord-user' },
      'WET-198',
      {
        assignee: null,
        priority: 0,
        project: null,
        cycle: null,
        dueDate: null,
        estimate: null,
        parent: null,
      },
    );
    expect(command.deferReply).toHaveBeenCalledOnce();
    expect(command.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('assignee → none'),
      allowedMentions: { parse: [] },
    });
  });

  it('shows LinearResolveError messages verbatim in /linear replies', async () => {
    const ops = { view: vi.fn(async () => { throw new LinearResolveError('No issue "WET-999". Options: (none)'); }) };
    client = makeLinearBot(vi.fn(), ops);
    const command = interaction('view', { issue: 'WET-999' });

    await handle(client, command);

    expect(command.editReply).toHaveBeenCalledWith({
      content: 'No issue "WET-999". Options: (none)',
      allowedMentions: { parse: [] },
    });
  });

  it('executes mentioned Linear writes and edits the acknowledgement with per-operation lines', async () => {
    const onMessage = vi.fn();
    const ops = {
      update: vi.fn(async () => ({
        identifier: 'WET-1',
        url: 'https://linear.app/issue/WET-1',
        summary: ['status → Done'],
      })),
    };
    const plan = vi.fn(async (_request: string, _context: { today: string; requester: string }) => [
      { op: 'update' as const, issue: 'WET-1', changes: { state: 'Done' } },
    ]);
    client = makeLinearBot(onMessage, ops, plan);
    Object.defineProperty(client.client, 'user', { configurable: true, value: { id: '123456' } });
    const edit = vi.fn(async () => {});
    const message = {
      id: 'message-1',
      guildId: 'guild-1',
      channelId: 'channel-1',
      author: { id: 'discord-user', bot: false, username: 'alice', globalName: 'Alice' },
      member: { displayName: 'Alice' },
      content: '<@123456> close wet-1',
      cleanContent: 'close wet-1',
      system: false,
      mentions: { has: vi.fn(() => true) },
      attachments: new Map(),
      reference: null,
      channel: { isSendable: () => true, isThread: () => false },
      reply: vi.fn(async () => ({ edit })),
    };

    client.client.emit(Events.MessageCreate, message as never);
    await vi.waitFor(() => expect(plan).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(edit).toHaveBeenCalledWith({
      content: '**WET-1**: status → Done <https://linear.app/issue/WET-1>',
      allowedMentions: { parse: [] },
    }));
    expect(plan.mock.calls[0]?.[0]).toBe('close wet-1');
    expect(ops.update).toHaveBeenCalledWith(expect.anything(), 'WET-1', { state: 'Done' });
    expect(onMessage).not.toHaveBeenCalled();
  });

  it('triggers a natural-language write with the add verb', async () => {
    const onMessage = vi.fn();
    const ops = {
      update: vi.fn(async () => ({
        identifier: 'WET-1',
        url: 'https://linear.app/issue/WET-1',
        summary: ['labels +Bug'],
      })),
    };
    const plan = vi.fn(async (_request: string, _context: { today: string; requester: string }) => [
      { op: 'update' as const, issue: 'WET-1', changes: { addLabels: ['bug'] } },
    ]);
    client = makeLinearBot(onMessage, ops, plan);
    Object.defineProperty(client.client, 'user', { configurable: true, value: { id: '123456' } });
    const message = {
      id: 'message-add-label',
      guildId: 'guild-1',
      channelId: 'channel-1',
      author: { id: 'discord-user', bot: false, username: 'alice', globalName: 'Alice' },
      member: { displayName: 'Alice' },
      content: '<@123456> add bug label to WET-1',
      cleanContent: 'add bug label to WET-1',
      system: false,
      mentions: { has: vi.fn(() => true) },
      attachments: new Map(),
      reference: null,
      channel: { isSendable: () => true, isThread: () => false },
      reply: vi.fn(async () => ({ edit: vi.fn(async () => {}) })),
    };

    client.client.emit(Events.MessageCreate, message as never);
    await vi.waitFor(() => expect(plan).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(ops.update).toHaveBeenCalledWith(expect.anything(), 'WET-1', { addLabels: ['bug'] }));
    expect(plan.mock.calls[0]?.[0]).toBe('add bug label to WET-1');
    expect(onMessage).not.toHaveBeenCalled();
  });

  it('falls through to ordinary chat for non-matching requests and planner errors', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const onMessage = vi.fn((_envelope: unknown, _mentioned: boolean) => {});
    const plan = vi.fn()
      .mockRejectedValueOnce(new Error('planner offline'));
    client = makeLinearBot(onMessage, {}, plan);
    Object.defineProperty(client.client, 'user', { configurable: true, value: { id: '123456' } });
    const makeMessage = (id: string, content: string) => ({
      id,
      guildId: 'guild-1',
      channelId: 'channel-1',
      author: { id: 'discord-user', bot: false, username: 'alice', globalName: 'Alice' },
      member: { displayName: 'Alice' },
      content,
      cleanContent: content.replace('<@123456>', '').trim(),
      system: false,
      mentions: { has: vi.fn(() => true) },
      attachments: new Map(),
      reference: null,
      channel: { isSendable: () => true, isThread: () => false },
      reply: vi.fn(async () => ({ edit: vi.fn(async () => {}) })),
    });

    client.client.emit(Events.MessageCreate, makeMessage('not-a-write', '<@123456> what is WET-198?') as never);
    expect(onMessage).toHaveBeenCalledOnce();
    client.client.emit(Events.MessageCreate, makeMessage('planner-error', '<@123456> update WET-198') as never);
    await vi.waitFor(() => expect(onMessage).toHaveBeenCalledTimes(2));
    expect(plan).toHaveBeenCalledOnce();
  });

  it('allows at most one concurrent natural-language write per user', async () => {
    let release!: (value: null) => void;
    let markStarted!: () => void;
    const pending = new Promise<null>((resolve) => (release = resolve));
    const started = new Promise<void>((resolve) => (markStarted = resolve));
    const plan = vi.fn(async () => {
      markStarted();
      return pending;
    });
    const onMessage = vi.fn((_envelope: unknown, _mentioned: boolean) => {});
    client = makeLinearBot(onMessage, {}, plan);
    Object.defineProperty(client.client, 'user', { configurable: true, value: { id: '123456' } });
    const makeMessage = (id: string) => ({
      id,
      guildId: 'guild-1',
      channelId: 'channel-1',
      author: { id: 'same-user', bot: false, username: 'alice', globalName: 'Alice' },
      member: { displayName: 'Alice' },
      content: '<@123456> update WET-198',
      cleanContent: 'update WET-198',
      system: false,
      mentions: { has: vi.fn(() => true) },
      attachments: new Map(),
      reference: null,
      channel: { isSendable: () => true, isThread: () => false },
      reply: vi.fn(async () => ({ edit: vi.fn(async () => {}) })),
    });
    const first = makeMessage('first');
    const second = makeMessage('second');

    client.client.emit(Events.MessageCreate, first as never);
    await started;
    client.client.emit(Events.MessageCreate, second as never);
    await vi.waitFor(() => expect(second.reply).toHaveBeenCalledWith({
      content: 'A Linear update is already running for you.',
      allowedMentions: { parse: [] },
    }));
    expect(plan).toHaveBeenCalledOnce();
    release(null);
    await vi.waitFor(() => expect(onMessage).toHaveBeenCalledOnce());
  });

  it('keeps display names for user mentions in natural-language Linear requests', async () => {
    const onMessage = vi.fn();
    const ops = {
      update: vi.fn(async () => ({
        identifier: 'WET-1',
        url: 'https://linear.app/issue/WET-1',
        summary: ['assignee → Alice'],
      })),
    };
    const plan = vi.fn(async (_request: string, _context: { today: string; requester: string }) => [
      { op: 'update' as const, issue: 'WET-1', changes: { state: 'Done' } },
    ]);
    client = makeLinearBot(onMessage, ops, plan);
    Object.defineProperty(client.client, 'user', { configurable: true, value: { id: '123456' } });
    const message = {
      id: 'message-user-mention',
      guildId: 'guild-1',
      channelId: 'channel-1',
      author: { id: 'discord-user', bot: false, username: 'alice', globalName: 'Alice' },
      member: { displayName: 'Alice' },
      content: '<@123456> assign WET-1 to <@!987654>',
      cleanContent: 'assign WET-1 to @Alice',
      system: false,
      mentions: {
        has: vi.fn(() => true),
        members: new Map([['987654', { displayName: 'Alice' }]]),
        users: new Map([['987654', { globalName: 'Alice', username: 'alice' }]]),
      },
      attachments: new Map(),
      reference: null,
      channel: { isSendable: () => true, isThread: () => false },
      reply: vi.fn(async () => ({ edit: vi.fn(async () => {}) })),
    };

    client.client.emit(Events.MessageCreate, message as never);
    await vi.waitFor(() => expect(plan).toHaveBeenCalledOnce());
    expect(plan.mock.calls[0]?.[0]).toBe('assign WET-1 to @Alice');
    expect(onMessage).not.toHaveBeenCalled();
  });

  it('does not validate an issue ID supplied only by a mentioned member nickname', async () => {
    const onMessage = vi.fn();
    const ops = { update: vi.fn() };
    const plan = vi.fn(async (request: string, _context: { today: string; requester: string }, validationText: string) =>
      parseLinearWritePlan(
        '{"ops":[{"op":"update","issue":"WET-5","changes":{"state":"Done"}}]}',
        request,
        validationText,
      ),
    );
    client = makeLinearBot(onMessage, ops, plan);
    Object.defineProperty(client.client, 'user', { configurable: true, value: { id: '123456' } });
    const message = {
      id: 'message-nickname-issue',
      guildId: 'guild-1',
      channelId: 'channel-1',
      author: { id: 'discord-user', bot: false, username: 'alice', globalName: 'Alice' },
      member: { displayName: 'Alice' },
      content: '<@123456> assign WET-1 to <@!987654>',
      cleanContent: 'assign WET-1 to @WET-5',
      system: false,
      mentions: {
        has: vi.fn(() => true),
        members: new Map([['987654', { displayName: 'WET-5' }]]),
        users: new Map([['987654', { globalName: 'WET-5', username: 'wet-5' }]]),
      },
      attachments: new Map(),
      reference: null,
      channel: { isSendable: () => true, isThread: () => false },
      reply: vi.fn(async () => ({ edit: vi.fn(async () => {}) })),
    };

    client.client.emit(Events.MessageCreate, message as never);
    await vi.waitFor(() => expect(plan).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(onMessage).toHaveBeenCalledOnce());

    expect(plan.mock.calls[0]?.[0]).toBe('assign WET-1 to @WET-5');
    expect(plan.mock.calls[0]?.[2]).toBe('assign WET-1 to');
    expect(ops.update).not.toHaveBeenCalled();
  });
});
