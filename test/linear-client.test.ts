import { describe, expect, it } from 'vitest';
import { LinearClient } from '../src/tools/linear.js';

function responder(responses: unknown[], calls: { url: string; init?: RequestInit }[] = []): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const next = responses.shift();
    return Response.json(next);
  }) as typeof fetch;
}

describe('LinearClient', () => {
  it('creates an issue with GraphQL variables and returns its identifier and URL', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = new LinearClient(
      'lin_api_test',
      responder(
        [
          { data: { teams: { nodes: [{ id: 'team-id' }] } } },
          { data: { issueCreate: { success: true, issue: { identifier: 'WET-123', url: 'https://linear.app/wetware/issue/WET-123' } } } },
        ],
        calls,
      ),
    );
    const title = 'Example } query { injected';
    const description = 'Text that must remain a variable.';

    await expect(client.createIssue({ teamKey: 'WET', title, description })).resolves.toEqual({
      identifier: 'WET-123',
      url: 'https://linear.app/wetware/issue/WET-123',
    });

    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe('https://api.linear.app/graphql');
    expect((calls[0]!.init?.headers as Record<string, string>).authorization).toBe('lin_api_test');
    const lookup = JSON.parse(String(calls[0]!.init?.body)) as { query: string; variables: unknown };
    expect(lookup.variables).toEqual({ key: 'WET' });
    const mutation = JSON.parse(String(calls[1]!.init?.body)) as { query: string; variables: unknown };
    expect(mutation.query).not.toContain(title);
    expect(mutation.query).not.toContain(description);
    expect(mutation.variables).toEqual({ input: { teamId: 'team-id', title, description } });
  });

  it('throws for unknown teams, unsuccessful mutations, and GraphQL errors', async () => {
    const unknownTeam = new LinearClient('key', responder([{ data: { teams: { nodes: [] } } }]));
    await expect(unknownTeam.createIssue({ teamKey: 'WET', title: 'x', description: 'y' })).rejects.toThrow(
      'Linear team not found',
    );

    const unsuccessful = new LinearClient(
      'key',
      responder([{ data: { teams: { nodes: [{ id: 'team-id' }] } } }, { data: { issueCreate: { success: false } } }]),
    );
    await expect(unsuccessful.createIssue({ teamKey: 'WET', title: 'x', description: 'y' })).rejects.toThrow(
      'Linear issue creation failed',
    );

    const graphqlError = new LinearClient('key', responder([{ errors: [{ message: 'bad query' }] }]));
    await expect(graphqlError.createIssue({ teamKey: 'WET', title: 'x', description: 'y' })).rejects.toThrow(
      'Linear: bad query',
    );

    const unavailable = new LinearClient(
      'key',
      (async () => new Response('', { status: 503 })) as typeof fetch,
    );
    await expect(unavailable.createIssue({ teamKey: 'WET', title: 'x', description: 'y' })).rejects.toThrow(
      'Linear 503',
    );
  });

  it('resolves an issue identifier before creating a comment', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = new LinearClient(
      'key',
      responder(
        [
          { data: { issue: { id: 'issue-id' } } },
          { data: { commentCreate: { success: true, comment: { url: 'https://linear.app/comment/1' } } } },
        ],
        calls,
      ),
    );

    await expect(client.comment('WET-198', 'A comment')).resolves.toEqual({ url: 'https://linear.app/comment/1' });
    const lookup = JSON.parse(String(calls[0]!.init?.body)) as { query: string; variables: unknown };
    expect(lookup.query).toContain('issue(id: $id)');
    expect(lookup.variables).toEqual({ id: 'WET-198' });
    const mutation = JSON.parse(String(calls[1]!.init?.body)) as { query: string; variables: unknown };
    expect(mutation.variables).toEqual({ input: { issueId: 'issue-id', body: 'A comment' } });

    const unknownIssue = new LinearClient('key', responder([{ data: { issue: null } }]));
    await expect(unknownIssue.comment('WET-404', 'A comment')).rejects.toThrow('Linear issue not found');
  });

  it('loads issue comments sorted by creation time', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = new LinearClient(
      'key',
      responder(
        [
          {
            data: {
              issue: {
                comments: {
                  nodes: [
                    { id: 'later', body: 'Second', createdAt: '2026-01-02T00:00:00Z' },
                    { id: 'earlier', body: 'First', createdAt: '2026-01-01T00:00:00Z' },
                  ],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        ],
        calls,
      ),
    );

    await expect(client.issueComments('WET-198')).resolves.toEqual([
      { id: 'earlier', body: 'First', createdAt: '2026-01-01T00:00:00Z' },
      { id: 'later', body: 'Second', createdAt: '2026-01-02T00:00:00Z' },
    ]);
    const query = JSON.parse(String(calls[0]!.init?.body)) as { query: string; variables: unknown };
    expect(query.query).toContain('comments(first: 100, after: $cursor)');
    expect(query.query).toContain('pageInfo { hasNextPage endCursor }');
    expect(query.variables).toEqual({ id: 'WET-198', cursor: null });
  });

  it('merges issue comments across pages', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = new LinearClient(
      'key',
      responder(
        [
          {
            data: {
              issue: {
                comments: {
                  nodes: [{ id: 'later', body: 'Second', createdAt: '2026-01-02T00:00:00Z' }],
                  pageInfo: { hasNextPage: true, endCursor: 'cursor-1' },
                },
              },
            },
          },
          {
            data: {
              issue: {
                comments: {
                  nodes: [{ id: 'earlier', body: 'First', createdAt: '2026-01-01T00:00:00Z' }],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        ],
        calls,
      ),
    );

    await expect(client.issueComments('WET-198')).resolves.toEqual([
      { id: 'earlier', body: 'First', createdAt: '2026-01-01T00:00:00Z' },
      { id: 'later', body: 'Second', createdAt: '2026-01-02T00:00:00Z' },
    ]);
    expect(calls).toHaveLength(2);
    const first = JSON.parse(String(calls[0]!.init?.body)) as { variables: unknown };
    const second = JSON.parse(String(calls[1]!.init?.body)) as { variables: unknown };
    expect(first.variables).toEqual({ id: 'WET-198', cursor: null });
    expect(second.variables).toEqual({ id: 'WET-198', cursor: 'cursor-1' });
  });

  it('loads the issue identifier, title, and description', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = new LinearClient(
      'key',
      responder([{ data: { issue: { identifier: 'WET-189', title: 'Core work', description: 'Core criteria.' } } }], calls),
    );
    await expect(client.issue('WET-189')).resolves.toEqual({
      identifier: 'WET-189',
      title: 'Core work',
      description: 'Core criteria.',
    });
    const query = JSON.parse(String(calls[0]!.init?.body)) as { query: string; variables: unknown };
    expect(query.query).toContain('issue(id: $id) { identifier title description }');
    expect(query.variables).toEqual({ id: 'WET-189' });
  });
});
