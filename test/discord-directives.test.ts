import { describe, expect, it, vi } from 'vitest';
import {
  MAX_DISCORD_DIRECTIVES,
  executeDiscordDirectives,
  formatDiscordTurnContext,
  parseDiscordDirectives,
  type DiscordBridge,
} from '../src/discord/discord-directives.js';

const guildId = '12345678901234567';
const userId = '12345678901234568';
const channelId = '12345678901234569';
const messageId = '12345678901234570';
const roleId = '12345678901234571';

function fakeBridge(overrides: Partial<DiscordBridge> = {}): DiscordBridge {
  return {
    verifyRequester: vi.fn(async () => true),
    verifyChannel: vi.fn(async () => true),
    hasPermission: vi.fn(async () => true),
    sendPermission: vi.fn(async () => 'SendMessages' as const),
    isBotMessage: vi.fn(async () => false),
    canManageRole: vi.fn(async () => true),
    canCreateRole: vi.fn(async () => true),
    canManageMember: vi.fn(async () => true),
    execute: vi.fn(async (_guild, _user, directive) => `ok:${directive.op}`),
    ...overrides,
  };
}

describe('formatDiscordTurnContext', () => {
  it('includes the turn guild and lists the supported operations', () => {
    const context = formatDiscordTurnContext({ guildId, channelId, messageId });
    expect(context).toContain(`Current guild: ${guildId}`);
    for (const op of [
      'send', 'edit', 'delete', 'read', 'pin', 'unpin', 'react', 'unreact',
      'create-thread', 'archive-thread', 'lock-thread', 'list-channels',
      'create-channel', 'edit-channel', 'delete-channel', 'list-roles',
      'create-role', 'edit-role', 'delete-role', 'add-role', 'remove-role',
      'member', 'timeout', 'kick', 'ban', 'unban',
    ]) expect(context).toContain(`"op":"${op}"`);
  });
});

describe('parseDiscordDirectives', () => {
  it('parses object, array, and ops forms while ignoring nested fenced examples', () => {
    const input = [
      'Keep this text.',
      '````markdown',
      '```discord',
      `{"op":"delete-channel","channelId":"${channelId}"}`,
      '```',
      '````',
      '```discord',
      JSON.stringify({ op: 'send', channelId, content: 'hello' }),
      '```',
      '```discord',
      JSON.stringify([
        { op: 'read', channelId, limit: 5 },
        { op: 'member', userId },
      ]),
      '```',
      '```discord',
      JSON.stringify({ ops: [{ op: 'ban', userId }] }),
      '```',
    ].join('\n');
    const parsed = parseDiscordDirectives(input);
    expect(parsed.directives).toEqual([
      { op: 'send', channelId, content: 'hello' },
      { op: 'read', channelId, limit: 5 },
      { op: 'member', userId },
      { op: 'ban', userId },
    ]);
    expect(parsed.malformed).toBe(0);
    expect(parsed.visible).toContain('delete-channel');
    expect(parsed.visible).toContain('Keep this text.');
  });

  it('caps directives and counts malformed blocks, bad snowflakes, and unknown ops', () => {
    const sends = Array.from({ length: MAX_DISCORD_DIRECTIVES + 2 }, (_, index) => ({
      op: 'send',
      channelId,
      content: `message ${index}`,
    }));
    const capped = parseDiscordDirectives(`\`\`\`discord\n${JSON.stringify(sends)}\n\`\`\``);
    expect(capped.directives).toHaveLength(MAX_DISCORD_DIRECTIVES);
    expect(capped.malformed).toBe(0);

    const parsed = parseDiscordDirectives([
      '```discord',
      JSON.stringify([
        { op: 'send', channelId: '123', content: 'bad id' },
        { op: 'unknown', channelId },
        { op: 'create-role' },
      ]),
      '```',
      '```discord',
      'not-json',
      '```',
    ].join('\n'));
    expect(parsed.directives).toHaveLength(0);
    expect(parsed.malformed).toBe(4);
  });
});

describe('executeDiscordDirectives', () => {
  it('executes a permitted operation after checking requester permission', async () => {
    const bridge = fakeBridge();
    await expect(
      executeDiscordDirectives(bridge, [{ op: 'send', channelId, content: 'hello' }], { guildId, userId }),
    ).resolves.toEqual(['ok:send']);
    expect(bridge.hasPermission).toHaveBeenCalledWith(guildId, userId, 'SendMessages', channelId);
    expect(bridge.execute).toHaveBeenCalledTimes(1);
  });

  it('denies a missing requester permission without executing the operation', async () => {
    const bridge = fakeBridge({
      hasPermission: vi.fn(async () => false),
    });
    await expect(
      executeDiscordDirectives(bridge, [{ op: 'delete-channel', channelId }], { guildId, userId }),
    ).resolves.toEqual(['Discord denied: you lack ManageChannels in this server']);
    expect(bridge.execute).not.toHaveBeenCalled();
  });

  it('denies a target channel outside the turn guild', async () => {
    const bridge = fakeBridge({ verifyChannel: vi.fn(async () => false) });
    await expect(
      executeDiscordDirectives(bridge, [{ op: 'read', channelId, limit: 10 }], { guildId, userId }),
    ).resolves.toEqual([`Discord denied: channel ${channelId} is not in the turn guild`]);
    expect(bridge.hasPermission).not.toHaveBeenCalled();
    expect(bridge.execute).not.toHaveBeenCalled();
  });

  it('rejects moderation and role targets at or above the requester hierarchy', async () => {
    const bridge = fakeBridge({
      canManageMember: vi.fn(async () => false),
      canManageRole: vi.fn(async () => false),
    });
    await expect(
      executeDiscordDirectives(
        bridge,
        [
          { op: 'ban', userId },
          { op: 'edit-role', roleId, name: 'Too high' },
        ],
        { guildId, userId: '12345678901234572' },
      ),
    ).resolves.toEqual([
      `Discord denied: target ${userId} is protected or at or above your highest role`,
      `Discord denied: role ${roleId} is at or above your highest role`,
    ]);
    expect(bridge.execute).not.toHaveBeenCalled();
  });

  it('catches errors per operation and continues with later directives', async () => {
    const execute = vi
      .fn<DiscordBridge['execute']>()
      .mockRejectedValueOnce(new Error('Discord unavailable'))
      .mockResolvedValueOnce('ok:member');
    const bridge = fakeBridge({ execute });
    await expect(
      executeDiscordDirectives(bridge, [{ op: 'list-roles' }, { op: 'member', userId }], { guildId, userId }),
    ).resolves.toEqual(['Discord error: Discord unavailable', 'ok:member']);
  });
});
