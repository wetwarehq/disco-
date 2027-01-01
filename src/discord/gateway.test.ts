import { MessageFlags, type ChatInputCommandInteraction } from 'discord.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chunk } from './chunk.js';
import { executeDiscordDirectives } from './discord-directives.js';
import { BotClient } from './gateway.js';
import type { Telemeter } from './telemetry.js';
import { formatIssue, formatWriteResult } from '../tools/linear-ops.js';

const guildId = '12345678901234567';
const userId = '12345678901234568';
const channelId = '12345678901234569';
const turnId = 'turn-steer';

function longText(): string {
  return 'z'.repeat(6500);
}

describe('BotClient STEER/0 delivery', () => {
  let client: BotClient | undefined;

  afterEach(async () => {
    if (client) await client.destroy();
    client = undefined;
    vi.restoreAllMocks();
  });

  function bot(): BotClient {
    client = new BotClient({ name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] }, () => {});
    return client;
  }

  it('drains multi-chunk deliver in FIFO order and deduplicates a retry', async () => {
    const current = bot();
    const text = longText();
    const parts = chunk(text);
    expect(parts.length).toBeGreaterThanOrEqual(3);
    const sent: string[] = [];
    const send = vi.fn(async (payload: { content: string; nonce: string }) => {
      sent.push(payload.content);
      return { id: `msg-${sent.length}` };
    });
    vi.spyOn(current.client.channels, 'fetch').mockResolvedValue({ isSendable: () => true, send } as never);
    const onSent = vi.fn();

    await current.deliver(channelId, 7, text, 0, onSent, undefined, undefined, {
      epoch: 1,
      parentMessageId: 'parent-1',
      keyPrefix: 'discord:deliver:7:disco',
    });

    expect(sent).toEqual(parts);
    expect(send.mock.calls.map((call) => call[0])).toEqual(
      parts.map((content, index) => ({
        content,
        nonce: `7-${index}`,
        enforceNonce: true,
        allowedMentions: { parse: [] },
      })),
    );
    expect(onSent.mock.calls.map((call) => call[0])).toEqual(parts.map((_, index) => index + 1));
    expect(current.steer.get(channelId, 'discord:deliver:7:disco:0')?.state).toEqual({
      kind: 'Done',
      messageId: 'msg-1',
    });
    expect(current.steer.get(channelId, 'discord:deliver:7:disco:0')?.parent).toBe('parent-1');
    expect(current.steer.get(channelId, 'discord:deliver:7:disco:1')?.parent).toBe('discord:deliver:7:disco:0');

    sent.length = 0;
    await current.deliver(channelId, 7, text, 0, onSent, undefined, undefined, {
      epoch: 1,
      keyPrefix: 'discord:deliver:7:disco',
    });
    expect(sent).toEqual([]);
    expect(current.steer.get(channelId, `discord:deliver:7:disco:${parts.length - 1}`)?.state.kind).toBe('Done');
  });

  it('records resumed chunks as Done and only sends the tail', async () => {
    const current = bot();
    const text = longText();
    const parts = chunk(text);
    const send = vi.fn(async () => ({ id: 'msg-tail' }));
    vi.spyOn(current.client.channels, 'fetch').mockResolvedValue({ isSendable: () => true, send } as never);

    await current.deliver(channelId, 4, text, 1, vi.fn(), undefined, undefined, {
      keyPrefix: 'discord:deliver:4:disco',
    });

    expect(send).toHaveBeenCalledTimes(parts.length - 1);
    expect(current.steer.get(channelId, 'discord:deliver:4:disco:0')?.state).toEqual({
      kind: 'Done',
      messageId: 'resumed:4:0',
    });
  });

  it('finishes chunk 0 and cancels unsent tails when the epoch advances mid-send', async () => {
    const current = bot();
    const text = longText();
    const parts = chunk(text);
    expect(parts.length).toBeGreaterThanOrEqual(3);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const startedP = new Promise<void>((resolve) => {
      started = resolve;
    });
    let calls = 0;
    const send = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        started();
        await gate;
      }
      return { id: '111111111111111111' };
    });
    const telemeter = { clear: vi.fn(async () => {}), replace: vi.fn(async () => false) };
    vi.spyOn(current.client.channels, 'fetch').mockResolvedValue({ isSendable: () => true, send } as never);
    expect(current.advanceSteerEpoch(channelId)).toBe(1);

    const delivering = current.deliver(channelId, 9, text, 0, vi.fn(), undefined, telemeter as unknown as Telemeter, {
      epoch: 1,
      keyPrefix: 'discord:deliver:9:disco',
    });
    await startedP;
    expect(current.advanceSteerEpoch(channelId)).toBe(2);
    release();
    await delivering;

    expect(send).toHaveBeenCalledTimes(1);
    expect(telemeter.clear).not.toHaveBeenCalled();
    expect(current.steer.get(channelId, 'discord:deliver:9:disco:0')?.state).toEqual({
      kind: 'Done',
      messageId: '111111111111111111',
    });
    expect(current.steer.get(channelId, 'discord:deliver:9:disco:1')?.state).toEqual({
      kind: 'Cancelled',
      interruptedByEpoch: 2,
    });
    expect(current.steer.get(channelId, `discord:deliver:9:disco:${parts.length - 1}`)?.state.kind).toBe('Cancelled');
  });

  it('clears the telemeter when an interrupt cancels chunk 0 before it is sent', async () => {
    const current = bot();
    current.advanceSteerEpoch(channelId, 2);
    const send = vi.fn(async () => ({ id: '111111111111111111' }));
    const telemeter = { clear: vi.fn(async () => {}), replace: vi.fn(async () => false) };
    vi.spyOn(current.client.channels, 'fetch').mockResolvedValue({ isSendable: () => true, send } as never);

    await current.deliver(channelId, 3, longText(), 0, vi.fn(), undefined, telemeter as unknown as Telemeter, {
      epoch: 1,
      keyPrefix: 'discord:deliver:3:disco',
    });

    expect(send).not.toHaveBeenCalled();
    expect(telemeter.clear).toHaveBeenCalledOnce();
    expect(telemeter.replace).not.toHaveBeenCalled();
    expect(current.steer.get(channelId, 'discord:deliver:3:disco:0')?.state).toEqual({
      kind: 'Cancelled',
      interruptedByEpoch: 2,
    });
  });
});

describe('BotClient outbound chunk payloads', () => {
  let client: BotClient | undefined;

  afterEach(async () => {
    if (client) await client.destroy();
    client = undefined;
    vi.restoreAllMocks();
  });

  it('keeps persona webhook delivery payloads unchanged', async () => {
    client = new BotClient({ name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] }, () => {});
    const fresh = { channelId: 'target-channel', send: vi.fn().mockResolvedValue(undefined) };
    const parent = {
      id: 'target-channel',
      isThread: () => false,
      fetchWebhooks: vi.fn().mockResolvedValue({ find: () => undefined }),
      createWebhook: vi.fn().mockResolvedValue(fresh),
    };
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

    expect(fresh.send).toHaveBeenCalledWith({
      content: 'A plan.',
      username: 'Planner',
      avatarURL: undefined,
      allowedMentions: { parse: [] },
    });
  });

  it('keeps notify and file-notification payloads unchanged', async () => {
    client = new BotClient({ name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] }, () => {});
    const send = vi.fn(async () => ({ id: '111111111111111111' }));
    vi.spyOn(client.client.channels, 'fetch').mockResolvedValue({ isSendable: () => true, send } as never);
    const file = { attachment: Buffer.from('report'), name: 'research-report.md' };

    await client.notify('channel-1', '@everyone');
    await client.notifyFile('channel-1', '**Research (hook):** topic', file);

    expect(send).toHaveBeenNthCalledWith(1, { content: '@everyone', allowedMentions: { parse: [] } });
    expect(send).toHaveBeenNthCalledWith(2, {
      content: '**Research (hook):** topic',
      files: [file],
      allowedMentions: { parse: [] },
    });
  });
});

describe('BotClient STEER/0 directives', () => {
  let client: BotClient | undefined;

  afterEach(async () => {
    if (client) await client.destroy();
    client = undefined;
    vi.restoreAllMocks();
  });

  function sendable(send: ReturnType<typeof vi.fn>) {
    return {
      guildId,
      isSendable: () => true,
      isTextBased: () => true,
      messages: { fetch: vi.fn() },
      send,
    };
  }

  it('deduplicates a retried directive key and records Done(message.id)', async () => {
    client = new BotClient({ name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] }, () => {});
    const send = vi.fn(async () => ({ id: '111111111111111111' }));
    vi.spyOn(client.client.guilds, 'fetch').mockResolvedValue({
      channels: { fetch: vi.fn(async () => sendable(send)) },
    } as never);
    const directive = { op: 'send' as const, channelId, content: 'hello' };
    const steer = { turnId, turnScope: channelId, epoch: 1, parentMessageId: 'parent-9', index: 0 };

    const first = await client.execute(guildId, userId, directive, steer);
    const second = await client.execute(guildId, userId, directive, steer);

    expect(send).toHaveBeenCalledTimes(1);
    expect(first).toBe(`Sent message 111111111111111111 in <#${channelId}>`);
    expect(second).toBe(first);
    expect(client.steer.get(channelId, `discord:directive:${turnId}:0:0`)?.state).toEqual({
      kind: 'Done',
      messageId: '111111111111111111',
    });
    expect(client.steer.get(channelId, `discord:directive:${turnId}:0:0`)?.parent).toBe('parent-9');
  });

  it('marks an unsendable directive channel Dead and does not send', async () => {
    client = new BotClient({ name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] }, () => {});
    const send = vi.fn();
    vi.spyOn(client.client.guilds, 'fetch').mockResolvedValue({
      channels: {
        fetch: vi.fn(async () => ({ ...sendable(send), isSendable: () => false })),
      },
    } as never);

    await expect(
      client.execute(guildId, userId, { op: 'send', channelId, content: 'hello' }, { turnId, index: 2, epoch: 1 }),
    ).rejects.toThrow('channel is not sendable');
    expect(send).not.toHaveBeenCalled();
    expect(client.steer.get(channelId, `discord:directive:${turnId}:2:0`)?.state).toEqual({
      kind: 'Dead',
      reason: 'channel is not sendable',
    });
  });

  it('halts unsent tail send directives when the turn scope epoch advances mid-batch', async () => {
    client = new BotClient({ name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] }, () => {});
    const contents: string[] = [];
    const send = vi.fn(async (payload: { content: string }) => {
      contents.push(payload.content);
      if (contents.length === 1) client!.advanceSteerEpoch(channelId);
      return { id: contents.length === 1 ? '111111111111111111' : '222222222222222222' };
    });
    vi.spyOn(client, 'verifyRequester').mockResolvedValue(true);
    vi.spyOn(client, 'verifyChannel').mockResolvedValue(true);
    vi.spyOn(client, 'hasPermission').mockResolvedValue(true);
    vi.spyOn(client, 'sendPermission').mockResolvedValue('SendMessages');
    vi.spyOn(client.client.guilds, 'fetch').mockResolvedValue({
      channels: { fetch: vi.fn(async () => sendable(send)) },
    } as never);
    expect(client.advanceSteerEpoch(channelId)).toBe(1);
    const directives = [
      { op: 'send' as const, channelId, content: 'one' },
      { op: 'send' as const, channelId, content: 'two' },
      { op: 'send' as const, channelId, content: 'three' },
    ];

    const outputs = await executeDiscordDirectives(client, directives, {
      guildId,
      userId,
      channelId,
      turnId,
      steerEpoch: 1,
      messageId: 'parent-1',
    });

    expect(contents).toEqual(['one']);
    expect(outputs).toEqual([`Sent message 111111111111111111 in <#${channelId}>`]);
    expect(client.steer.get(channelId, `discord:directive:${turnId}:0:0`)?.state).toEqual({
      kind: 'Done',
      messageId: '111111111111111111',
    });
    expect(client.steer.get(channelId, `discord:directive:${turnId}:1:0`)?.state).toEqual({
      kind: 'Cancelled',
      interruptedByEpoch: 2,
    });
    expect(client.steer.get(channelId, `discord:directive:${turnId}:2:0`)).toBeUndefined();

    contents.length = 0;
    const retried = await executeDiscordDirectives(client, directives, {
      guildId,
      userId,
      channelId,
      turnId,
      steerEpoch: 1,
    });
    expect(contents).toEqual([]);
    expect(retried).toEqual([`Sent message 111111111111111111 in <#${channelId}>`]);
  });
});

describe('BotClient STEER/0 outbound chunk wiring', () => {
  let client: BotClient | undefined;

  afterEach(async () => {
    if (client) await client.destroy();
    client = undefined;
    vi.restoreAllMocks();
  });

  function bot(): BotClient {
    client = new BotClient({ name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] }, () => {});
    return client;
  }

  function internals(current: BotClient) {
    return current as unknown as {
      drainChunkSequence: (
        scope: string,
        parts: readonly string[],
        sendPart: (part: string, index: number) => Promise<unknown>,
        opts?: {
          epoch?: number;
          parentMessageId?: string | null;
          keyPrefix?: string;
          turnScope?: string;
        },
      ) => Promise<void>;
      drainInteractionChunks: (
        interaction: ChatInputCommandInteraction,
        parts: readonly string[],
        opts?: {
          epoch?: number;
          parentMessageId?: string | null;
          keyPrefix?: string;
          turnScope?: string;
          ephemeralFollowUp?: boolean;
          files?: { attachment: Buffer; name: string }[];
        },
      ) => Promise<void>;
      handleNaturalLinearWrite: (message: unknown, request: string) => Promise<void>;
      handleIssueCommand: (interaction: ChatInputCommandInteraction) => Promise<void>;
      handleResearchCommand: (interaction: ChatInputCommandInteraction) => Promise<void>;
      linear: {
        client: { createIssue: () => Promise<unknown>; comment: () => Promise<unknown> };
        teamKey: string | null;
        ops?: {
          view?: (identifier: string) => Promise<unknown>;
          update?: (actor: unknown, issue: string, changes: unknown) => Promise<unknown>;
        };
        plan?: (request: string, context: { today: string; requester: string }, validationText: string) => Promise<unknown>;
      };
      research: (subject: string, options?: { depth?: string }) => Promise<{ text: string }>;
    };
  }

  function snowflake(n: number): string {
    return String(111111111111111111n + BigInt(n));
  }

  function expectDoneChain(
    current: BotClient,
    scope: string,
    prefix: string,
    messageIds: readonly string[],
    parent0: string | null,
  ) {
    messageIds.forEach((messageId, index) => {
      const record = current.steer.get(scope, `${prefix}:${index}`);
      expect(record?.state).toEqual({ kind: 'Done', messageId });
      expect(record?.parent).toBe(index === 0 ? parent0 : `${prefix}:${index - 1}`);
    });
  }

  it('records Done receipts and causal parents for interaction, linear, thread, and channel sends', async () => {
    const current = bot();
    const api = internals(current);
    const interactionIds = [snowflake(0), snowflake(1), snowflake(2)];
    let interactionSent = 0;
    const editReply = vi.fn(async () => ({ id: interactionIds[interactionSent++]! }));
    const followUp = vi.fn(async () => ({ id: interactionIds[interactionSent++]! }));
    await api.drainInteractionChunks(
      { channelId, editReply, followUp } as unknown as ChatInputCommandInteraction,
      ['one', 'two', 'three'],
      { keyPrefix: 'issue:chunks', parentMessageId: 'parent-issue' },
    );
    expect(editReply).toHaveBeenCalledWith({ content: 'one', allowedMentions: { parse: [] } });
    expect(followUp).toHaveBeenNthCalledWith(1, { content: 'two', allowedMentions: { parse: [] } });
    expect(followUp).toHaveBeenNthCalledWith(2, { content: 'three', allowedMentions: { parse: [] } });
    expectDoneChain(current, channelId, 'issue:chunks', interactionIds, 'parent-issue');

    const summary = 'y'.repeat(4500);
    const line = formatWriteResult({
      identifier: 'WET-1',
      url: 'https://linear.app/issue/WET-1',
      summary: [summary],
    });
    const linearParts = chunk(line);
    expect(linearParts.length).toBeGreaterThanOrEqual(3);
    const linearIds = linearParts.map((_, index) => snowflake(10 + index));
    let linearTail = 0;
    const status = {
      edit: vi.fn(async () => ({ id: linearIds[0]! })),
    };
    const replies: string[] = [];
    const message = {
      id: '666666666666666666',
      channelId,
      content: 'update WET-1',
      author: { id: 'steer-writer', username: 'ada', globalName: 'Ada' },
      member: { displayName: 'Ada' },
      mentions: {},
      reply: vi.fn(async (payload: { content: string }) => {
        replies.push(payload.content);
        if (payload.content === 'Updating Linear\u2026') return status;
        linearTail += 1;
        return { id: linearIds[linearTail]! };
      }),
    };
    api.linear = {
      client: { createIssue: async () => ({}), comment: async () => ({}) },
      teamKey: 'WET',
      ops: {
        update: async () => ({
          identifier: 'WET-1',
          url: 'https://linear.app/issue/WET-1',
          summary: [summary],
        }),
      },
      plan: async () => [{ op: 'update', issue: 'WET-1', changes: { state: 'Done' } }],
    };
    await api.handleNaturalLinearWrite(message, 'update WET-1');
    expect(replies[0]).toBe('Updating Linear\u2026');
    expect(replies.slice(1)).toEqual(linearParts.slice(1));
    expect(status.edit).toHaveBeenCalledWith({ content: linearParts[0], allowedMentions: { parse: [] } });
    expectDoneChain(current, channelId, `discord:chunk:${channelId}:1`, linearIds, message.id);

    const threadId = '12345678901234570';
    const threadIds = [snowflake(20), snowflake(21)];
    const threadSent: string[] = [];
    const thread = {
      id: threadId,
      send: vi.fn(async (payload: { content: string; allowedMentions: { parse: [] } }) => {
        threadSent.push(payload.content);
        return { id: threadIds[threadSent.length - 1]! };
      }),
    };
    await api.drainChunkSequence(
      thread.id,
      ['alpha', 'beta'],
      (part) => thread.send({ content: part, allowedMentions: { parse: [] } }),
      { keyPrefix: 'thread:report', parentMessageId: 'parent-thread', turnScope: channelId },
    );
    expect(thread.send.mock.calls.map((call) => call[0])).toEqual([
      { content: 'alpha', allowedMentions: { parse: [] } },
      { content: 'beta', allowedMentions: { parse: [] } },
    ]);
    expectDoneChain(current, threadId, 'thread:report', threadIds, 'parent-thread');
    expect(current.steer.get(threadId, 'thread:report:0')?.turnScope).toBe(channelId);

    const channelSent: string[] = [];
    await api.drainChunkSequence(
      channelId,
      ['c0', 'c1'],
      async (part) => {
        channelSent.push(part);
        return {};
      },
      { keyPrefix: 'channel:send', parentMessageId: null },
    );
    expect(channelSent).toEqual(['c0', 'c1']);
    expect(current.steer.get(channelId, 'channel:send:0')?.state).toEqual({
      kind: 'Done',
      messageId: 'chunk:channel:send:0',
    });
    expect(current.steer.get(channelId, 'channel:send:1')?.parent).toBe('channel:send:0');
    expect(current.steer.get(channelId, 'channel:send:1')?.state).toEqual({
      kind: 'Done',
      messageId: 'chunk:channel:send:1',
    });
  });

  it('records /issue and research-thread chunk receipts from the command handlers', async () => {
    const current = bot();
    const api = internals(current);
    const description = 'd'.repeat(5000);
    const view = {
      identifier: 'WET-9',
      title: 'Lattice',
      url: 'https://linear.app/issue/WET-9',
      description,
      state: 'Todo',
      assignee: null,
      priority: 'None',
      labels: [],
      project: null,
      cycle: null,
      dueDate: null,
      estimate: null,
      parent: null,
      archived: false,
      children: [],
      comments: [],
      attachments: [],
    };
    const issueParts = chunk(formatIssue(view));
    expect(issueParts.length).toBeGreaterThanOrEqual(3);
    const issueIds = issueParts.map((_, index) => snowflake(30 + index));
    let issueSent = 0;
    const editReply = vi.fn(async () => ({ id: issueIds[issueSent++]! }));
    const followUp = vi.fn(async () => ({ id: issueIds[issueSent++]! }));
    api.linear = {
      client: { createIssue: async () => ({}), comment: async () => ({}) },
      teamKey: 'WET',
      ops: { view: async () => view },
    };
    await api.handleIssueCommand({
      channelId,
      user: { id: userId, username: 'ada', globalName: 'Ada' },
      options: {
        getSubcommand: () => 'view',
        getString: (name: string) => (name === 'issue' ? 'WET-9' : null),
      },
      deferReply: vi.fn(async () => {}),
      editReply,
      followUp,
    } as unknown as ChatInputCommandInteraction);
    expect(editReply).toHaveBeenCalledWith({ content: issueParts[0], allowedMentions: { parse: [] } });
    expect(followUp).toHaveBeenCalledTimes(issueParts.length - 1);
    expectDoneChain(current, channelId, `discord:chunk:${channelId}:1`, issueIds, null);

    const report = 'r'.repeat(4500);
    const reportParts = chunk(report, 2000);
    expect(reportParts.length).toBeGreaterThanOrEqual(3);
    const threadId = '12345678901234570';
    const threadIds = reportParts.map((_, index) => snowflake(40 + index));
    const threadContents: string[] = [];
    const thread = {
      id: threadId,
      send: vi.fn(async (payload: { content?: string }) => {
        if (!payload.content) return { id: snowflake(99) };
        threadContents.push(payload.content);
        return { id: threadIds[threadContents.length - 1]! };
      }),
    };
    api.research = async () => ({ text: report });
    await api.handleResearchCommand({
      channelId,
      guildId,
      user: { id: userId, username: 'ada', globalName: 'Ada' },
      options: { getString: (name: string) => (name === 'subject' ? 'topic' : null) },
      deferReply: vi.fn(async () => {}),
      editReply: vi.fn(async () => ({})),
      followUp: vi.fn(async () => ({})),
      fetchReply: vi.fn(async () => ({
        startThread: vi.fn(async () => thread),
      })),
      channel: { isTextBased: () => true, isThread: () => false },
      appPermissions: { has: () => true },
    } as unknown as ChatInputCommandInteraction);
    expect(threadContents).toEqual(reportParts);
    expectDoneChain(current, threadId, `discord:chunk:${threadId}:2`, threadIds, null);
  });

  it('cancels unsent tail chunks when a higher epoch arrives during chunk 0', async () => {
    const current = bot();
    const api = internals(current);
    const sent: string[] = [];
    const editReply = vi.fn(async (payload: { content: string }) => {
      sent.push(payload.content);
      current.advanceSteerEpoch(channelId);
      return { id: snowflake(0) };
    });
    const followUp = vi.fn(async (payload: { content: string }) => {
      sent.push(payload.content);
      return { id: snowflake(1) };
    });
    await api.drainInteractionChunks(
      { channelId, editReply, followUp } as unknown as ChatInputCommandInteraction,
      ['a', 'b', 'c'],
      { keyPrefix: 'interrupt' },
    );
    expect(sent).toEqual(['a']);
    expect(followUp).not.toHaveBeenCalled();
    expect(current.steer.get(channelId, 'interrupt:0')?.state).toEqual({
      kind: 'Done',
      messageId: snowflake(0),
    });
    expect(current.steer.get(channelId, 'interrupt:1')?.state).toEqual({
      kind: 'Cancelled',
      interruptedByEpoch: 1,
    });
    expect(current.steer.get(channelId, 'interrupt:2')?.state).toEqual({
      kind: 'Cancelled',
      interruptedByEpoch: 1,
    });

    const summary = 'z'.repeat(4500);
    const line = formatWriteResult({
      identifier: 'WET-2',
      url: 'https://linear.app/issue/WET-2',
      summary: [summary],
    });
    const parts = chunk(line);
    expect(parts.length).toBeGreaterThanOrEqual(3);
    const replies: string[] = [];
    const status = {
      edit: vi.fn(async () => {
        current.advanceSteerEpoch(channelId);
        return { id: snowflake(3) };
      }),
    };
    api.linear = {
      client: { createIssue: async () => ({}), comment: async () => ({}) },
      teamKey: 'WET',
      ops: {
        update: async () => ({
          identifier: 'WET-2',
          url: 'https://linear.app/issue/WET-2',
          summary: [summary],
        }),
      },
      plan: async () => [{ op: 'update', issue: 'WET-2', changes: { state: 'Done' } }],
    };
    await api.handleNaturalLinearWrite(
      {
        id: '777777777777777777',
        channelId,
        content: 'update WET-2',
        author: { id: 'steer-interrupt', username: 'ada', globalName: 'Ada' },
        member: { displayName: 'Ada' },
        mentions: {},
        reply: vi.fn(async (payload: { content: string }) => {
          replies.push(payload.content);
          return status;
        }),
      },
      'update WET-2',
    );
    expect(replies).toEqual(['Updating Linear\u2026']);
    expect(status.edit).toHaveBeenCalledOnce();
    const prefix = `discord:chunk:${channelId}:1`;
    expect(current.steer.get(channelId, `${prefix}:0`)?.state).toEqual({
      kind: 'Done',
      messageId: snowflake(3),
    });
    expect(current.steer.get(channelId, `${prefix}:1`)?.state.kind).toBe('Cancelled');
    expect(current.steer.get(channelId, `${prefix}:${parts.length - 1}`)?.state.kind).toBe('Cancelled');
  });

  it('keeps chunk-0 attachments and ephemeral follow-up flags', async () => {
    const current = bot();
    const file = { attachment: Buffer.from('# ctx'), name: 'context.md' };
    const editReply = vi.fn(async (_payload: { content: string; files?: unknown; flags?: number }) => ({
      id: snowflake(0),
    }));
    const followUp = vi.fn(async (_payload: { content: string; files?: unknown; flags?: number }) => ({
      id: snowflake(1),
    }));
    await internals(current).drainInteractionChunks(
      { channelId, editReply, followUp } as unknown as ChatInputCommandInteraction,
      ['head', 'tail'],
      { keyPrefix: 'attach', ephemeralFollowUp: true, files: [file] },
    );
    expect(editReply).toHaveBeenCalledWith({
      content: 'head',
      allowedMentions: { parse: [] },
      files: [file],
    });
    expect(followUp).toHaveBeenCalledWith({
      content: 'tail',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
    expect(editReply.mock.calls[0]?.[0]).not.toHaveProperty('flags');
    expect(followUp.mock.calls[0]?.[0]).not.toHaveProperty('files');
    expect(current.steer.get(channelId, 'attach:0')?.state).toEqual({ kind: 'Done', messageId: snowflake(0) });
    expect(current.steer.get(channelId, 'attach:1')?.state).toEqual({ kind: 'Done', messageId: snowflake(1) });
  });
});
