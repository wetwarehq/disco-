import { isSteerHaltedOutput } from './steer.js';

export type DiscordPermission =
  | 'SendMessages'
  | 'SendMessagesInThreads'
  | 'ViewChannel'
  | 'ReadMessageHistory'
  | 'ManageMessages'
  | 'PinMessages'
  | 'AddReactions'
  | 'CreatePublicThreads'
  | 'ManageThreads'
  | 'ManageChannels'
  | 'ManageRoles'
  | 'ModerateMembers'
  | 'KickMembers'
  | 'BanMembers';

export type DiscordChannelKind = 'text' | 'voice' | 'category' | 'forum';

export type DiscordDirective =
  | { op: 'send'; channelId: string; content: string; replyTo?: string }
  | { op: 'edit'; channelId: string; messageId: string; content: string }
  | { op: 'delete'; channelId: string; messageId: string }
  | { op: 'read'; channelId: string; limit: number; before?: string; after?: string }
  | { op: 'pin' | 'unpin'; channelId: string; messageId: string }
  | { op: 'react' | 'unreact'; channelId: string; messageId: string; emoji: string }
  | { op: 'create-thread'; channelId: string; name: string; messageId?: string; autoArchiveMinutes?: number }
  | { op: 'archive-thread' | 'lock-thread'; threadId: string }
  | { op: 'list-channels' }
  | { op: 'create-channel'; name: string; type: DiscordChannelKind; parentId?: string; topic?: string }
  | { op: 'edit-channel'; channelId: string; name?: string; topic?: string; parentId?: string }
  | { op: 'delete-channel'; channelId: string }
  | { op: 'list-roles' }
  | { op: 'create-role'; name: string; color?: number; mentionable?: boolean; hoist?: boolean }
  | { op: 'edit-role'; roleId: string; name?: string; color?: number; mentionable?: boolean; hoist?: boolean }
  | { op: 'delete-role'; roleId: string }
  | { op: 'add-role' | 'remove-role'; userId: string; roleId: string }
  | { op: 'member'; userId: string }
  | { op: 'timeout'; userId: string; minutes: number; reason?: string }
  | { op: 'kick'; userId: string; reason?: string }
  | { op: 'ban'; userId: string; reason?: string; deleteMessageSeconds?: number }
  | { op: 'unban'; userId: string };

/** Optional STEER/0 metadata for one directive execution. Extra args are ignored by 3-arg bridges. */
export interface DiscordDirectiveSteer {
  turnId?: string;
  turnScope?: string;
  epoch?: number;
  parentMessageId?: string | null;
  index?: number;
  idempotencyKey?: string;
}

export interface DiscordTurnContext {
  guildId: string;
  userId: string;
  channelId?: string;
  messageId?: string;
  threadId?: string;
  turnId?: string;
  steerEpoch?: number;
}

export interface DiscordBridge {
  verifyRequester(guildId: string, userId: string): Promise<boolean>;
  verifyChannel(guildId: string, channelId: string): Promise<boolean>;
  hasPermission(
    guildId: string,
    userId: string,
    permission: DiscordPermission,
    channelId?: string,
  ): Promise<boolean>;
  sendPermission(guildId: string, channelId: string): Promise<DiscordPermission>;
  channelManagePermission(guildId: string, channelId: string): Promise<DiscordPermission>;
  isPublicChannel(guildId: string, channelId: string): Promise<boolean>;
  isBotMessage(guildId: string, channelId: string, messageId: string): Promise<boolean>;
  canManageRole(guildId: string, userId: string, roleId: string): Promise<boolean>;
  canCreateRole(guildId: string, userId: string): Promise<boolean>;
  canManageMember(guildId: string, userId: string, targetId: string): Promise<boolean>;
  execute(
    guildId: string,
    userId: string,
    directive: DiscordDirective,
    steer?: DiscordDirectiveSteer,
  ): Promise<string>;
}


export const MAX_DISCORD_DIRECTIVES = 5;
const SNOWFLAKE_RE = /^\d{17,22}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const result = value.trim();
  return result ? result : undefined;
}

function snowflake(value: unknown): string | undefined {
  const result = nonEmpty(value);
  return result && SNOWFLAKE_RE.test(result) ? result : undefined;
}

function optionalSnowflake(raw: Record<string, unknown>, key: string): string | undefined | null {
  if (raw[key] === undefined) return undefined;
  return snowflake(raw[key]) ?? null;
}

function boundedInteger(value: unknown, minimum: number, maximum: number): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= minimum && value <= maximum
    ? value
    : undefined;
}

function optionalBoolean(value: unknown): boolean | undefined | null {
  if (value === undefined) return undefined;
  return typeof value === 'boolean' ? value : null;
}

function optionalColor(value: unknown): number | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffffff) return value;
  if (typeof value === 'string' && /^#?[0-9a-f]{6}$/i.test(value)) {
    return Number.parseInt(value.replace(/^#/, ''), 16);
  }
  return null;
}

function optionalReason(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  return typeof value === 'string' && value.length <= 512 ? value : null;
}

function optionalTopic(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  return typeof value === 'string' && value.length <= 1024 ? value : null;
}

function parseDirective(raw: unknown): DiscordDirective | null {
  if (!isRecord(raw) || typeof raw.op !== 'string') return null;
  const op = raw.op.trim().toLowerCase().replace(/_/g, '-');

  if (op === 'send') {
    const channelId = snowflake(raw.channelId);
    const content = typeof raw.content === 'string' && raw.content.length > 0 && raw.content.length <= 2000
      ? raw.content
      : undefined;
    const replyTo = optionalSnowflake(raw, 'replyTo');
    if (!channelId || !content || replyTo === null) return null;
    return { op, channelId, content, ...(replyTo ? { replyTo } : {}) };
  }
  if (op === 'edit') {
    const channelId = snowflake(raw.channelId);
    const messageId = snowflake(raw.messageId);
    const content = typeof raw.content === 'string' && raw.content.length > 0 && raw.content.length <= 2000
      ? raw.content
      : undefined;
    return channelId && messageId && content ? { op, channelId, messageId, content } : null;
  }
  if (op === 'delete' || op === 'pin' || op === 'unpin') {
    const channelId = snowflake(raw.channelId);
    const messageId = snowflake(raw.messageId);
    return channelId && messageId ? { op, channelId, messageId } : null;
  }
  if (op === 'read') {
    const channelId = snowflake(raw.channelId);
    const limit = raw.limit === undefined ? 20 : boundedInteger(raw.limit, 1, 50);
    const before = optionalSnowflake(raw, 'before');
    const after = optionalSnowflake(raw, 'after');
    if (!channelId || limit === undefined || before === null || after === null || (before && after)) return null;
    return { op, channelId, limit, ...(before ? { before } : {}), ...(after ? { after } : {}) };
  }
  if (op === 'react' || op === 'unreact') {
    const channelId = snowflake(raw.channelId);
    const messageId = snowflake(raw.messageId);
    const emoji = nonEmpty(raw.emoji);
    return channelId && messageId && emoji ? { op, channelId, messageId, emoji } : null;
  }
  if (op === 'create-thread') {
    const channelId = snowflake(raw.channelId);
    const name = nonEmpty(raw.name);
    const messageId = optionalSnowflake(raw, 'messageId');
    const autoArchiveMinutes =
      raw.autoArchiveMinutes === undefined
        ? undefined
        : [60, 1440, 4320, 10080].includes(raw.autoArchiveMinutes as number)
          ? (raw.autoArchiveMinutes as number)
          : null;
    if (!channelId || !name || name.length > 100 || messageId === null || autoArchiveMinutes === null) return null;
    return { op, channelId, name, ...(messageId ? { messageId } : {}), ...(autoArchiveMinutes ? { autoArchiveMinutes } : {}) };
  }
  if (op === 'archive-thread' || op === 'lock-thread') {
    const threadId = snowflake(raw.threadId);
    return threadId ? { op, threadId } : null;
  }
  if (op === 'list-channels' || op === 'list-roles') return { op };
  if (op === 'create-channel') {
    const name = nonEmpty(raw.name);
    const type = raw.type;
    const parentId = optionalSnowflake(raw, 'parentId');
    const topic = optionalTopic(raw.topic);
    if (
      !name ||
      name.length > 100 ||
      !['text', 'voice', 'category', 'forum'].includes(String(type)) ||
      parentId === null ||
      topic === null
    ) return null;
    return {
      op,
      name,
      type: type as DiscordChannelKind,
      ...(parentId ? { parentId } : {}),
      ...(topic !== undefined ? { topic } : {}),
    };
  }
  if (op === 'edit-channel') {
    const channelId = snowflake(raw.channelId);
    const name = raw.name === undefined ? undefined : nonEmpty(raw.name);
    const parentId = optionalSnowflake(raw, 'parentId');
    const topic = optionalTopic(raw.topic);
    if (
      !channelId ||
      (raw.name !== undefined && (!name || name.length > 100)) ||
      parentId === null ||
      topic === null ||
      (name === undefined && parentId === undefined && topic === undefined)
    ) return null;
    return { op, channelId, ...(name ? { name } : {}), ...(parentId ? { parentId } : {}), ...(topic !== undefined ? { topic } : {}) };
  }
  if (op === 'delete-channel') {
    const channelId = snowflake(raw.channelId);
    return channelId ? { op, channelId } : null;
  }
  if (op === 'create-role' || op === 'edit-role') {
    const roleId = op === 'edit-role' ? snowflake(raw.roleId) : undefined;
    const name = raw.name === undefined ? undefined : nonEmpty(raw.name);
    const color = optionalColor(raw.color);
    const mentionable = optionalBoolean(raw.mentionable);
    const hoist = optionalBoolean(raw.hoist);
    if (
      (op === 'create-role' && (!name || name.length > 100)) ||
      (op === 'edit-role' && !roleId) ||
      (raw.name !== undefined && (!name || name.length > 100)) ||
      color === null ||
      mentionable === null ||
      hoist === null ||
      (op === 'edit-role' && name === undefined && color === undefined && mentionable === undefined && hoist === undefined)
    ) return null;
    const fields = {
      ...(name ? { name } : {}),
      ...(color !== undefined ? { color } : {}),
      ...(mentionable !== undefined ? { mentionable } : {}),
      ...(hoist !== undefined ? { hoist } : {}),
    };
    return op === 'create-role'
      ? { op, name: name!, ...fields }
      : { op, roleId: roleId!, ...fields };
  }
  if (op === 'delete-role') {
    const roleId = snowflake(raw.roleId);
    return roleId ? { op, roleId } : null;
  }
  if (op === 'add-role' || op === 'remove-role') {
    const userId = snowflake(raw.userId);
    const roleId = snowflake(raw.roleId);
    return userId && roleId ? { op, userId, roleId } : null;
  }
  if (op === 'member') {
    const userId = snowflake(raw.userId);
    return userId ? { op, userId } : null;
  }
  if (op === 'timeout') {
    const userId = snowflake(raw.userId);
    const minutes = boundedInteger(raw.minutes, 1, 40_320);
    const reason = optionalReason(raw.reason);
    if (!userId || minutes === undefined || reason === null) return null;
    return { op, userId, minutes, ...(reason !== undefined ? { reason } : {}) };
  }
  if (op === 'kick') {
    const userId = snowflake(raw.userId);
    const reason = optionalReason(raw.reason);
    if (!userId || reason === null) return null;
    return { op, userId, ...(reason !== undefined ? { reason } : {}) };
  }
  if (op === 'ban') {
    const userId = snowflake(raw.userId);
    const reason = optionalReason(raw.reason);
    const deleteMessageSeconds =
      raw.deleteMessageSeconds === undefined ? undefined : boundedInteger(raw.deleteMessageSeconds, 0, 604_800);
    if (!userId || reason === null || (raw.deleteMessageSeconds !== undefined && deleteMessageSeconds === undefined)) return null;
    return { op, userId, ...(reason !== undefined ? { reason } : {}), ...(deleteMessageSeconds !== undefined ? { deleteMessageSeconds } : {}) };
  }
  if (op === 'unban') {
    const userId = snowflake(raw.userId);
    return userId ? { op, userId } : null;
  }
  return null;
}

export function parseDiscordDirectives(text: string): {
  visible: string;
  directives: DiscordDirective[];
  malformed: number;
} {
  const directives: DiscordDirective[] = [];
  let matched = false;
  let malformed = 0;
  const lines = text.split(/\r?\n/);
  const kept: string[] = [];
  let outerFence: { char: '`' | '~'; length: number } | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (outerFence) {
      kept.push(line);
      if (new RegExp(`^[ \\t]{0,3}${outerFence.char}{${outerFence.length},}[ \\t]*$`).test(line)) {
        outerFence = null;
      }
      continue;
    }
    if (/^[ \t]{0,3}```discord[ \t]*$/.test(line)) {
      let closeIdx = -1;
      for (let j = i + 1; j < lines.length; j += 1) {
        if (/^[ \t]{0,3}```[ \t]*$/.test(lines[j]!)) {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx !== -1) {
        matched = true;
        try {
          const parsed: unknown = JSON.parse(lines.slice(i + 1, closeIdx).join('\n').trim());
          const items = Array.isArray(parsed)
            ? parsed
            : isRecord(parsed) && Array.isArray(parsed.ops)
              ? parsed.ops
              : [parsed];
          if (items.length === 0) malformed += 1;
          for (const item of items) {
            if (directives.length >= MAX_DISCORD_DIRECTIVES) break;
            const directive = parseDirective(item);
            if (directive) directives.push(directive);
            else malformed += 1;
          }
        } catch {
          malformed += 1;
        }
        i = closeIdx;
        continue;
      }
    }
    const fenceOpen = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceOpen) {
      const marker = fenceOpen[1]!;
      const char = marker[0] as '`' | '~';
      if (char === '~' || !line.slice(fenceOpen[0].length).includes('`')) {
        outerFence = { char, length: marker.length };
      }
    }
    kept.push(line);
  }

  if (!matched) return { visible: text, directives, malformed };
  return { visible: kept.join('\n').replace(/\n{3,}/g, '\n\n').trim(), directives, malformed };
}

export function formatDiscordTurnContext(context: {
  guildId: string;
  channelId: string;
  messageId?: string;
  threadId?: string;
}): string {
  const target = context.threadId ? `; thread <#${context.threadId}>` : '';
  const message = context.messageId ? `; message: ${context.messageId}` : '';
  return [
    '# Discord (read-write)',
    `You can operate in this guild only. Current guild: ${context.guildId}; channel: <#${context.channelId}>${message}${target}. The host executes up to ${MAX_DISCORD_DIRECTIVES} fenced \`discord\` JSON directives per turn, only when the requester has the required Discord permissions:`,
    '```discord',
    `{"op":"send","channelId":"${context.channelId}","content":"Hello"}`,
    '```',
    'Supported ops (use one JSON object per op):',
    '- `{"op":"send","channelId":"12345678901234567","content":"Hello","replyTo":"12345678901234568"}`',
    '- `{"op":"edit","channelId":"12345678901234567","messageId":"12345678901234568","content":"Updated"}` (bot messages only)',
    '- `{"op":"delete","channelId":"12345678901234567","messageId":"12345678901234568"}`',
    '- `{"op":"read","channelId":"12345678901234567","limit":20,"before":"12345678901234568"}`',
    '- `{"op":"pin","channelId":"12345678901234567","messageId":"12345678901234568"}`',
    '- `{"op":"unpin","channelId":"12345678901234567","messageId":"12345678901234568"}`',
    '- `{"op":"react","channelId":"12345678901234567","messageId":"12345678901234568","emoji":"✅"}`',
    '- `{"op":"unreact","channelId":"12345678901234567","messageId":"12345678901234568","emoji":"✅"}`',
    '- `{"op":"create-thread","channelId":"12345678901234567","name":"Discussion","messageId":"12345678901234568","autoArchiveMinutes":1440}`',
    '- `{"op":"archive-thread","threadId":"12345678901234567"}`',
    '- `{"op":"lock-thread","threadId":"12345678901234567"}`',
    '- `{"op":"list-channels"}`',
    '- `{"op":"create-channel","name":"announcements","type":"text","parentId":"12345678901234567","topic":"Updates"}`',
    '- `{"op":"edit-channel","channelId":"12345678901234567","name":"news","topic":"Latest updates","parentId":"12345678901234568"}`',
    '- `{"op":"delete-channel","channelId":"12345678901234567"}`',
    '- `{"op":"list-roles"}`',
    '- `{"op":"create-role","name":"Helper","color":"#336699","mentionable":false,"hoist":true}`',
    '- `{"op":"edit-role","roleId":"12345678901234567","name":"Senior Helper"}`',
    '- `{"op":"delete-role","roleId":"12345678901234567"}`',
    '- `{"op":"add-role","userId":"12345678901234567","roleId":"12345678901234568"}`',
    '- `{"op":"remove-role","userId":"12345678901234567","roleId":"12345678901234568"}`',
    '- `{"op":"member","userId":"12345678901234567"}`',
    '- `{"op":"timeout","userId":"12345678901234567","minutes":30,"reason":"Spam"}`',
    '- `{"op":"kick","userId":"12345678901234567","reason":"Spam"}`',
    '- `{"op":"ban","userId":"12345678901234567","reason":"Spam","deleteMessageSeconds":3600}`',
    '- `{"op":"unban","userId":"12345678901234567"}`',
  ].join('\n');
}

function permissionsFor(directive: DiscordDirective): { permission: DiscordPermission; channelId?: string }[] {
  const channelId =
    'channelId' in directive
      ? directive.channelId
      : directive.op === 'archive-thread' || directive.op === 'lock-thread'
        ? directive.threadId
        : undefined;
  if (directive.op === 'send') return [];
  if (directive.op === 'read') {
    return [
      { permission: 'ViewChannel', channelId },
      { permission: 'ReadMessageHistory', channelId },
    ];
  }
  if (directive.op === 'pin' || directive.op === 'unpin') {
    return [{ permission: 'PinMessages', channelId }];
  }
  if (directive.op === 'react' || directive.op === 'unreact') return [{ permission: 'AddReactions', channelId }];
  if (directive.op === 'create-thread') return [{ permission: 'CreatePublicThreads', channelId }];
  if (directive.op === 'archive-thread' || directive.op === 'lock-thread') return [{ permission: 'ManageThreads', channelId }];
  if (
    directive.op === 'create-channel' ||
    directive.op === 'edit-channel' ||
    directive.op === 'delete-channel'
  ) return [{ permission: 'ManageChannels' }];
  if (
    directive.op === 'create-role' ||
    directive.op === 'edit-role' ||
    directive.op === 'delete-role' ||
    directive.op === 'add-role' ||
    directive.op === 'remove-role'
  ) return [{ permission: 'ManageRoles' }];
  if (directive.op === 'timeout') return [{ permission: 'ModerateMembers' }];
  if (directive.op === 'kick') return [{ permission: 'KickMembers' }];
  if (directive.op === 'ban' || directive.op === 'unban') return [{ permission: 'BanMembers' }];
  if (directive.op === 'delete') return [];
  return [];
}

export async function executeDiscordDirectives(
  bridge: DiscordBridge,
  directives: DiscordDirective[],
  context: DiscordTurnContext,
): Promise<string[]> {
  const outputs: string[] = [];
  let sendsHalted = false;
  for (let index = 0; index < directives.length; index++) {
    const directive = directives[index]!;
    if (sendsHalted && directive.op === 'send') continue;
    try {
      if (!(await bridge.verifyRequester(context.guildId, context.userId))) {
        outputs.push('Discord denied: requester is not a member of this guild');
        continue;
      }
      const channelTargets = [
        ...('channelId' in directive ? [directive.channelId] : []),
        ...(directive.op === 'archive-thread' || directive.op === 'lock-thread' ? [directive.threadId] : []),
        ...('parentId' in directive && directive.parentId ? [directive.parentId] : []),
      ];
      let outsideGuild = false;
      for (const channelId of channelTargets) {
        if (!(await bridge.verifyChannel(context.guildId, channelId))) {
          outputs.push(`Discord denied: channel ${channelId} is not in the turn guild`);
          outsideGuild = true;
          break;
        }
      }
      if (outsideGuild) continue;
      const permissions =
        directive.op === 'send'
          ? [{ permission: await bridge.sendPermission(context.guildId, directive.channelId), channelId: directive.channelId }]
          : directive.op === 'edit-channel' || directive.op === 'delete-channel'
            ? [{
                permission: await bridge.channelManagePermission(context.guildId, directive.channelId),
                channelId: directive.channelId,
              }]
            : directive.op === 'edit'
              ? [
                  { permission: 'ViewChannel' as const, channelId: directive.channelId },
                  { permission: await bridge.sendPermission(context.guildId, directive.channelId), channelId: directive.channelId },
                ]
              : directive.op === 'delete'
                ? [{ permission: 'ViewChannel' as const, channelId: directive.channelId }, ...permissionsFor(directive)]
                : permissionsFor(directive);
      let denied = false;
      for (const required of permissions) {
        if (!(await bridge.hasPermission(context.guildId, context.userId, required.permission, required.channelId))) {
          outputs.push(
            `Discord denied: you lack ${required.permission} in ${required.channelId ? `<#${required.channelId}>` : 'this server'}`,
          );
          denied = true;
          break;
        }
      }
      if (denied) continue;
      if (
        directive.op === 'read' &&
        context.channelId &&
        directive.channelId !== context.channelId &&
        !(await bridge.isPublicChannel(context.guildId, directive.channelId))
      ) {
        outputs.push(`Discord denied: <#${directive.channelId}> is not public, so its messages can only be read from inside it`);
        continue;
      }
      if (directive.op === 'edit' && !(await bridge.isBotMessage(context.guildId, directive.channelId, directive.messageId))) {
        outputs.push(`Discord denied: only the bot's own messages can be edited in <#${directive.channelId}>`);
        continue;
      }
      if (
        directive.op === 'delete' &&
        !(await bridge.isBotMessage(context.guildId, directive.channelId, directive.messageId)) &&
        !(await bridge.hasPermission(context.guildId, context.userId, 'ManageMessages', directive.channelId))
      ) {
        outputs.push(`Discord denied: you lack ManageMessages in <#${directive.channelId}>`);
        continue;
      }
      if (directive.op === 'create-role' && !(await bridge.canCreateRole(context.guildId, context.userId))) {
        outputs.push('Discord denied: a created role must be below your highest role');
        continue;
      }
      const roleId =
        directive.op === 'edit-role' || directive.op === 'delete-role' ||
        directive.op === 'add-role' || directive.op === 'remove-role'
          ? directive.roleId
          : undefined;
      if (roleId && !(await bridge.canManageRole(context.guildId, context.userId, roleId))) {
        outputs.push(`Discord denied: role ${roleId} is at or above your highest role`);
        continue;
      }
      const targetId =
        directive.op === 'timeout' || directive.op === 'kick' || directive.op === 'ban' ||
        directive.op === 'add-role' || directive.op === 'remove-role'
          ? directive.userId
          : undefined;
      if (targetId && !(await bridge.canManageMember(context.guildId, context.userId, targetId))) {
        outputs.push(`Discord denied: target ${targetId} is protected or at or above your highest role`);
        continue;
      }
      const output = await bridge.execute(context.guildId, context.userId, directive, {
        turnId: context.turnId,
        turnScope: context.channelId,
        epoch: context.steerEpoch,
        parentMessageId: context.messageId ?? null,
        index,
      });
      if (directive.op === 'send' && isSteerHaltedOutput(output)) {
        sendsHalted = true;
        continue;
      }
      outputs.push(output);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      outputs.push(`Discord error: ${message}`);
    }
  }
  return outputs;
}
