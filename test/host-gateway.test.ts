import { MessageFlags, type ButtonInteraction, type ChatInputCommandInteraction } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import { BotClient } from '../src/discord/gateway.js';
import type { HostAssertion, HostResult, HostRunner } from '../src/host/client.js';
import { HostError, HostService, type HostRecord } from '../src/host/service.js';

const USER = '100000000000000001';
const BOT = '200000000000000002';
const KEY = 'TEST_API_KEY';
const ASSERTION: HostAssertion = {
  credentialId: 'credential',
  authenticatorData: 'auth-data',
  clientDataJSON: 'client-data',
  signature: 'signature',
};

function gateway(host: HostService) {
  const bot = new BotClient({ name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] }, () => {});
  (bot as unknown as { host: HostService | null }).host = host;
  return bot as unknown as {
    client: {
      user: { id: string } | null;
      channels: {
        fetch: (channelId: string) => Promise<{
          isSendable: () => boolean;
          isDMBased: () => boolean;
          send: (payload: Record<string, unknown>) => Promise<{ id: string }>;
          messages: {
            fetch: (
              messageId: string,
            ) => Promise<{ author: { id: string }; edit: (payload: Record<string, unknown>) => Promise<void> }>;
          };
        }>;
      };
    };
    requestHost(channelId: string, command: string, keys: string[]): Promise<HostRecord>;
    editHostRequest(record: HostRecord): Promise<boolean>;
    handleHostButton(interaction: ButtonInteraction): Promise<void>;
    handleChatInput(interaction: ChatInputCommandInteraction): Promise<void>;
  };
}

function click(customId: string, userId = USER, guildId: string | null = '1') {
  const interaction = {
    customId,
    user: { id: userId },
    guildId,
    reply: vi.fn(async (_payload: Record<string, unknown>) => {}),
    update: vi.fn(async (_payload: Record<string, unknown>) => {}),
  };
  return { interaction, as: interaction as unknown as ButtonInteraction };
}

function slash(
  subcommand: 'run' | 'status',
  values: Record<string, string | null>,
  userId = USER,
  guildId: string | null = '1',
  channelId = '42',
) {
  const interaction = {
    commandName: 'host',
    user: { id: userId },
    guildId,
    channelId,
    options: {
      getSubcommand: () => subcommand,
      getString: (name: string) => values[name] ?? null,
    },
    reply: vi.fn(async (_payload: Record<string, unknown>) => {}),
    deferReply: vi.fn(async (_payload: Record<string, unknown>) => {}),
    editReply: vi.fn(async (_payload: Record<string, unknown>) => {}),
  };
  return { interaction, as: interaction as unknown as ChatInputCommandInteraction };
}

function sendableChannel(client: ReturnType<typeof gateway>, send: (payload: Record<string, unknown>) => Promise<{ id: string }>) {
  client.client = {
    user: { id: BOT },
    channels: {
      fetch: async () => ({
        isSendable: () => true,
        isDMBased: () => false,
        send,
        messages: { fetch: async () => ({ author: { id: BOT }, edit: async () => {} }) },
      }),
    },
  };
}

function messageClient(
  client: ReturnType<typeof gateway>,
  authorId: string,
  edit: (payload: Record<string, unknown>) => Promise<void>,
) {
  const fetchMessage = vi.fn(async () => ({ author: { id: authorId }, edit }));
  client.client = {
    user: { id: BOT },
    channels: {
      fetch: async () => ({
        isSendable: () => true,
        isDMBased: () => false,
        send: async () => ({ id: 'unused' }),
        messages: { fetch: fetchMessage },
      }),
    },
  };
  return fetchMessage;
}

function completedRequest(host: HostService): HostRecord {
  const request = host.request('echo done', [], BOT, '42');
  request.messageId = 'message-1';
  request.status = 'done';
  request.result = { code: 0, signal: null, timedOut: false, truncated: false, output: 'done' };
  return request;
}

function fakeRunner(runResult: HostResult): HostRunner {
  return {
    status: vi.fn(async () => ['credential-id']),
    run: vi.fn(async () => runResult),
    enroll: vi.fn(async () => ['credential-id']),
  } as unknown as HostRunner;
}

describe('host command passkey cards', () => {
  it('posts a passkey URL and deny/setup buttons, then edits the card with bounded output', async () => {
    const runner = fakeRunner({
        code: 3,
        signal: null,
        timedOut: false,
        truncated: false,
        output: 'tail ```' + 'x'.repeat(5000),
      });
    let client: ReturnType<typeof gateway> | undefined;
    const host = new HostService([USER], {
      getEnv: (name) => (name === KEY ? 'private-value' : undefined),
      runner,
      origin: 'https://apps.test',
      log: () => {},
      onFinished: async (record) => {
        await client?.editHostRequest(record);
      },
    });
    client = gateway(host);
    const send = vi.fn(async (_payload: Record<string, unknown>) => ({ id: 'message-1' }));
    const edit = vi.fn(async (_payload: Record<string, unknown>) => {});
    const fetchMessage = vi.fn(async () => ({ author: { id: BOT }, edit }));
    client.client = {
      user: { id: BOT },
      channels: {
        fetch: async () => ({
          isSendable: () => true,
          isDMBased: () => false,
          send,
          messages: { fetch: fetchMessage },
        }),
      },
    };

    const request = await client.requestHost('42', 'echo ``` hello', [KEY]);
    expect(request.requestedBy).toBe(BOT);
    expect(request.channelId).toBe('42');
    expect(request.messageId).toBe('message-1');
    const card = send.mock.calls[0]![0];
    const cardContent = String(card.content);
    expect(cardContent).toContain('runs as root');
    expect(cardContent).toContain('echo ``\u200b` hello');
    expect(cardContent).toContain(`Keys: ${KEY}`);
    expect(cardContent).toContain(`Approve with your passkey: https://apps.test/host/${request.id}`);
    expect(cardContent.length).toBeLessThanOrEqual(2000);
    expect(card.allowedMentions).toEqual({ parse: [] });
    const cardJson = JSON.stringify(card.components);
    expect(cardJson).not.toContain('host:approve:');
    expect(cardJson).not.toContain('Approve and run');
    expect(cardJson).toContain(`host:deny:${request.id}`);
    expect(cardJson).toContain(`host:enroll:${request.id}`);
    expect(cardJson).toContain('Set up passkey');
    expect(runner.run).not.toHaveBeenCalled();

    const stranger = click(`host:enroll:${request.id}`, '999');
    await client.handleHostButton(stranger.as);
    expect(stranger.interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }),
    );

    const owner = click(`host:enroll:${request.id}`);
    await client.handleHostButton(owner.as);
    const setupReply = owner.interaction.reply.mock.calls[0]![0] as { content: string; allowedMentions: { parse: [] } };
    expect(setupReply.content).toMatch(/^One-time passkey setup link \(10 min, only for you\): https:\/\/apps\.test\/host\/enroll#t=[A-Za-z0-9_-]+$/);
    expect(setupReply.allowedMentions).toEqual({ parse: [] });
    const token = setupReply.content.split('#t=')[1]!;
    expect(() => host.validateEnrollToken(token)).not.toThrow();

    await host.approveWithPasskey(request.id, ASSERTION);
    await vi.waitFor(() => expect(edit).toHaveBeenCalledOnce());
    const resultMessage = edit.mock.calls[0]![0];
    const resultContent = String(resultMessage.content);
    expect(resultContent).toContain('approved by passkey');
    expect(resultContent).toContain('exit code 3');
    expect(resultContent).toContain(`full output: \`disco host status ${request.id}\``);
    expect(resultContent.length).toBeLessThanOrEqual(2000);
    expect(resultContent.endsWith('x\n```')).toBe(true);
    expect(resultContent.split('```text\n')[1]?.slice(0, -4)).not.toContain('```');
    expect(resultMessage.allowedMentions).toEqual({ parse: [] });
    expect(fetchMessage).toHaveBeenCalledWith('message-1');
  });

  it('does not edit a host card posted by another bot', async () => {
    const host = new HostService([USER], { log: () => {} });
    const client = gateway(host);
    const edit = vi.fn(async (_payload: Record<string, unknown>) => {});
    const fetchMessage = messageClient(client, '300000000000000003', edit);
    const request = completedRequest(host);

    expect(await client.editHostRequest(request)).toBe(false);
    expect(fetchMessage).toHaveBeenCalledWith('message-1');
    expect(edit).not.toHaveBeenCalled();
  });

  it('edits a host card posted by this bot', async () => {
    const host = new HostService([USER], { log: () => {} });
    const client = gateway(host);
    const edit = vi.fn(async (_payload: Record<string, unknown>) => {});
    messageClient(client, BOT, edit);
    const request = completedRequest(host);

    expect(await client.editHostRequest(request)).toBe(true);
    expect(edit).toHaveBeenCalledWith(expect.objectContaining({ components: [] }));
  });

  it('denies a pending request and refuses host controls in DMs', async () => {
    const runner = fakeRunner({
      code: 0,
      signal: null,
      timedOut: false,
      truncated: false,
      output: '',
    });
    const host = new HostService([USER], { runner, log: () => {} });
    const request = host.request('true', [], BOT);
    const client = gateway(host);

    const denied = click(`host:deny:${request.id}`);
    await client.handleHostButton(denied.as);
    expect(denied.interaction.update).toHaveBeenCalledWith(
      expect.objectContaining({
        content: `Host command denied by <@${USER}>.`,
        components: [],
        allowedMentions: { parse: [] },
      }),
    );
    expect(runner.run).not.toHaveBeenCalled();

    const pending = host.request('true', [], BOT);
    const dm = click(`host:enroll:${pending.id}`, USER, null);
    await client.handleHostButton(dm.as);
    expect(dm.interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }),
    );
    expect(host.get(pending.id)?.status).toBe('pending');
    expect(runner.run).not.toHaveBeenCalled();
  });

  it('posts an allowed /host run card with parsed keys and replies ephemerally', async () => {
    const host = new HostService([USER], { getEnv: () => 'private-value', runner: fakeRunner({
      code: 0,
      signal: null,
      timedOut: false,
      truncated: false,
      output: '',
    }), log: () => {} });
    const client = gateway(host);
    const send = vi.fn(async () => ({ id: 'message-2' }));
    sendableChannel(client, send);
    const requestHost = vi.spyOn(client, 'requestHost');
    const interaction = slash('run', { command: 'printf host', keys: ' TEST_API_KEY, ,SECOND_TOKEN ' });

    await client.handleChatInput(interaction.as);

    expect(requestHost).toHaveBeenCalledWith('42', 'printf host', ['TEST_API_KEY', 'SECOND_TOKEN']);
    expect(send).toHaveBeenCalledOnce();
    const request = await requestHost.mock.results[0]!.value;
    expect(interaction.interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(interaction.interaction.editReply).toHaveBeenCalledWith({
      content: `Approval card posted (\`${request.id}\`). It runs only after passkey approval.`,
      allowedMentions: { parse: [] },
    });
  });

  it('refuses /host run from a non-allowlisted user without posting a request', async () => {
    const host = new HostService([USER], { log: () => {} });
    const client = gateway(host);
    const requestHost = vi.spyOn(client, 'requestHost');
    const interaction = slash('run', { command: 'id', keys: null }, '999');

    await client.handleChatInput(interaction.as);

    expect(interaction.interaction.reply).toHaveBeenCalledWith({
      content: 'You are not allowed to request host commands.',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
    expect(requestHost).not.toHaveBeenCalled();
  });

  it('shows HostError messages for /host run', async () => {
    const host = new HostService([USER], { log: () => {} });
    const client = gateway(host);
    const requestHost = vi.spyOn(client, 'requestHost').mockRejectedValue(new HostError('Key TEST_API_KEY is unavailable.', 409));
    const interaction = slash('run', { command: 'id', keys: null });

    await client.handleChatInput(interaction.as);

    expect(requestHost).toHaveBeenCalledWith('42', 'id', []);
    expect(interaction.interaction.editReply).toHaveBeenCalledWith({
      content: 'Host command refused: Key TEST_API_KEY is unavailable.',
      allowedMentions: { parse: [] },
    });
  });

  it('hides /host status requests from other channels', async () => {
    const host = new HostService([USER], { log: () => {} });
    const request = host.request('uptime', [], BOT, '42');
    const client = gateway(host);
    const interaction = slash('status', { id: request.id }, USER, '1', '43');

    await client.handleChatInput(interaction.as);

    expect(interaction.interaction.reply).toHaveBeenCalledWith({
      content: `Host request \`${request.id}\` was not found in this channel.`,
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  });

  it('returns formatted /host status in the request channel', async () => {
    const host = new HostService([USER], { log: () => {} });
    const request = host.request('uptime', [], BOT, '42');
    request.status = 'done';
    request.result = { code: 0, signal: null, timedOut: false, truncated: false, output: 'up 1 day' };
    const client = gateway(host);
    const interaction = slash('status', { id: request.id });

    await client.handleChatInput(interaction.as);

    expect(interaction.interaction.reply).toHaveBeenCalledWith({
      content: `Host command \`${request.id}\`: done (exit code 0).\n\`\`\`text\nup 1 day\n\`\`\``,
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  });
});
