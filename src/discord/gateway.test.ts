import { afterEach, describe, expect, it, vi } from 'vitest';
import { chunk } from './chunk.js';
import { executeDiscordDirectives } from './discord-directives.js';
import { BotClient } from './gateway.js';
import type { Telemeter } from './telemetry.js';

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
