import { XApiError, normalizeXUsername, resolveXPostId, type XClient, type XPostSummary } from './x.js';

export type XDirective =
  | { op: 'post'; text: string; replyTo?: string; quote?: string }
  | { op: 'delete'; post: string }
  | { op: 'like'; post: string }
  | { op: 'unlike'; post: string }
  | { op: 'repost'; post: string }
  | { op: 'unrepost'; post: string }
  | { op: 'bookmark'; post: string }
  | { op: 'unbookmark'; post: string }
  | { op: 'follow'; user: string }
  | { op: 'unfollow'; user: string }
  | { op: 'dm'; user: string; text: string }
  | { op: 'read'; post: string }
  | { op: 'timeline'; user?: string; limit?: number }
  | { op: 'mentions'; limit?: number }
  | { op: 'search'; query: string; limit?: number }
  | { op: 'dms'; limit?: number };

export const MAX_X_DIRECTIVES = 5;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asLimit(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 20) return undefined;
  return value;
}

function asPostRef(value: unknown): string | null {
  const s = asNonEmptyString(value);
  if (!s) return null;
  return resolveXPostId(s) ? s : null;
}

function asUserRef(value: unknown): string | null {
  const s = asNonEmptyString(value);
  if (!s) return null;
  if (/^\d{1,25}$/.test(s)) return s;
  return normalizeXUsername(s) ? s : null;
}

function parseSingleDirective(raw: unknown): XDirective | null {
  if (!isRecord(raw) || typeof raw.op !== 'string') return null;
  const op = raw.op.trim().toLowerCase();

  if (op === 'post' || op === 'tweet' || op === 'reply') {
    const text = asNonEmptyString(raw.text ?? raw.body);
    if (!text) return null;
    const rawReply = raw.replyTo ?? raw.reply_to ?? raw.inReplyTo;
    const replyTo = rawReply !== undefined ? asPostRef(rawReply) : undefined;
    if (rawReply !== undefined && !replyTo) return null;
    const rawQuote = raw.quote ?? raw.quotePost ?? raw.quote_tweet_id;
    const quote = rawQuote !== undefined ? asPostRef(rawQuote) : undefined;
    if (rawQuote !== undefined && !quote) return null;
    if (op === 'reply' && !replyTo) return null;
    return {
      op: 'post',
      text,
      ...(replyTo ? { replyTo } : {}),
      ...(quote ? { quote } : {}),
    };
  }

  if (
    op === 'delete' ||
    op === 'like' ||
    op === 'unlike' ||
    op === 'repost' ||
    op === 'unrepost' ||
    op === 'retweet' ||
    op === 'unretweet' ||
    op === 'bookmark' ||
    op === 'unbookmark' ||
    op === 'read'
  ) {
    const post = asPostRef(raw.post ?? raw.id ?? raw.url ?? raw.tweet);
    if (!post) return null;
    const normalizedOp = op === 'retweet' ? 'repost' : op === 'unretweet' ? 'unrepost' : op;
    return { op: normalizedOp, post };
  }

  if (op === 'follow' || op === 'unfollow') {
    const user = asUserRef(raw.user ?? raw.username ?? raw.handle);
    if (!user) return null;
    return { op, user };
  }

  if (op === 'dm' || op === 'send-dm' || op === 'send_dm') {
    const user = asUserRef(raw.user ?? raw.username ?? raw.handle ?? raw.to);
    const text = asNonEmptyString(raw.text ?? raw.body ?? raw.message);
    if (!user || !text) return null;
    return { op: 'dm', user, text };
  }

  if (op === 'timeline' || op === 'posts') {
    const rawUser = raw.user ?? raw.username ?? raw.handle;
    const user = rawUser !== undefined ? asUserRef(rawUser) : undefined;
    if (rawUser !== undefined && !user) return null;
    const limit = asLimit(raw.limit);
    return { op: 'timeline', ...(user ? { user } : {}), ...(limit ? { limit } : {}) };
  }

  if (op === 'mentions') {
    const limit = asLimit(raw.limit);
    return { op: 'mentions', ...(limit ? { limit } : {}) };
  }

  if (op === 'search') {
    const query = asNonEmptyString(raw.query ?? raw.q);
    if (!query) return null;
    const limit = asLimit(raw.limit);
    return { op: 'search', query, ...(limit ? { limit } : {}) };
  }

  if (op === 'dms' || op === 'list-dms' || op === 'list_dms') {
    const limit = asLimit(raw.limit);
    return { op: 'dms', ...(limit ? { limit } : {}) };
  }

  return null;
}

export function formatXTurnContext(): string {
  return [
    '# X (full read-write)',
    'X is connected on this fleet via OAuth 2.0 (full read-write, including posts, replies, quotes, delete, likes, reposts, bookmarks, follows, timeline, mentions, search, and DMs) — never say you do not have X read or write access.',
    `When the user asks you to read or write on X, end your reply with one or more fenced \`x\` JSON blocks (max ${MAX_X_DIRECTIVES} per turn) and the host will execute them on X and append the live results/links:`,
    '```x',
    '{"op":"post","text":"hello world"}',
    '```',
    'Supported ops:',
    '- `{"op":"post","text":"...","replyTo":"<optional post ID or URL>","quote":"<optional post ID or URL>"}`',
    '- `{"op":"delete","post":"<post ID or URL>"}`',
    '- `{"op":"like","post":"<post ID or URL>"}` / `{"op":"unlike","post":"<post ID or URL>"}`',
    '- `{"op":"repost","post":"<post ID or URL>"}` / `{"op":"unrepost","post":"<post ID or URL>"}`',
    '- `{"op":"bookmark","post":"<post ID or URL>"}` / `{"op":"unbookmark","post":"<post ID or URL>"}`',
    '- `{"op":"follow","user":"@handle"}` / `{"op":"unfollow","user":"@handle"}`',
    '- `{"op":"dm","user":"@handle","text":"..."}` / `{"op":"dms","limit":5}`',
    '- `{"op":"read","post":"<post ID or URL>"}` / `{"op":"timeline","user":"@optional","limit":5}`',
    '- `{"op":"mentions","limit":5}` / `{"op":"search","query":"...","limit":5}`',
  ].join('\n');
}

export function parseXDirectives(text: string): {
  visible: string;
  directives: XDirective[];
  malformed: number;
} {
  const directives: XDirective[] = [];
  let matched = false;
  let malformed = 0;
  const lines = text.split(/\r?\n/);
  const kept: string[] = [];
  let outerFence: { char: '`' | '~'; length: number } | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (outerFence) {
      kept.push(line);
      const closeMatch = new RegExp(`^[ \\t]{0,3}${outerFence.char}{${outerFence.length},}[ \\t]*$`).exec(line);
      if (closeMatch) outerFence = null;
      continue;
    }

    const xOpen = /^[ \t]{0,3}```x[ \t]*$/.exec(line);
    if (xOpen) {
      let closeIdx = -1;
      for (let j = i + 1; j < lines.length; j += 1) {
        if (/^[ \t]{0,3}```[ \t]*$/.test(lines[j]!)) {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx !== -1) {
        matched = true;
        const body = lines.slice(i + 1, closeIdx).join('\n');
        try {
          const parsed: unknown = JSON.parse(body.trim());
          const items = Array.isArray(parsed)
            ? parsed
            : isRecord(parsed) && Array.isArray(parsed.ops)
              ? parsed.ops
              : [parsed];
          if (items.length === 0) {
            malformed += 1;
          } else {
            for (const item of items) {
              if (directives.length >= MAX_X_DIRECTIVES) break;
              const directive = parseSingleDirective(item);
              if (directive) {
                directives.push(directive);
              } else {
                malformed += 1;
              }
            }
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

function formatPostLine(post: XPostSummary): string {
  const snippet = post.text.replace(/\s+/g, ' ').slice(0, 180);
  return `- **@${post.username}**: ${snippet} (<${post.url}>)`;
}

export async function executeXDirectives(
  client: XClient,
  directives: XDirective[],
  options: {
    log?: (message: string, extra: object) => void;
    signal?: AbortSignal;
  } = {},
): Promise<string[]> {
  const outputs: string[] = [];
  for (const directive of directives) {
    if (options.signal?.aborted) break;
    try {
      if (directive.op === 'post') {
        const res = await client.post(directive.text, {
          ...(directive.replyTo ? { replyTo: directive.replyTo } : {}),
          ...(directive.quote ? { quote: directive.quote } : {}),
        });
        outputs.push(`Posted on X as **@${res.username}**: <${res.url}>`);
      } else if (directive.op === 'delete') {
        const res = await client.deletePost(directive.post);
        outputs.push(res.deleted ? `Deleted X post \`${res.id}\`.` : `X post \`${res.id}\` was not deleted.`);
      } else if (directive.op === 'like') {
        const res = await client.like(directive.post);
        outputs.push(res.liked ? `Liked X post \`${res.id}\`.` : `Did not like X post \`${res.id}\`.`);
      } else if (directive.op === 'unlike') {
        const res = await client.unlike(directive.post);
        outputs.push(!res.liked ? `Unliked X post \`${res.id}\`.` : `X post \`${res.id}\` is still liked.`);
      } else if (directive.op === 'repost') {
        const res = await client.repost(directive.post);
        outputs.push(res.reposted ? `Reposted X post \`${res.id}\`.` : `Did not repost X post \`${res.id}\`.`);
      } else if (directive.op === 'unrepost') {
        const res = await client.unrepost(directive.post);
        outputs.push(!res.reposted ? `Removed repost on \`${res.id}\`.` : `X post \`${res.id}\` is still reposted.`);
      } else if (directive.op === 'bookmark') {
        const res = await client.bookmark(directive.post);
        outputs.push(res.bookmarked ? `Bookmarked X post \`${res.id}\`.` : `Did not bookmark X post \`${res.id}\`.`);
      } else if (directive.op === 'unbookmark') {
        const res = await client.unbookmark(directive.post);
        outputs.push(!res.bookmarked ? `Removed bookmark on \`${res.id}\`.` : `X post \`${res.id}\` is still bookmarked.`);
      } else if (directive.op === 'follow') {
        const res = await client.follow(directive.user);
        outputs.push(
          res.following
            ? `Followed **${res.user}**.`
            : res.pending
              ? `Follow request sent to **${res.user}**.`
              : `Did not follow **${res.user}**.`,
        );
      } else if (directive.op === 'unfollow') {
        const res = await client.unfollow(directive.user);
        outputs.push(!res.following ? `Unfollowed **${res.user}**.` : `Still following **${res.user}**.`);
      } else if (directive.op === 'dm') {
        const res = await client.sendDm(directive.user, directive.text);
        outputs.push(`Sent X DM to **${res.user}** (event \`${res.eventId}\`).`);
      } else if (directive.op === 'read') {
        const post = await client.getPost(directive.post);
        outputs.push(`**@${post.username}** (<${post.url}>)\n${post.text}`);
      } else if (directive.op === 'timeline') {
        const posts = await client.userPosts(directive.user, directive.limit);
        outputs.push(posts.length ? posts.map(formatPostLine).join('\n') : 'No recent X posts found.');
      } else if (directive.op === 'mentions') {
        const posts = await client.mentions(directive.limit);
        outputs.push(posts.length ? posts.map(formatPostLine).join('\n') : 'No recent X mentions found.');
      } else if (directive.op === 'search') {
        const posts = await client.search(directive.query, directive.limit);
        outputs.push(posts.length ? posts.map(formatPostLine).join('\n') : `No recent X posts for \`${directive.query}\`.`);
      } else {
        const dms = await client.listDms(directive.limit);
        outputs.push(
          dms.length
            ? dms.map((dm) => `- **${dm.senderUsername}**: ${dm.text.replace(/\s+/g, ' ').slice(0, 180)}`).join('\n')
            : 'No recent X DMs found.',
        );
      }
    } catch (error) {
      if (error instanceof XApiError) {
        outputs.push(`X error: ${error.message}`);
      } else {
        options.log?.('x directive failed', {
          op: directive.op,
          error: error instanceof Error ? error.message : String(error),
        });
        outputs.push('X error: request failed.');
      }
    }
  }
  return outputs;
}
