import type { Fetch } from '../context/github.js';
import type { RubricTarget } from './rubrics.js';

const X_API_BASE = 'https://api.x.com/2';
const X_API_URL = `${X_API_BASE}/tweets`;
export const DEFAULT_X_OAUTH_TOKEN_URL = 'https://getwetware.xyz/x/token';
const REQUEST_TIMEOUT_MS = 15_000;
const TOKEN_REFRESH_SKEW_MS = 60_000;

interface XTweet {
  id?: string;
  text?: string;
  note_tweet?: { text?: string };
  created_at?: string;
  author_id?: string;
  public_metrics?: {
    retweet_count?: number;
    reply_count?: number;
    like_count?: number;
    quote_count?: number;
    impression_count?: number;
  };
  referenced_tweets?: { id: string; type: string }[];
}

interface XUser {
  id?: string;
  username?: string;
  name?: string;
}

interface XResponse {
  data?: XTweet;
  includes?: {
    users?: XUser[];
    tweets?: XTweet[];
  };
}

interface XListResponse {
  data?: XTweet[];
  includes?: {
    users?: XUser[];
    tweets?: XTweet[];
  };
}

interface XDmEvent {
  id?: string;
  text?: string;
  sender_id?: string;
  created_at?: string;
  dm_conversation_id?: string;
}

interface XDmListResponse {
  data?: XDmEvent[];
  includes?: {
    users?: XUser[];
  };
}

interface TokenWorkerPayload {
  access_token?: string;
  expires_at?: number;
  scope?: string;
  username?: string;
  error?: string;
  login?: string;
}

export interface XPostSummary {
  id: string;
  url: string;
  username: string;
  name: string;
  text: string;
  createdAt?: string;
  likes?: number;
  reposts?: number;
  replies?: number;
}

export interface XUserSummary {
  id: string;
  username: string;
  name: string;
}

export interface XDmSummary {
  id: string;
  conversationId?: string;
  senderUsername: string;
  text: string;
  createdAt?: string;
}

export class XApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'XApiError';
    this.status = status;
  }
}

export function parseXStatusUrl(input: string): { user: string; id: string } | null {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (
    url.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    !['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'].includes(
      url.hostname.toLowerCase(),
    )
  ) {
    return null;
  }
  const webMatch = /^\/i\/web\/status\/(\d+)(?:\/.*)?$/.exec(url.pathname);
  if (webMatch) return { user: 'i', id: webMatch[1]! };
  const match = /^\/([^/]+)\/status\/(\d+)(?:\/.*)?$/.exec(url.pathname);
  if (!match) return null;
  let user: string;
  try {
    user = decodeURIComponent(match[1]!);
  } catch {
    return null;
  }
  if (!user || user.includes('/')) return null;
  return { user, id: match[2]! };
}

export function resolveXPostId(input: string): string | null {
  const trimmed = input.trim();
  if (/^\d{1,25}$/.test(trimmed)) return trimmed;
  return parseXStatusUrl(trimmed)?.id ?? null;
}

export function normalizeXUsername(input: string): string | null {
  const trimmed = input.trim().replace(/^@/, '');
  return /^[A-Za-z0-9_]{1,15}$/.test(trimmed) ? trimmed : null;
}

function postText(tweet: XTweet): string {
  return typeof tweet.note_tweet?.text === 'string' ? tweet.note_tweet.text : tweet.text ?? '';
}

function extractApiError(payload: unknown, fallback: string): string {
  if (payload && typeof payload === 'object') {
    const rec = payload as Record<string, unknown>;
    if (typeof rec.detail === 'string' && rec.detail.trim()) return rec.detail.trim();
    if (typeof rec.error_description === 'string' && rec.error_description.trim()) return rec.error_description.trim();
    if (typeof rec.error === 'string' && rec.error.trim()) return rec.error.trim();
    if (typeof rec.title === 'string' && rec.title.trim()) return rec.title.trim();
    if (Array.isArray(rec.errors) && rec.errors.length > 0) {
      const first = rec.errors[0];
      if (first && typeof first === 'object' && typeof (first as Record<string, unknown>).message === 'string') {
        return ((first as Record<string, unknown>).message as string).trim();
      }
    }
  }
  return fallback;
}

function summarizeTweet(tweet: XTweet, users: XUser[], fallbackUser = 'i'): XPostSummary {
  const author = users.find((user) => user.id === tweet.author_id);
  const username = author?.username || fallbackUser;
  const name = author?.name || username;
  const id = tweet.id ?? '';
  return {
    id,
    url: `https://x.com/${username}/status/${id}`,
    username,
    name,
    text: postText(tweet),
    ...(tweet.created_at ? { createdAt: tweet.created_at } : {}),
    ...(tweet.public_metrics?.like_count !== undefined ? { likes: tweet.public_metrics.like_count } : {}),
    ...(tweet.public_metrics?.retweet_count !== undefined ? { reposts: tweet.public_metrics.retweet_count } : {}),
    ...(tweet.public_metrics?.reply_count !== undefined ? { replies: tweet.public_metrics.reply_count } : {}),
  };
}

export interface XClientOptions {
  clientId: string;
  clientSecret: string;
  tokenUrl?: string;
  fetchFn?: Fetch;
  now?: () => number;
}

export class XClient {
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly tokenUrl: string;
  private readonly fetchFn: Fetch;
  private readonly now: () => number;
  private cachedToken: { accessToken: string; expiresAt: number; username?: string } | null = null;
  private cachedMe: XUserSummary | null = null;

  constructor(options: XClientOptions) {
    this.clientId = options.clientId;
    this.clientSecret = options.clientSecret;
    this.tokenUrl = options.tokenUrl || DEFAULT_X_OAUTH_TOKEN_URL;
    this.fetchFn = options.fetchFn ?? fetch;
    this.now = options.now ?? Date.now;
  }

  private async getAccessToken(forceRefresh = false): Promise<string> {
    if (!forceRefresh && this.cachedToken && this.now() < this.cachedToken.expiresAt - TOKEN_REFRESH_SKEW_MS) {
      return this.cachedToken.accessToken;
    }
    const basic = Buffer.from(`${this.clientId}:${this.clientSecret}`).toString('base64');
    const response = await this.fetchFn(this.tokenUrl, {
      method: 'POST',
      headers: { authorization: `Basic ${basic}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const raw = await response.text();
    let payload: TokenWorkerPayload | null = null;
    try {
      payload = JSON.parse(raw) as TokenWorkerPayload;
    } catch {}
    if (!response.ok || !payload?.access_token) {
      const detail = payload?.error
        ? payload.login
          ? `${payload.error} (re-authorize at ${payload.login})`
          : payload.error
        : raw.trim() || `token worker HTTP ${response.status}`;
      throw new XApiError(response.status, detail);
    }
    this.cachedToken = {
      accessToken: payload.access_token,
      expiresAt: typeof payload.expires_at === 'number' ? payload.expires_at : this.now() + 3_600_000,
      ...(payload.username ? { username: payload.username } : {}),
    };
    this.cachedMe = null;
    return this.cachedToken.accessToken;
  }

  private async request<T>(method: string, path: string, body?: unknown, retried = false): Promise<T> {
    const token = await this.getAccessToken(retried);
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    let serialized: string | undefined;
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      serialized = JSON.stringify(body);
    }
    const response = await this.fetchFn(`${X_API_BASE}${path}`, {
      method,
      headers,
      ...(serialized !== undefined ? { body: serialized } : {}),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.status === 401 && !retried) {
      this.cachedToken = null;
      return this.request<T>(method, path, body, true);
    }
    const raw = await response.text();
    let payload: unknown = null;
    try {
      payload = raw ? JSON.parse(raw) : null;
    } catch {}
    if (!response.ok) {
      throw new XApiError(response.status, extractApiError(payload, `X API ${response.status}`));
    }
    return payload as T;
  }

  async me(): Promise<XUserSummary> {
    if (this.cachedMe) return this.cachedMe;
    const payload = await this.request<{ data?: XUser }>('GET', '/users/me?user.fields=id,username,name');
    const id = payload?.data?.id;
    const username = payload?.data?.username;
    if (!id || !username) throw new XApiError(502, 'X API returned no authenticated user');
    this.cachedMe = { id, username, name: payload.data?.name || username };
    return this.cachedMe;
  }

  async userByUsername(input: string): Promise<XUserSummary> {
    const username = normalizeXUsername(input);
    if (!username) throw new XApiError(400, `Invalid X username "${input}"`);
    const payload = await this.request<{ data?: XUser }>(
      'GET',
      `/users/by/username/${encodeURIComponent(username)}?user.fields=id,username,name`,
    );
    const id = payload?.data?.id;
    const resolvedUsername = payload?.data?.username;
    if (!id || !resolvedUsername) throw new XApiError(404, `X user @${username} not found`);
    return { id, username: resolvedUsername, name: payload.data?.name || resolvedUsername };
  }

  private async resolveUserId(input: string): Promise<{ id: string; username?: string }> {
    const trimmed = input.trim();
    if (/^\d{1,25}$/.test(trimmed)) return { id: trimmed };
    const user = await this.userByUsername(trimmed);
    return { id: user.id, username: user.username };
  }

  async getPost(idOrUrl: string): Promise<XPostSummary> {
    const id = resolveXPostId(idOrUrl);
    if (!id) throw new XApiError(400, 'Invalid X post ID or URL');
    const payload = await this.request<XResponse>(
      'GET',
      `/tweets/${id}?tweet.fields=created_at,author_id,note_tweet,public_metrics,referenced_tweets&expansions=author_id&user.fields=username,name`,
    );
    if (!payload?.data?.id) throw new XApiError(404, 'X post not found');
    const users = Array.isArray(payload.includes?.users) ? payload.includes.users : [];
    const fallbackUser = parseXStatusUrl(idOrUrl)?.user ?? 'i';
    return summarizeTweet(payload.data, users, fallbackUser);
  }

  async userPosts(usernameOrId?: string, limit = 5): Promise<XPostSummary[]> {
    const target = usernameOrId ? await this.resolveUserId(usernameOrId) : await this.me();
    const requested = Math.min(Math.max(Math.trunc(limit) || 5, 1), 20);
    const maxResults = Math.max(requested, 5);
    const payload = await this.request<XListResponse>(
      'GET',
      `/users/${target.id}/tweets?max_results=${maxResults}&tweet.fields=created_at,author_id,note_tweet,public_metrics&expansions=author_id&user.fields=username,name`,
    );
    const users = Array.isArray(payload?.includes?.users) ? payload.includes.users : [];
    return (payload?.data ?? []).slice(0, requested).map((tweet) => summarizeTweet(tweet, users, target.username ?? 'i'));
  }

  async mentions(limit = 5): Promise<XPostSummary[]> {
    const me = await this.me();
    const requested = Math.min(Math.max(Math.trunc(limit) || 5, 1), 20);
    const maxResults = Math.max(requested, 5);
    const payload = await this.request<XListResponse>(
      'GET',
      `/users/${me.id}/mentions?max_results=${maxResults}&tweet.fields=created_at,author_id,note_tweet,public_metrics&expansions=author_id&user.fields=username,name`,
    );
    const users = Array.isArray(payload?.includes?.users) ? payload.includes.users : [];
    return (payload?.data ?? []).slice(0, requested).map((tweet) => summarizeTweet(tweet, users));
  }

  async search(query: string, limit = 5): Promise<XPostSummary[]> {
    const q = query.trim();
    if (!q) throw new XApiError(400, 'Search query is required');
    const maxResults = Math.min(Math.max(Math.trunc(limit) || 5, 10), 20);
    const params = new URLSearchParams({
      query: q,
      max_results: String(maxResults),
      'tweet.fields': 'created_at,author_id,note_tweet,public_metrics',
      expansions: 'author_id',
      'user.fields': 'username,name',
    });
    const payload = await this.request<XListResponse>('GET', `/tweets/search/recent?${params.toString()}`);
    const users = Array.isArray(payload?.includes?.users) ? payload.includes.users : [];
    return (payload?.data ?? []).slice(0, Math.min(Math.max(Math.trunc(limit) || 5, 1), 20)).map((t) => summarizeTweet(t, users));
  }

  async post(
    text: string,
    options: { replyTo?: string; quote?: string } = {},
  ): Promise<{ id: string; url: string; text: string; username: string }> {
    const clean = text.trim();
    if (!clean) throw new XApiError(400, 'Post text cannot be empty');
    const body: Record<string, unknown> = { text: clean };
    if (options.replyTo) {
      const replyId = resolveXPostId(options.replyTo);
      if (!replyId) throw new XApiError(400, 'Invalid replyTo post ID or URL');
      body.reply = { in_reply_to_tweet_id: replyId };
    }
    if (options.quote) {
      const quoteId = resolveXPostId(options.quote);
      if (!quoteId) throw new XApiError(400, 'Invalid quote post ID or URL');
      body.quote_tweet_id = quoteId;
    }
    const payload = await this.request<{ data?: { id?: string; text?: string } }>('POST', '/tweets', body);
    const id = payload?.data?.id;
    if (!id) throw new XApiError(502, 'X API returned no post ID');
    const username = this.cachedMe?.username ?? this.cachedToken?.username ?? (await this.me()).username;
    return {
      id,
      url: `https://x.com/${username}/status/${id}`,
      text: payload.data?.text ?? clean,
      username,
    };
  }

  async deletePost(idOrUrl: string): Promise<{ id: string; deleted: boolean }> {
    const id = resolveXPostId(idOrUrl);
    if (!id) throw new XApiError(400, 'Invalid X post ID or URL');
    const payload = await this.request<{ data?: { deleted?: boolean } }>('DELETE', `/tweets/${id}`);
    return { id, deleted: Boolean(payload?.data?.deleted) };
  }

  async like(idOrUrl: string): Promise<{ id: string; liked: boolean }> {
    const id = resolveXPostId(idOrUrl);
    if (!id) throw new XApiError(400, 'Invalid X post ID or URL');
    const me = await this.me();
    const payload = await this.request<{ data?: { liked?: boolean } }>('POST', `/users/${me.id}/likes`, { tweet_id: id });
    return { id, liked: Boolean(payload?.data?.liked) };
  }

  async unlike(idOrUrl: string): Promise<{ id: string; liked: boolean }> {
    const id = resolveXPostId(idOrUrl);
    if (!id) throw new XApiError(400, 'Invalid X post ID or URL');
    const me = await this.me();
    const payload = await this.request<{ data?: { liked?: boolean } }>('DELETE', `/users/${me.id}/likes/${id}`);
    return { id, liked: Boolean(payload?.data?.liked) };
  }

  async repost(idOrUrl: string): Promise<{ id: string; reposted: boolean }> {
    const id = resolveXPostId(idOrUrl);
    if (!id) throw new XApiError(400, 'Invalid X post ID or URL');
    const me = await this.me();
    const payload = await this.request<{ data?: { retweeted?: boolean } }>('POST', `/users/${me.id}/retweets`, {
      tweet_id: id,
    });
    return { id, reposted: Boolean(payload?.data?.retweeted) };
  }

  async unrepost(idOrUrl: string): Promise<{ id: string; reposted: boolean }> {
    const id = resolveXPostId(idOrUrl);
    if (!id) throw new XApiError(400, 'Invalid X post ID or URL');
    const me = await this.me();
    const payload = await this.request<{ data?: { retweeted?: boolean } }>('DELETE', `/users/${me.id}/retweets/${id}`);
    return { id, reposted: Boolean(payload?.data?.retweeted) };
  }

  async bookmark(idOrUrl: string): Promise<{ id: string; bookmarked: boolean }> {
    const id = resolveXPostId(idOrUrl);
    if (!id) throw new XApiError(400, 'Invalid X post ID or URL');
    const me = await this.me();
    const payload = await this.request<{ data?: { bookmarked?: boolean } }>('POST', `/users/${me.id}/bookmarks`, {
      tweet_id: id,
    });
    return { id, bookmarked: Boolean(payload?.data?.bookmarked) };
  }

  async unbookmark(idOrUrl: string): Promise<{ id: string; bookmarked: boolean }> {
    const id = resolveXPostId(idOrUrl);
    if (!id) throw new XApiError(400, 'Invalid X post ID or URL');
    const me = await this.me();
    const payload = await this.request<{ data?: { bookmarked?: boolean } }>('DELETE', `/users/${me.id}/bookmarks/${id}`);
    return { id, bookmarked: Boolean(payload?.data?.bookmarked) };
  }

  async follow(usernameOrId: string): Promise<{ user: string; following: boolean; pending: boolean }> {
    const target = await this.resolveUserId(usernameOrId);
    const me = await this.me();
    const payload = await this.request<{ data?: { following?: boolean; pending_follow?: boolean } }>(
      'POST',
      `/users/${me.id}/following`,
      { target_user_id: target.id },
    );
    return {
      user: target.username ? `@${target.username}` : target.id,
      following: Boolean(payload?.data?.following),
      pending: Boolean(payload?.data?.pending_follow),
    };
  }

  async unfollow(usernameOrId: string): Promise<{ user: string; following: boolean }> {
    const target = await this.resolveUserId(usernameOrId);
    const me = await this.me();
    const payload = await this.request<{ data?: { following?: boolean } }>(
      'DELETE',
      `/users/${me.id}/following/${target.id}`,
    );
    return {
      user: target.username ? `@${target.username}` : target.id,
      following: Boolean(payload?.data?.following),
    };
  }

  async sendDm(usernameOrId: string, text: string): Promise<{ user: string; eventId: string; conversationId?: string }> {
    const clean = text.trim();
    if (!clean) throw new XApiError(400, 'DM text cannot be empty');
    const target = await this.resolveUserId(usernameOrId);
    const payload = await this.request<{ data?: { dm_event_id?: string; dm_conversation_id?: string } }>(
      'POST',
      `/dm_conversations/with/${target.id}/messages`,
      { text: clean },
    );
    const eventId = payload?.data?.dm_event_id;
    if (!eventId) throw new XApiError(502, 'X API returned no DM event ID');
    return {
      user: target.username ? `@${target.username}` : target.id,
      eventId,
      ...(payload.data?.dm_conversation_id ? { conversationId: payload.data.dm_conversation_id } : {}),
    };
  }

  async listDms(limit = 5): Promise<XDmSummary[]> {
    const maxResults = Math.min(Math.max(Math.trunc(limit) || 5, 1), 20);
    const payload = await this.request<XDmListResponse>(
      'GET',
      `/dm_events?event_types=MessageCreate&max_results=${maxResults}&dm_event.fields=id,text,sender_id,created_at,dm_conversation_id&expansions=sender_id&user.fields=username`,
    );
    const users = Array.isArray(payload?.includes?.users) ? payload.includes.users : [];
    return (payload?.data ?? []).map((event) => {
      const sender = users.find((u) => u.id === event.sender_id);
      return {
        id: event.id ?? '',
        ...(event.dm_conversation_id ? { conversationId: event.dm_conversation_id } : {}),
        senderUsername: sender?.username ? `@${sender.username}` : event.sender_id ?? 'unknown',
        text: event.text ?? '',
        ...(event.created_at ? { createdAt: event.created_at } : {}),
      };
    });
  }
}

export async function fetchXPost(
  input: string,
  bearer: string,
  fetchFn: Fetch = fetch,
): Promise<RubricTarget> {
  const status = parseXStatusUrl(input);
  if (!status) throw new Error('invalid X status URL');
  const url = `${X_API_URL}/${status.id}?tweet.fields=created_at,author_id,note_tweet,public_metrics,referenced_tweets&expansions=author_id,referenced_tweets.id&user.fields=username,name`;
  const response = await fetchFn(url, {
    headers: { authorization: `Bearer ${bearer}` },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`X API ${response.status}`);

  let payload: XResponse;
  try {
    payload = (await response.json()) as XResponse;
  } catch {
    throw new Error('X API returned invalid JSON');
  }
  const tweet = payload?.data;
  if (!tweet || typeof tweet !== 'object') throw new Error('X API returned no post');
  const users = Array.isArray(payload.includes?.users) ? payload.includes.users : [];
  const author = users.find((user) => user.id === tweet.author_id);
  const username = author?.username || status.user;
  const displayName = author?.name || username;
  const text = postText(tweet);
  const quotedPosts = (tweet.referenced_tweets ?? [])
    .map((reference) => payload.includes?.tweets?.find((included) => included.id === reference.id))
    .filter((included): included is XTweet => Boolean(included))
    .map((included) => {
      const includedAuthor = users.find((user) => user.id === included.author_id);
      return `[quoted @${includedAuthor?.username ?? 'x'}: ${postText(included)}]`;
    });

  return {
    kind: 'post',
    label: `@${username}: ${text.slice(0, 60)}`,
    text: `@${username} (${displayName}) · ${tweet.created_at ?? ''}\n\n${text}${quotedPosts.length ? `\n\n${quotedPosts.join('\n\n')}` : ''}`,
  };
}
