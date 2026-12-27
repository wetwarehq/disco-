import type { Fetch } from '../context/github.js';
import type { RubricTarget } from './rubrics.js';

const X_API_URL = 'https://api.x.com/2/tweets';
const REQUEST_TIMEOUT_MS = 10_000;

interface XTweet {
  id?: string;
  text?: string;
  note_tweet?: { text?: string };
  created_at?: string;
  author_id?: string;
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

function postText(tweet: XTweet): string {
  return typeof tweet.note_tweet?.text === 'string' ? tweet.note_tweet.text : tweet.text ?? '';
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
