import { MessageFlags, type ButtonInteraction } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import { BotClient } from '../src/discord/gateway.js';
import type { HostAssertion, HostResult, HostRunner } from '../src/host/client.js';
import { HostService, type HostRecord } from '../src/host/service.js';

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
            fetch: (messageId: string) => Promise<{ edit: (payload: Record<string, unknown>) => Promise<void> }>;
          };
        }>;
      };
    };
    requestHost(channelId: string, command: string, keys: string[]): Promise<HostRecord>;
    editHostRequest(record: HostRecord): Promise<void>;
    handleHostButton(interaction: ButtonInteraction): Promise<void>;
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
      onFinished: (record) => client?.editHostRequest(record),
    });
    client = gateway(host);
    const send = vi.fn(async (_payload: Record<string, unknown>) => ({ id: 'message-1' }));
    const edit = vi.fn(async (_payload: Record<string, unknown>) => {});
    const fetchMessage = vi.fn(async () => ({ edit }));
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
});
