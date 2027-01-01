import { describe, expect, it, vi } from 'vitest';
import {
  executeDiscordDirectives,
  type DiscordBridge,
  type DiscordDirective,
} from './discord-directives.js';
import { STEER_HALTED } from './steer.js';

const guildId = '12345678901234567';
const userId = '12345678901234568';
const channelId = '12345678901234569';
const messageId = '12345678901234570';

function fakeBridge(overrides: Partial<DiscordBridge> = {}): DiscordBridge {
  return {
    verifyRequester: vi.fn(async () => true),
    verifyChannel: vi.fn(async () => true),
    hasPermission: vi.fn(async () => true),
    sendPermission: vi.fn(async () => 'SendMessages' as const),
    channelManagePermission: vi.fn(async () => 'ManageChannels' as const),
    isPublicChannel: vi.fn(async () => true),
    isBotMessage: vi.fn(async () => false),
    canManageRole: vi.fn(async () => true),
    canCreateRole: vi.fn(async () => true),
    canManageMember: vi.fn(async () => true),
    execute: vi.fn(async (_guild, _user, directive) => `ok:${directive.op}`),
    ...overrides,
  };
}

describe('executeDiscordDirectives STEER/0', () => {
  it('passes turn scope, epoch, parent, and index to bridge.execute', async () => {
    const bridge = fakeBridge();
    await executeDiscordDirectives(
      bridge,
      [{ op: 'send', channelId, content: 'hello' }],
      { guildId, userId, channelId, messageId, turnId: 'turn-1', steerEpoch: 4 },
    );
    expect(bridge.execute).toHaveBeenCalledWith(guildId, userId, { op: 'send', channelId, content: 'hello' }, {
      turnId: 'turn-1',
      turnScope: channelId,
      epoch: 4,
      parentMessageId: messageId,
      index: 0,
    });
  });

  it('halts later send directives on an empty marker and still runs unrelated ops', async () => {
    const execute = vi.fn<DiscordBridge['execute']>(async (_guild, _user, directive) => {
      if (directive.op === 'send') return '';
      return `ok:${directive.op}`;
    });
    const bridge = fakeBridge({ execute });
    const directives: DiscordDirective[] = [
      { op: 'send', channelId, content: 'one' },
      { op: 'send', channelId, content: 'two' },
      { op: 'list-roles' },
    ];
    await expect(
      executeDiscordDirectives(bridge, directives, { guildId, userId, channelId, turnId: 'turn-1', steerEpoch: 1 }),
    ).resolves.toEqual(['ok:list-roles']);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls[1]?.[2]).toEqual({ op: 'list-roles' });
  });

  it('treats SteerHalted like an empty send marker and does not format it as an error', async () => {
    const execute = vi.fn<DiscordBridge['execute']>(async (_guild, _user, directive) => {
      if (directive.op === 'send' && directive.content === 'one') return STEER_HALTED;
      return `ok:${directive.op}`;
    });
    const bridge = fakeBridge({ execute });
    await expect(
      executeDiscordDirectives(
        bridge,
        [
          { op: 'send', channelId, content: 'one' },
          { op: 'send', channelId, content: 'two' },
          { op: 'member', userId },
        ],
        { guildId, userId, channelId, turnId: 'turn-2', steerEpoch: 2 },
      ),
    ).resolves.toEqual(['ok:member']);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('does not halt the batch when a send throws', async () => {
    const execute = vi
      .fn<DiscordBridge['execute']>()
      .mockRejectedValueOnce(new Error('Discord unavailable'))
      .mockResolvedValueOnce('ok:send');
    const bridge = fakeBridge({ execute });
    await expect(
      executeDiscordDirectives(
        bridge,
        [
          { op: 'send', channelId, content: 'one' },
          { op: 'send', channelId, content: 'two' },
        ],
        { guildId, userId, channelId, turnId: 'turn-3', steerEpoch: 1 },
      ),
    ).resolves.toEqual(['Discord error: Discord unavailable', 'ok:send']);
  });
});
