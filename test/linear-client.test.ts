import { describe, expect, it } from 'vitest';
import { LinearClient, LinearResolveError } from '../src/tools/linear.js';

function responder(responses: unknown[], calls: { url: string; init?: RequestInit }[] = []): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const next = responses.shift();
    return Response.json(next);
  }) as typeof fetch;
}

function callBody(calls: { init?: RequestInit }[], index: number): { query: string; variables: Record<string, unknown> } {
  return JSON.parse(String(calls[index]!.init?.body)) as { query: string; variables: Record<string, unknown> };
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

  it('loads a full issue view with the latest comments, child issues and attachments', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = new LinearClient('key', responder([{
      data: {
        issue: {
          identifier: 'WET-198',
          title: 'Fix it',
          url: 'https://linear.app/wetware/issue/WET-198',
          description: 'Details',
          archivedAt: null,
          dueDate: '2027-01-03',
          estimate: 5,
          priority: 2,
          priorityLabel: 'High',
          state: { name: 'In Progress' },
          assignee: { name: 'mc', displayName: 'Micah' },
          labels: { nodes: [{ name: 'bug' }] },
          project: { name: 'Core' },
          cycle: { number: 7 },
          parent: { identifier: 'WET-100' },
          children: { nodes: [{ identifier: 'WET-199', title: 'Child', state: { name: 'Todo' } }] },
          comments: {
            nodes: [
              { id: 'later', url: 'https://linear.app/comment/later', body: 'Later', createdAt: '2027-01-02T00:00:00Z', user: { name: 'mc' } },
              { id: 'earlier', url: 'https://linear.app/comment/earlier', body: 'Earlier', createdAt: '2027-01-01T00:00:00Z', user: { displayName: 'Alex' } },
            ],
          },
          attachments: { nodes: [{ title: 'Screenshot', url: 'https://example.test/image.png' }] },
        },
      },
    }], calls));

    await expect(client.view('WET-198')).resolves.toEqual({
      identifier: 'WET-198',
      title: 'Fix it',
      url: 'https://linear.app/wetware/issue/WET-198',
      description: 'Details',
      state: 'In Progress',
      assignee: 'Micah',
      priority: 'High',
      labels: ['bug'],
      project: 'Core',
      cycle: 7,
      dueDate: '2027-01-03',
      estimate: 5,
      parent: 'WET-100',
      archived: false,
      children: [{ identifier: 'WET-199', title: 'Child', state: 'Todo' }],
      comments: [
        { id: 'earlier', url: 'https://linear.app/comment/earlier', author: 'Alex', body: 'Earlier', createdAt: '2027-01-01T00:00:00Z' },
        { id: 'later', url: 'https://linear.app/comment/later', author: 'mc', body: 'Later', createdAt: '2027-01-02T00:00:00Z' },
      ],
      attachments: [{ title: 'Screenshot', url: 'https://example.test/image.png' }],
    });
    expect(callBody(calls, 0).variables).toEqual({ id: 'WET-198' });
    expect(callBody(calls, 0).query).toContain('comments(first: 10)');
  });

  it('builds search filters and uses the text-search operation when a term is provided', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = new LinearClient(
      'key',
      responder([{ data: { searchIssues: { nodes: [{
        identifier: 'WET-198',
        title: 'Fix it',
        url: 'https://linear.app/wetware/issue/WET-198',
        state: { name: 'In Review' },
        assignee: { displayName: 'Micah' },
        priorityLabel: 'High',
      }] } } }], calls),
    );

    await expect(client.search({
      term: ' auth ',
      team: 'WET',
      state: 'In Review',
      assignee: 'Micah',
      label: 'bug',
      limit: 100,
    })).resolves.toEqual([{
      identifier: 'WET-198',
      title: 'Fix it',
      url: 'https://linear.app/wetware/issue/WET-198',
      state: 'In Review',
      assignee: 'Micah',
      priority: 'High',
    }]);
    expect(callBody(calls, 0)).toEqual({
      query: expect.stringContaining('searchIssues(term: $term'),
      variables: {
        term: 'auth',
        filter: {
          team: { key: { eq: 'WET' } },
          state: { name: { eqIgnoreCase: 'In Review' } },
          assignee: {
            or: [
              { name: { eqIgnoreCase: 'Micah' } },
              { displayName: { eqIgnoreCase: 'Micah' } },
              { email: { eqIgnoreCase: 'Micah' } },
            ],
          },
          labels: { some: { name: { eqIgnoreCase: 'bug' } } },
        },
        first: 25,
      },
    });
  });

  it('uses updatedAt ordering for filtered issue lists when there is no search term', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = new LinearClient('key', responder([{ data: { issues: { nodes: [] } } }], calls));

    await expect(client.search({ assignee: 'id:user-1' })).resolves.toEqual([]);
    expect(callBody(calls, 0).query).toContain('issues(filter: $filter, first: $first, orderBy: updatedAt)');
    expect(callBody(calls, 0).variables).toEqual({
      filter: { assignee: { id: { eq: 'user-1' } } },
      first: 10,
    });
  });

  it('resolves update names and label IDs, sends explicit nulls to clear fields, and summarizes changes', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = new LinearClient('key', responder([
      { data: { issue: { id: 'issue-id', identifier: 'WET-198', url: 'https://linear.app/issue/WET-198', team: { key: 'WET' } } } },
      { data: { workflowStates: { nodes: [{ id: 'state-id', name: 'In Review' }, { id: 'todo-id', name: 'Todo' }] } } },
      { data: { users: { nodes: [{ id: 'user-id', name: 'mc', displayName: 'Micah', email: 'mc@example.test', active: true }] } } },
      { data: { issueLabels: { nodes: [{ id: 'bug-id', name: 'Bug', team: { key: 'WET' } }] } } },
      { data: { issueLabels: { nodes: [{ id: 'infra-id', name: 'Infra', team: null }] } } },
      { data: { issueUpdate: { success: true, issue: { identifier: 'WET-198', url: 'https://linear.app/issue/WET-198' } } } },
    ], calls));

    await expect(client.update('WET-198', {
      title: 'Renamed',
      description: 'New description',
      state: 'in review',
      assignee: 'MICah',
      priority: 2,
      addLabels: ['bug'],
      removeLabels: ['infra'],
      project: null,
      cycle: null,
      dueDate: null,
      estimate: null,
      parent: null,
    })).resolves.toEqual({
      identifier: 'WET-198',
      url: 'https://linear.app/issue/WET-198',
      summary: [
        'title → Renamed',
        'description updated',
        'status → In Review',
        'assignee → Micah',
        'priority → High',
        'labels +Bug −Infra',
        'project → none',
        'cycle → none',
        'due → none',
        'estimate → none',
        'parent → none',
      ],
    });
    expect(callBody(calls, 1).query).toContain('workflowStates(');
    expect(callBody(calls, 1).variables).toEqual({ team: 'WET', first: 100 });
    expect(callBody(calls, 2).variables).toEqual({ first: 250 });
    expect(callBody(calls, 3).variables).toEqual({ filter: { team: { key: { eq: 'WET' } } }, first: 250 });
    expect(callBody(calls, 3).query).toContain('issueLabels(');
    expect(callBody(calls, 4).variables).toEqual({ filter: { team: { null: true } }, first: 250 });
    expect(callBody(calls, 5).variables).toEqual({
      id: 'issue-id',
      input: {
        title: 'Renamed',
        description: 'New description',
        stateId: 'state-id',
        assigneeId: 'user-id',
        priority: 2,
        addedLabelIds: ['bug-id'],
        removedLabelIds: ['infra-id'],
        projectId: null,
        cycleId: null,
        dueDate: null,
        estimate: null,
        parentId: null,
      },
    });
  });

  it('resolves project names, cycle numbers and parent identifiers to IDs', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = new LinearClient('key', responder([
      { data: { issue: { id: 'issue-id', identifier: 'WET-198', url: 'https://linear.app/issue/WET-198', team: { key: 'WET' } } } },
      { data: { projects: { nodes: [{ id: 'project-id', name: 'Core' }] } } },
      { data: { cycles: { nodes: [{ id: 'cycle-id', number: 7 }] } } },
      { data: { issue: { id: 'parent-id', identifier: 'WET-100', url: 'https://linear.app/issue/WET-100', team: { key: 'WET' } } } },
      { data: { issueUpdate: { success: true, issue: { identifier: 'WET-198', url: 'https://linear.app/issue/WET-198' } } } },
    ], calls));

    await expect(client.update('WET-198', { project: 'core', cycle: 7, parent: 'WET-100' })).resolves.toMatchObject({
      summary: ['project → Core', 'cycle → 7', 'parent → WET-100'],
    });
    expect(callBody(calls, 1).variables).toEqual({ filter: { name: { eqIgnoreCase: 'core' } }, first: 100 });
    expect(callBody(calls, 2).variables).toEqual({
      filter: { team: { key: { eq: 'WET' } }, number: { eq: 7 } },
      first: 10,
    });
    expect(callBody(calls, 3).variables).toEqual({ id: 'WET-100' });
    expect(callBody(calls, 4).variables).toEqual({
      id: 'issue-id',
      input: { projectId: 'project-id', cycleId: 'cycle-id', parentId: 'parent-id' },
    });
  });

  it('throws LinearResolveError with workflow choices for unknown statuses', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = new LinearClient('key', responder([
      { data: { issue: { id: 'issue-id', identifier: 'WET-198', url: 'https://linear.app/issue/WET-198', team: { key: 'WET' } } } },
      { data: { workflowStates: { nodes: [{ id: 'backlog', name: 'Backlog' }, { id: 'todo', name: 'Todo' }] } } },
    ], calls));

    await expect(client.update('WET-198', { state: 'Reveiw' })).rejects.toMatchObject({
      name: 'LinearResolveError',
      message: 'No status "Reveiw" in WET. Options: Backlog, Todo',
    });
    expect(calls).toHaveLength(2);
  });

  it('throws LinearResolveError with distinct choices for ambiguous active users', async () => {
    const client = new LinearClient('key', responder([
      { data: { issue: { id: 'issue-id', identifier: 'WET-198', url: 'https://linear.app/issue/WET-198', team: { key: 'WET' } } } },
      { data: { users: { nodes: [
        { id: 'one', name: 'alex', displayName: 'Alex', email: 'alex.one@example.test', active: true },
        { id: 'two', name: 'alex', displayName: 'Alex', email: 'alex.two@example.test', active: true },
      ] } } },
    ]));

    await expect(client.update('WET-198', { assignee: 'Alex' })).rejects.toMatchObject({
      name: 'LinearResolveError',
      message: 'Ambiguous assignee "Alex". Options: Alex <alex.one@example.test>, Alex <alex.two@example.test>',
    });
  });

  it('resolves comment URLs by their hash and updates by comment ID', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = new LinearClient('key', responder([
      { data: { comment: { id: 'comment-id', url: 'https://linear.app/issue/WET-198#comment-deadbeef' } } },
      { data: { commentUpdate: { success: true, comment: { url: 'https://linear.app/issue/WET-198#comment-deadbeef' } } } },
    ], calls));

    await expect(client.editComment('https://linear.app/issue/WET-198#comment-deadbeef', 'Edited')).resolves.toEqual({
      url: 'https://linear.app/issue/WET-198#comment-deadbeef',
    });
    expect(callBody(calls, 0).variables).toEqual({ id: null, hash: 'deadbeef' });
    expect(callBody(calls, 0).query).toContain('comment(id: $id, hash: $hash)');
    expect(callBody(calls, 1).variables).toEqual({ id: 'comment-id', input: { body: 'Edited' } });
  });

  it('accepts a comment UUID directly', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = new LinearClient('key', responder([
      { data: { comment: { id: 'comment-id' } } },
      { data: { commentUpdate: { success: true, comment: { url: 'https://linear.app/comment/1' } } } },
    ], calls));
    const uuid = '123e4567-e89b-12d3-a456-426614174000';

    await expect(client.editComment(uuid, 'Edited')).resolves.toEqual({ url: 'https://linear.app/comment/1' });
    expect(callBody(calls, 0).variables).toEqual({ id: uuid });
    expect(callBody(calls, 1).variables).toEqual({ id: 'comment-id', input: { body: 'Edited' } });
  });

  it('rejects malformed and non-Linear comment URLs before querying', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = new LinearClient('key', responder([], calls));

    await expect(client.editComment('https://example.test/issue/WET-198#comment-deadbeef', 'Edited'))
      .rejects.toBeInstanceOf(LinearResolveError);
    await expect(client.editComment('https://linear.app/issue/WET-198', 'Edited'))
      .rejects.toBeInstanceOf(LinearResolveError);
    await expect(client.editComment('https://%', 'Edited'))
      .rejects.toBeInstanceOf(LinearResolveError);
    expect(calls).toHaveLength(0);
  });

  it('archives without a trash argument and supports unarchiving', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = new LinearClient('key', responder([
      { data: { issue: { id: 'issue-id', identifier: 'WET-198', url: 'https://linear.app/issue/WET-198', team: { key: 'WET' } } } },
      { data: { issueArchive: { success: true, entity: { identifier: 'WET-198', url: 'https://linear.app/issue/WET-198' } } } },
      { data: { issue: { id: 'issue-id', identifier: 'WET-198', url: 'https://linear.app/issue/WET-198', team: { key: 'WET' } } } },
      { data: { issueUnarchive: { success: true, entity: { identifier: 'WET-198', url: 'https://linear.app/issue/WET-198' } } } },
    ], calls));

    await expect(client.archive('WET-198')).resolves.toEqual({
      identifier: 'WET-198',
      url: 'https://linear.app/issue/WET-198',
    });
    await expect(client.unarchive('WET-198')).resolves.toEqual({
      identifier: 'WET-198',
      url: 'https://linear.app/issue/WET-198',
    });
    expect(callBody(calls, 1).query).not.toContain('trash');
    expect(callBody(calls, 1).variables).toEqual({ id: 'issue-id' });
    expect(callBody(calls, 3).variables).toEqual({ id: 'issue-id' });
  });

  it('lists projects, upcoming team cycles and matching documents, and resolves active Discord users', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = new LinearClient('key', responder([
      { data: { projects: { nodes: [{ name: 'Core', state: 'In Progress', progress: 0.5, lead: { displayName: 'Micah' }, targetDate: '2027-01-01', url: 'https://linear.app/project/core' }] } } },
      { data: { cycles: { nodes: [{ number: 8, name: 'Cycle 8', startsAt: '2027-01-01', endsAt: '2027-01-15', isActive: true, progress: 0.25 }] } } },
      { data: { documents: { nodes: [{ title: 'Runbook', url: 'https://linear.app/document/runbook', project: { name: 'Core' }, updatedAt: '2027-01-02T00:00:00Z' }] } } },
      { data: { users: { nodes: [{ id: 'user-id', name: 'micah', displayName: 'Micah', email: 'micah@example.test', active: true }] } } },
      { data: { viewer: { id: 'viewer-id' } } },
    ], calls));

    await expect(client.projects(100)).resolves.toEqual([{
      name: 'Core', state: 'In Progress', progress: 0.5, lead: 'Micah', targetDate: '2027-01-01', url: 'https://linear.app/project/core',
    }]);
    await expect(client.cycles('WET')).resolves.toEqual([{
      number: 8, name: 'Cycle 8', startsAt: '2027-01-01', endsAt: '2027-01-15', active: true, progress: 0.25,
    }]);
    await expect(client.docs('runbook', 99)).resolves.toEqual([{
      title: 'Runbook', url: 'https://linear.app/document/runbook', project: 'Core', updatedAt: '2027-01-02T00:00:00Z',
    }]);
    await expect(client.userForDiscord('MICAH')).resolves.toEqual({ id: 'user-id', name: 'Micah' });
    await expect(client.viewerId()).resolves.toBe('viewer-id');
    expect(callBody(calls, 0).variables).toEqual({ filter: {}, first: 100 });
    expect(callBody(calls, 1).variables).toEqual({
      filter: { team: { key: { eq: 'WET' } }, isPast: { eq: false } },
      first: 10,
    });
    expect(callBody(calls, 2).variables).toEqual({ filter: { title: { containsIgnoreCase: 'runbook' } }, first: 99 });
    expect(callBody(calls, 3).variables).toEqual({ first: 250 });
    expect(callBody(calls, 4).variables).toEqual({});
  });

  it('rejects empty changes without making a request', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = new LinearClient('key', responder([], calls));
    await expect(client.update('WET-198', {})).rejects.toThrow('nothing to change');
    await expect(client.update('WET-198', { addLabels: [] })).rejects.toThrow('nothing to change');
    expect(calls).toHaveLength(0);
  });

  it('replies to an existing comment when parent UUID or URL is provided', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = new LinearClient('key', responder([
      { data: { issue: { id: 'issue-1' } } },
      { data: { comment: { id: 'parent-comment-1', url: 'https://linear.app/wetwarehq/issue/WET-198#comment-abc123' } } },
      { data: { commentCreate: { success: true, comment: { url: 'https://linear.app/wetwarehq/issue/WET-198#comment-reply1' } } } },
    ], calls));

    await expect(
      client.comment('WET-198', 'Reply body', 'https://linear.app/wetwarehq/issue/WET-198#comment-abc123'),
    ).resolves.toEqual({ url: 'https://linear.app/wetwarehq/issue/WET-198#comment-reply1' });

    expect(callBody(calls, 1).variables).toEqual({ id: null, hash: 'abc123' });
    expect(callBody(calls, 2).variables).toEqual({
      input: { issueId: 'issue-1', body: 'Reply body', parentId: 'parent-comment-1' },
    });
  });
});
