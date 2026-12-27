import { describe, expect, it } from 'vitest';
import { fetchXPost, parseXStatusUrl } from '../src/tools/x.js';

describe('X post fetching', () => {
  it.each([
    ['https://x.com/alice/status/123', { user: 'alice', id: '123' }],
    ['https://www.x.com/alice/status/123/photo/1?view=large#media', { user: 'alice', id: '123' }],
    ['https://mobile.twitter.com/alice/status/123?ref=share', { user: 'alice', id: '123' }],
    ['https://twitter.com/alice/status/123/quoted_status/456#context', { user: 'alice', id: '123' }],
  ])('parses status URL %s', (url, expected) => {
    expect(parseXStatusUrl(url)).toEqual(expected);
  });

  it('does not recognize non-HTTPS or non-status URLs', () => {
    expect(parseXStatusUrl('http://x.com/alice/status/123')).toBeNull();
    expect(parseXStatusUrl('https://x.com/alice/post/123')).toBeNull();
    expect(parseXStatusUrl('https://notx.com/alice/status/123')).toBeNull();
  });

  it('prefers note_tweet text and includes a referenced post', async () => {
    let requestedUrl = '';
    let authorization = '';
    const fetchFn: typeof fetch = async (input, init) => {
      requestedUrl = String(input);
      authorization = new Headers(init?.headers).get('authorization') ?? '';
      return new Response(JSON.stringify({
        data: {
          id: '123',
          author_id: '7',
          created_at: '2026-06-17T12:00:00.000Z',
          text: 'short text',
          note_tweet: { text: 'A longer post from note_tweet.' },
          referenced_tweets: [{ id: '456', type: 'quoted' }],
        },
        includes: {
          users: [
            { id: '7', username: 'alice', name: 'Alice A.' },
            { id: '8', username: 'bob', name: 'Bob B.' },
          ],
          tweets: [{ id: '456', author_id: '8', text: 'The referenced post.' }],
        },
      }), { headers: { 'content-type': 'application/json' } });
    };

    await expect(fetchXPost('https://x.com/alice/status/123/photo/1', 'bearer-token', fetchFn)).resolves.toEqual({
      kind: 'post',
      label: '@alice: A longer post from note_tweet.',
      text: '@alice (Alice A.) · 2026-06-17T12:00:00.000Z\n\nA longer post from note_tweet.\n\n[quoted @bob: The referenced post.]',
    });
    expect(requestedUrl).toBe(
      'https://api.x.com/2/tweets/123?tweet.fields=created_at,author_id,note_tweet,public_metrics,referenced_tweets&expansions=author_id,referenced_tweets.id&user.fields=username,name',
    );
    expect(authorization).toBe('Bearer bearer-token');
  });

  it('throws when the X API returns a non-OK status', async () => {
    const fetchFn: typeof fetch = async () => new Response(null, { status: 401 });
    await expect(fetchXPost('https://x.com/alice/status/123', 'token', fetchFn)).rejects.toThrow('X API 401');
  });
});
