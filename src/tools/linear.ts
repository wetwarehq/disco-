const ENDPOINT = 'https://api.linear.app/graphql';

const FIND_TEAM = `query($key: String!) {
  teams(filter: { key: { eq: $key } }) { nodes { id } }
}`;

const CREATE_ISSUE = `mutation($input: IssueCreateInput!) {
  issueCreate(input: $input) { success issue { identifier url } }
}`;

const FIND_ISSUE = `query($id: String!) {
  issue(id: $id) { id }
}`;

const CREATE_COMMENT = `mutation($input: CommentCreateInput!) {
  commentCreate(input: $input) { success comment { url } }
}`;

const ISSUE_COMMENTS = `query($id: String!, $cursor: String) {
  issue(id: $id) {
    comments(first: 100, after: $cursor) {
      nodes { id body createdAt }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

const GET_ISSUE = `query($id: String!) {
  issue(id: $id) { identifier title description }
}`;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function stringField(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

async function request(
  fetchFn: typeof fetch,
  apiKey: string,
  query: string,
  variables: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const response = await fetchFn(ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: apiKey },
    body: JSON.stringify({ query, variables }),
  });
  if (!response.ok) throw new Error(`Linear ${response.status}`);

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error('Linear returned invalid JSON');
  }
  const json = record(payload);
  if (!json) throw new Error('Linear returned invalid JSON');
  if (Array.isArray(json.errors) && json.errors.length > 0) {
    const first = record(json.errors[0]);
    const message = typeof first?.message === 'string' ? first.message.slice(0, 200) : 'GraphQL request failed';
    throw new Error(`Linear: ${message}`);
  }
  const data = record(json.data);
  if (!data) throw new Error('Linear response missing data');
  return data;
}

export const ISSUE_ID = /^[A-Z][A-Z0-9]*-\d+$/;

export class LinearClient {
  constructor(
    private apiKey: string,
    private fetchFn: typeof fetch = fetch,
  ) {}

  async createIssue(input: {
    teamKey: string;
    title: string;
    description: string;
  }): Promise<{ identifier: string; url: string }> {
    const teamData = await request(this.fetchFn, this.apiKey, FIND_TEAM, { key: input.teamKey });
    const nodes = record(teamData.teams)?.nodes;
    const teamId = Array.isArray(nodes) ? stringField(record(nodes[0])?.id) : null;
    if (!teamId) throw new Error('Linear team not found');

    const data = await request(this.fetchFn, this.apiKey, CREATE_ISSUE, {
      input: { teamId, title: input.title, description: input.description },
    });
    const result = record(data.issueCreate);
    if (result?.success !== true) throw new Error('Linear issue creation failed');
    const issue = record(result.issue);
    const identifier = stringField(issue?.identifier);
    const url = stringField(issue?.url);
    if (!identifier || !url) throw new Error('Linear returned an invalid issue');
    return { identifier, url };
  }

  async comment(identifier: string, body: string): Promise<{ url: string }> {
    const issueData = await request(this.fetchFn, this.apiKey, FIND_ISSUE, { id: identifier });
    const issueId = stringField(record(issueData.issue)?.id);
    if (!issueId) throw new Error('Linear issue not found');

    const data = await request(this.fetchFn, this.apiKey, CREATE_COMMENT, { input: { issueId, body } });
    const result = record(data.commentCreate);
    if (result?.success !== true) throw new Error('Linear comment creation failed');
    const url = stringField(record(result.comment)?.url);
    if (!url) throw new Error('Linear returned an invalid comment');
    return { url };
  }

  async issueComments(identifier: string): Promise<{ id: string; body: string; createdAt: string }[]> {
    const comments: { id: string; body: string; createdAt: string }[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 5; page++) {
      const data = await request(this.fetchFn, this.apiKey, ISSUE_COMMENTS, { id: identifier, cursor });
      const issue = record(data.issue);
      const connection = record(issue?.comments);
      const nodes = connection?.nodes;
      if (!Array.isArray(nodes)) throw new Error('Linear issue comments not found');
      comments.push(
        ...nodes.flatMap((node) => {
          const comment = record(node);
          const id = stringField(comment?.id);
          const body = typeof comment?.body === 'string' ? comment.body : null;
          const createdAt = stringField(comment?.createdAt);
          return id && body !== null && createdAt ? [{ id, body, createdAt }] : [];
        }),
      );
      const pageInfo = record(connection?.pageInfo);
      if (pageInfo?.hasNextPage !== true) break;
      cursor = stringField(pageInfo.endCursor);
      if (!cursor) throw new Error('Linear issue comments pagination cursor missing');
    }
    return comments.sort((left, right) => {
      const leftDate = Date.parse(left.createdAt);
      const rightDate = Date.parse(right.createdAt);
      return (Number.isFinite(leftDate) ? leftDate : 0) - (Number.isFinite(rightDate) ? rightDate : 0);
    });
  }

  async issue(identifier: string): Promise<{ identifier: string; title: string; description: string }> {
    const data = await request(this.fetchFn, this.apiKey, GET_ISSUE, { id: identifier });
    const issue = record(data.issue);
    const resultIdentifier = stringField(issue?.identifier);
    const title = stringField(issue?.title);
    const description = typeof issue?.description === 'string' ? issue.description : '';
    if (!resultIdentifier || !title) throw new Error('Linear issue not found');
    return { identifier: resultIdentifier, title, description };
  }
}
