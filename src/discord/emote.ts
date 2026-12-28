import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { isPublicAddress, nodeFetchForTest } from '../tools/fetch-url.js';

export const EMOJI_NAME_RE = /^[A-Za-z0-9_]{2,32}$/;
export const MAX_EMOJI_IMAGE_BYTES = 256 * 1024;
export const MAX_EMOTE_DIRECTIVES = 5;
const MAX_REDIRECTS = 3;
const REQUEST_TIMEOUT_MS = 10_000;
const USER_AGENT = 'disco-emote/1.0 (+https://github.com/wetwarehq/disco-)';

export const ACCEPTED_EMOJI_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);

export interface GuildEmojiInfo {
  id: string;
  name: string;
  animated: boolean;
  format: string;
  url: string;
  available: boolean;
  managed: boolean;
}

export interface ReactionInfo {
  emoji: string;
  id: string | null;
  name: string | null;
  animated: boolean;
  count: number;
  me: boolean;
  users?: string[];
}

export interface EmoteDirective {
  kind: 'react' | 'unreact';
  emoji: string;
}

export type ParsedEmoji =
  | { kind: 'custom'; id: string; name: string; animated: boolean }
  | { kind: 'name'; name: string }
  | { kind: 'unicode'; emoji: string };

const CUSTOM_EMOJI_RE = /^<(a)?:([A-Za-z0-9_]{2,32}):(\d{17,22})>$/;
const COLON_NAME_RE = /^:([A-Za-z0-9_]{2,32}):$/;
const SNOWFLAKE_RE = /^\d{17,22}$/;
const EMOTE_DIRECTIVE_BLOCK = /```emote[ \t]*\n([\s\S]*?)```/g;

export function validateEmojiName(raw: string): string {
  const trimmed = raw.trim().replace(/^:+|:+$/g, '');
  if (!EMOJI_NAME_RE.test(trimmed)) {
    throw new Error('Emoji name must be 2–32 characters of letters, digits, or underscores.');
  }
  return trimmed;
}

/** Accepts a slug or a natural-language description and derives a valid emoji name from it. */
export function normalizeEmojiSlug(raw: string): { name: string; concept: string } {
  const cleaned = raw.trim().replace(/^:+|:+$/g, '').trim();
  const conceptOf = (text: string) =>
    text.replace(/[_-]+/g, ' ').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/\s+/g, ' ').trim();
  if (EMOJI_NAME_RE.test(cleaned)) return { name: cleaned, concept: conceptOf(cleaned) || cleaned };
  const words = cleaned
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['\u2019]/g, '')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
  const phrase = /\s/.test(cleaned);
  if (phrase && words.length > 1 && /^(?:a|an|the)$/i.test(words[0]!)) words.shift();
  const joined = words.join('_');
  let name = joined.slice(0, 32);
  // Prefer whole words, unless that would drop most of the name.
  if (joined.length > 32 && joined[32] !== '_') {
    const cut = name.lastIndexOf('_');
    if (cut >= 16) name = name.slice(0, cut);
  }
  name = name.replace(/_+$/, '');
  // Discord names are ASCII-only, so a description with nothing to transliterate gets a stable generated name.
  if (!words.length && /[\p{L}\p{N}\p{Extended_Pictographic}\p{Regional_Indicator}\u20e3]/u.test(cleaned)) {
    name = `emoji_${createHash('sha256').update(cleaned).digest('hex').slice(0, 8)}`;
  }
  if (!EMOJI_NAME_RE.test(name)) {
    throw new Error('Describe the emoji in words: at least 2 letters or digits are needed to name it.');
  }
  const concept = phrase ? cleaned.replace(/\s+/g, ' ') : conceptOf(cleaned);
  return { name, concept: concept.slice(0, 200) || name };
}

export function parseEmojiInput(raw: string): ParsedEmoji {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('Emoji is required.');
  const custom = CUSTOM_EMOJI_RE.exec(trimmed);
  if (custom) {
    return {
      kind: 'custom',
      animated: custom[1] === 'a',
      name: custom[2]!,
      id: custom[3]!,
    };
  }
  const colonName = COLON_NAME_RE.exec(trimmed);
  if (colonName) {
    return { kind: 'name', name: colonName[1]! };
  }
  if (SNOWFLAKE_RE.test(trimmed)) {
    return { kind: 'custom', animated: false, name: '', id: trimmed };
  }
  if (EMOJI_NAME_RE.test(trimmed)) {
    return { kind: 'name', name: trimmed };
  }
  return { kind: 'unicode', emoji: trimmed };
}

export function findGuildEmoji(raw: string, guildEmojis: readonly GuildEmojiInfo[]): GuildEmojiInfo | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed = parseEmojiInput(trimmed);
  if (parsed.kind === 'custom') {
    return guildEmojis.find((e) => e.id === parsed.id);
  }
  if (parsed.kind === 'name') {
    const exact = guildEmojis.find((e) => e.name === parsed.name);
    if (exact) return exact;
    const lower = parsed.name.toLowerCase();
    return guildEmojis.find((e) => e.name.toLowerCase() === lower);
  }
  return undefined;
}

export function resolveEmoji(
  raw: string,
  guildEmojis: readonly GuildEmojiInfo[] = [],
  opts: { allowBareId?: boolean } = {},
): { identifier: string; id?: string; display: string } {
  const parsed = parseEmojiInput(raw);
  if (parsed.kind === 'custom') {
    const match = guildEmojis.find((e) => e.id === parsed.id);
    if (match) return { identifier: match.format, id: match.id, display: match.format };
    if (!parsed.name) {
      if (opts.allowBareId) {
        return { identifier: parsed.id, id: parsed.id, display: parsed.id };
      }
      throw new Error(`Unknown server emoji ID "${parsed.id}". Provide <:name:id> or a custom emoji from this server.`);
    }
    const display = `<${parsed.animated ? 'a' : ''}:${parsed.name}:${parsed.id}>`;
    return { identifier: display, id: parsed.id, display };
  }
  if (parsed.kind === 'name') {
    const match = findGuildEmoji(parsed.name, guildEmojis);
    if (!match) {
      throw new Error(`Unknown server emoji ":${parsed.name}:". Use a Unicode emoji or an existing custom emoji.`);
    }
    return { identifier: match.format, id: match.id, display: match.format };
  }
  return { identifier: parsed.emoji, display: parsed.emoji };
}

export function parseEmoteDirectives(text: string): { visible: string; directives: EmoteDirective[] } {
  const directives: EmoteDirective[] = [];
  let matched = false;
  const visible = text.replace(EMOTE_DIRECTIVE_BLOCK, (_block, body: string) => {
    matched = true;
    for (const rawLine of body.split(/\r?\n/)) {
      if (directives.length >= MAX_EMOTE_DIRECTIVES) break;
      const line = rawLine.trim();
      if (!line) continue;
      const match = /^(react|unreact)\s+(\S+)$/i.exec(line);
      if (!match) continue;
      directives.push({
        kind: match[1]!.toLowerCase() as 'react' | 'unreact',
        emoji: match[2]!,
      });
    }
    return '';
  });
  if (!matched) return { visible: text, directives };
  return { visible: visible.replace(/\n{3,}/g, '\n\n').trim(), directives };
}

export function formatGuildEmojisContext(emojis: readonly GuildEmojiInfo[], maxCount = 60): string {
  const available = emojis.filter((e) => e.available);
  const shown = available.slice(0, maxCount);
  const lines = [
    '# Server emojis (read-write)',
    'You can use standard Unicode emojis and this server’s custom emojis in replies, and react/unreact to the triggering message by ending your reply with a fenced `emote` block (`react <emoji>` or `unreact <emoji>`, max 5 per turn).',
  ];
  if (shown.length) {
    const catalog = shown.map((e) => `:${e.name}: = ${e.format}`).join(', ');
    lines.push(`Custom server emojis (${available.length} total${available.length > shown.length ? `, showing ${shown.length}` : ''}): ${catalog}`);
  } else {
    lines.push('This server has no custom emojis yet.');
  }
  return lines.join('\n');
}

export function formatGuildEmojiTable(emojis: readonly GuildEmojiInfo[]): string {
  if (!emojis.length) return 'No custom emojis in this server.';
  const rows = [
    '| Emoji | Name | ID | Animated |',
    '| --- | --- | --- | --- |',
    ...emojis.map((e) => `| ${e.format} | \`:${e.name}:\` | \`${e.id}\` | ${e.animated ? 'yes' : 'no'} |`),
  ];
  return rows.join('\n');
}

export function formatReactionsTable(reactions: readonly ReactionInfo[]): string {
  if (!reactions.length) return 'No reactions on this message.';
  const hasUsers = reactions.some((r) => r.users && r.users.length > 0);
  const header = hasUsers
    ? ['| Emoji | Count | Bot | Users |', '| --- | --- | --- | --- |']
    : ['| Emoji | Count | Bot |', '| --- | --- | --- |'];
  const rows = reactions.map((r) => {
    const base = `| ${r.emoji} | ${r.count} | ${r.me ? 'yes' : 'no'} |`;
    if (!hasUsers) return base;
    const users = r.users?.length ? r.users.join(', ') : '-';
    return `${base} ${users} |`;
  });
  return [...header, ...rows].join('\n');
}

function validateEmojiImageUrl(raw: string | URL): URL {
  let url: URL;
  try {
    url = raw instanceof URL ? new URL(raw.href) : new URL(raw);
  } catch {
    throw new Error('Invalid image URL.');
  }
  if (url.protocol !== 'https:') throw new Error('Emoji image URL must use https.');
  const rawStr = raw instanceof URL ? raw.href : raw;
  const authority = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(rawStr)?.[1] ?? '';
  if (url.username || url.password || authority.includes('@')) throw new Error('URL userinfo is not allowed.');
  if (url.port) throw new Error('Non-default URL port is not allowed.');
  if (!url.hostname) throw new Error('URL hostname is required.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && !isPublicAddress(host)) throw new Error('URL host is not public.');
  return url;
}

export async function fetchEmojiImage(
  input: string | URL,
  fetchFn: typeof fetch = nodeFetchForTest,
): Promise<{ bytes: Buffer; contentType: string }> {
  let current = validateEmojiImageUrl(input);
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  let response: Response | undefined;
  for (let redirects = 0; ; redirects += 1) {
    response = await fetchFn(current, {
      method: 'GET',
      headers: { 'user-agent': USER_AGENT },
      redirect: 'manual',
      signal,
    });
    if (signal.aborted) throw new Error('Image download timed out.');
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (!location) throw new Error('Image redirect has no location.');
      if (redirects >= MAX_REDIRECTS) throw new Error('Too many redirects downloading emoji image.');
      current = validateEmojiImageUrl(new URL(location, current));
      continue;
    }
    break;
  }
  if (!response?.ok) {
    throw new Error(`Image download failed (HTTP ${response?.status ?? 'unknown'}).`);
  }
  const contentType = (response.headers.get('content-type') ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (!ACCEPTED_EMOJI_MIME_TYPES.has(contentType)) {
    throw new Error(`Unsupported emoji image type: ${contentType || 'unknown'} (expected png, jpeg, gif, or webp).`);
  }
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_EMOJI_IMAGE_BYTES) {
    throw new Error('Emoji image exceeds Discord’s 256 KB limit.');
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length) throw new Error('Emoji image is empty.');
  if (bytes.length > MAX_EMOJI_IMAGE_BYTES) {
    throw new Error('Emoji image exceeds Discord’s 256 KB limit.');
  }
  return { bytes, contentType };
}

export function detectEmojiImageMime(bytes: Buffer): string {
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png';
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38
  ) {
    return 'image/gif';
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return 'image/jpeg';
}

export function toEmojiDataUri(bytes: Buffer, contentType?: string): string {
  const mime = contentType && ACCEPTED_EMOJI_MIME_TYPES.has(contentType) ? contentType : detectEmojiImageMime(bytes);
  return `data:${mime};base64,${bytes.toString('base64')}`;
}
