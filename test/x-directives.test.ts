import { describe, expect, it, vi } from 'vitest';
import {
  MAX_X_DIRECTIVES,
  executeXDirectives,
  formatXTurnContext,
  parseXDirectives,
} from '../src/tools/x-directives.js';
import { XApiError, XClient, normalizeXUsername, resolveXPostId } from '../src/tools/x.js';

function fakeClient(overrides: Record<string, unknown> = {}): XClient {
  return {
    post: vi.fn(async (text: string) => ({
      id: '2138013099051438223',
      url: 'https://x.com/wetwarehq/status/2138013099051438223',
      text,
      username: 'wetwarehq',
    })),
    deletePost: vi.fn(async (id: string) => ({ id: resolveXPostId(id) ?? id, deleted: true })),
    like: vi.fn(async (id: string) => ({ id: resolveXPostId(id) ?? id, liked: true })),
    unlike: vi.fn(async (id: string) => ({ id: resolveXPostId(id) ?? id, liked: false })),
    repost: vi.fn(async (id: string) => ({ id: resolveXPostId(id) ?? id, reposted: true })),
    unrepost: vi.fn(async (id: string) => ({ id: resolveXPostId(id) ?? id, reposted: false })),
    bookmark: vi.fn(async (id: string) => ({ id: resolveXPostId(id) ?? id, bookmarked: true })),
    unbookmark: vi.fn(async (id: string) => ({ id: resolveXPostId(id) ?? id, bookmarked: false })),
    follow: vi.fn(async (user: string) => ({ user: `@${normalizeXUsername(user) ?? user}`, following: true, pending: false })),
    unfollow: vi.fn(async (user: string) => ({ user: `@${normalizeXUsername(user) ?? user}`, following: false })),
    sendDm: vi.fn(async (user: string) => ({ user: `@${normalizeXUsername(user) ?? user}`, eventId: 'dm-1' })),
    getPost: vi.fn(async () => ({
      id: '2138013099051438223',
      url: 'https://x.com/wetwarehq/status/2138013099051438223',
      username: 'wetwarehq',
      name: 'wetware',
      text: 'hello world',
    })),
    userPosts: vi.fn(async () => [
      {
        id: '1',
        url: 'https://x.com/wetwarehq/status/1',
        username: 'wetwarehq',
        name: 'wetware',
        text: 'hello world',
      },
    ]),
    mentions: vi.fn(async () => []),
    search: vi.fn(async () => []),
    listDms: vi.fn(async () => [{ id: 'dm-1', senderUsername: '@alice', text: 'hi there' }]),
    ...overrides,
  } as unknown as XClient;
}

describe('x helpers', () => {
  it('resolves post IDs from raw numeric IDs and x.com / twitter.com URLs', () => {
    expect(resolveXPostId('2138013099051438223')).toBe('2138013099051438223');
    expect(resolveXPostId('https://x.com/wetwarehq/status/2138013099051438223')).toBe('2138013099051438223');
    expect(resolveXPostId('https://x.com/i/web/status/2138013099051438223')).toBe('2138013099051438223');
    expect(resolveXPostId('https://twitter.com/wetwarehq/status/2138013099051438223?s=20')).toBe('2138013099051438223');
    expect(resolveXPostId('not-a-post')).toBeNull();
  });

  it('normalizes X usernames', () => {
    expect(normalizeXUsername('@wetwarehq')).toBe('wetwarehq');
    expect(normalizeXUsername('wetware_1')).toBe('wetware_1');
    expect(normalizeXUsername('bad handle!')).toBeNull();
  });
});

describe('formatXTurnContext', () => {
  it('describes full read-write X directives', () => {
    const ctx = formatXTurnContext();
    expect(ctx).toContain('# X (full read-write)');
    expect(ctx).toContain('```x');
    expect(ctx).toContain('never say you do not have X read or write access');
  });
});

describe('parseXDirectives', () => {
  it('returns text untouched when no x block is present', () => {
    const input = 'Regular Discord message.';
    expect(parseXDirectives(input)).toEqual({ visible: input, directives: [], malformed: 0 });
  });

  it('parses fenced x JSON blocks, strips them, and ignores blocks inside outer fences', () => {
    const reply = [
      'Posting now.',
      '',
      '````markdown',
      '```x',
      '{"op":"post","text":"ignored example"}',
      '```',
      '````',
      '',
      '```x',
      JSON.stringify({
        ops: [
          { op: 'post', text: 'hello world' },
          { op: 'like', post: 'https://x.com/wetwarehq/status/12345' },
          { op: 'follow', user: '@wetwarehq' },
          { op: 'dm', user: '@alice', text: 'hey' },
          { op: 'search', query: 'wetware', limit: 5 },
        ],
      }),
      '```',
    ].join('\n');

    const parsed = parseXDirectives(reply);
    expect(parsed.malformed).toBe(0);
    expect(parsed.visible).toContain('Posting now.');
    expect(parsed.visible).toContain('ignored example');
    expect(parsed.directives).toEqual([
      { op: 'post', text: 'hello world' },
      { op: 'like', post: 'https://x.com/wetwarehq/status/12345' },
      { op: 'follow', user: '@wetwarehq' },
      { op: 'dm', user: '@alice', text: 'hey' },
      { op: 'search', query: 'wetware', limit: 5 },
    ]);
  });

  it('caps at MAX_X_DIRECTIVES and counts malformed items', () => {
    const items = Array.from({ length: MAX_X_DIRECTIVES + 2 }, (_, idx) => ({
      op: 'post',
      text: `msg ${idx}`,
    }));
    const parsed = parseXDirectives(`Done\n\n\`\`\`x\n${JSON.stringify(items)}\n\`\`\`\n\n\`\`\`x\nnot-json\n\`\`\``);
    expect(parsed.directives).toHaveLength(MAX_X_DIRECTIVES);
    expect(parsed.malformed).toBe(1);
  });
});

describe('executeXDirectives', () => {
  it('does not execute directives when the signal is already aborted', async () => {
    const client = fakeClient();
    const controller = new AbortController();
    controller.abort();

    await expect(
      executeXDirectives(client, [{ op: 'post', text: 'hello world' }], { signal: controller.signal }),
    ).resolves.toEqual([]);
    expect(client.post).not.toHaveBeenCalled();
  });

  it('executes post, delete, like, follow, dm, timeline, and surfaces XApiError', async () => {
    const client = fakeClient({
      deletePost: vi.fn(async () => {
        throw new XApiError(403, 'Forbidden');
      }),
    });

    const outputs = await executeXDirectives(client, [
      { op: 'post', text: 'hello world' },
      { op: 'like', post: '12345' },
      { op: 'follow', user: '@wetwarehq' },
      { op: 'dm', user: '@alice', text: 'hi' },
      { op: 'delete', post: '12345' },
    ]);

    expect(outputs).toEqual([
      'Posted on X as **@wetwarehq**: <https://x.com/wetwarehq/status/2138013099051438223>',
      'Liked X post `12345`.',
      'Followed **@wetwarehq**.',
      'Sent X DM to **@alice** (event `dm-1`).',
      'X error: Forbidden',
    ]);
  });
});

describe('XClient', () => {
  it('fetches token via Basic auth, caches it, posts a tweet, and retries once on 401', async () => {
    let tokenCalls = 0;
    let postCalls = 0;
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://getwetware.xyz/x/token') {
        tokenCalls += 1;
        expect((init?.headers as Record<string, string>)?.authorization).toBe(
          `Basic ${Buffer.from('cid:csec').toString('base64')}`,
        );
        return new Response(
          JSON.stringify({
            access_token: `tok-${tokenCalls}`,
            expires_at: Date.now() + 3_600_000,
            username: 'wetwarehq',
          }),
          { status: 200 },
        );
      }
      if (url === 'https://api.x.com/2/tweets' && init?.method === 'POST') {
        postCalls += 1;
        if (postCalls === 1) {
          return new Response(JSON.stringify({ title: 'Unauthorized' }), { status: 401 });
        }
        return new Response(JSON.stringify({ data: { id: '999', text: 'hello world' } }), { status: 201 });
      }
      return new Response('not found', { status: 404 });
    });

    const client = new XClient({
      clientId: 'cid',
      clientSecret: 'csec',
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    const posted = await client.post('hello world');
    expect(posted).toEqual({
      id: '999',
      url: 'https://x.com/wetwarehq/status/999',
      text: 'hello world',
      username: 'wetwarehq',
    });
    expect(tokenCalls).toBe(2);
    expect(postCalls).toBe(2);
  });
});
