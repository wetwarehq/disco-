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

const ISSUE_IDENTITY = `query($id: String!) {
  issue(id: $id) { id identifier url team { key } }
}`;

const ISSUE_VIEW = `query($id: String!) {
  issue(id: $id) {
    id identifier title url description archivedAt dueDate estimate priority priorityLabel
    team { key }
    state { name }
    assignee { name displayName }
    labels(first: 100) { nodes { name } }
    project { name }
    cycle { number }
    parent { identifier }
    children(first: 100) { nodes { identifier title state { name } } }
    comments(first: 10) { nodes { id url body createdAt user { name displayName } } }
    attachments(first: 100) { nodes { title url } }
  }
}`;

const SEARCH_ISSUES = `query($term: String!, $filter: IssueFilter, $first: Int!) {
  searchIssues(term: $term, filter: $filter, first: $first) {
    nodes { identifier title url state { name } assignee { name displayName } priorityLabel }
  }
}`;

const LIST_ISSUES = `query($filter: IssueFilter, $first: Int!) {
  issues(filter: $filter, first: $first, orderBy: updatedAt) {
    nodes { identifier title url state { name } assignee { name displayName } priorityLabel }
  }
}`;

const GET_STATES = `query($team: String!, $first: Int!) {
  workflowStates(filter: { team: { key: { eq: $team } } }, first: $first) { nodes { id name } }
}`;

const GET_ACTIVE_USERS = `query($first: Int!) {
  users(filter: { active: { eq: true } }, first: $first) { nodes { id name displayName email active } }
}`;

const GET_LABELS = `query($filter: IssueLabelFilter, $first: Int!) {
  issueLabels(filter: $filter, first: $first) { nodes { id name team { key } } }
}`;

const GET_PROJECTS = `query($filter: ProjectFilter, $first: Int!) {
  projects(filter: $filter, first: $first, orderBy: updatedAt) {
    nodes { id name state progress lead { name displayName } targetDate url }
  }
}`;

const GET_CYCLES = `query($filter: CycleFilter, $first: Int!) {
  cycles(filter: $filter, first: $first) {
    nodes { id number name startsAt endsAt isActive progress }
  }
}`;

const GET_DOCUMENTS = `query($filter: DocumentFilter, $first: Int!) {
  documents(filter: $filter, first: $first, orderBy: updatedAt) {
    nodes { title url project { name } updatedAt }
  }
}`;

const GET_COMMENT = `query($id: String, $hash: String) {
  comment(id: $id, hash: $hash) { id url }
}`;

const UPDATE_ISSUE = `mutation($id: String!, $input: IssueUpdateInput!) {
  issueUpdate(id: $id, input: $input) { success issue { identifier url } }
}`;

const UPDATE_COMMENT = `mutation($id: String!, $input: CommentUpdateInput!) {
  commentUpdate(id: $id, input: $input) { success comment { url } }
}`;

const ARCHIVE_ISSUE = `mutation($id: String!) {
  issueArchive(id: $id) { success entity { identifier url } }
}`;

const UNARCHIVE_ISSUE = `mutation($id: String!) {
  issueUnarchive(id: $id) { success entity { identifier url } }
}`;

const VIEWER_ID = `query { viewer { id } }`;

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

export interface IssueChanges {
  title?: string;
  description?: string;
  state?: string;
  assignee?: string | null;
  priority?: 0 | 1 | 2 | 3 | 4;
  addLabels?: string[];
  removeLabels?: string[];
  project?: string | null;
  cycle?: number | null;
  dueDate?: string | null;
  estimate?: number | null;
  parent?: string | null;
}

export interface IssueView {
  identifier: string;
  title: string;
  url: string;
  description: string;
  state: string;
  assignee: string | null;
  priority: string;
  labels: string[];
  project: string | null;
  cycle: number | null;
  dueDate: string | null;
  estimate: number | null;
  parent: string | null;
  archived: boolean;
  children: { identifier: string; title: string; state: string }[];
  comments: { id: string; url: string; author: string; body: string; createdAt: string }[];
  attachments: { title: string; url: string }[];
}

export interface IssueRow {
  identifier: string;
  title: string;
  url: string;
  state: string;
  assignee: string | null;
  priority: string;
}

export class LinearResolveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LinearResolveError';
  }
}

type IssueIdentity = { id: string; identifier: string; url: string; teamKey: string };
type ResolvedUser = { id: string; label: string };
type ResolvedNamedEntity = { id: string; name: string };

function nodes(value: unknown): Record<string, unknown>[] {
  const list = record(value)?.nodes;
  return Array.isArray(list) ? list.map(record).filter((item): item is Record<string, unknown> => item !== null) : [];
}

function displayName(value: Record<string, unknown> | null): string | null {
  return stringField(value?.displayName) ?? stringField(value?.name);
}

function userChoice(value: Record<string, unknown>): string {
  const name = displayName(value) ?? stringField(value.email) ?? 'Unknown';
  const email = stringField(value.email);
  return email && !eqIgnoreCase(name, email) ? `${name} <${email}>` : name;
}

function nameOptions(values: string[]): string {
  const options = [...new Set(values.filter(Boolean))].slice(0, 15);
  return options.length ? options.join(', ') : '(none)';
}

function resolveMessage(kind: string, value: string, choices: string[], detail = ''): string {
  return `No ${kind} "${value}"${detail ? ` ${detail}` : ''}. Options: ${nameOptions(choices)}`;
}

function ambiguousMessage(kind: string, value: string, choices: string[]): string {
  return `Ambiguous ${kind} "${value}". Options: ${nameOptions(choices)}`;
}

function eqIgnoreCase(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function pageLimit(value: number | undefined, defaultValue: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return defaultValue;
  return Math.max(1, Math.min(max, Math.trunc(value)));
}

function priorityLabel(value: unknown, label: unknown): string {
  return (
    stringField(label) ??
    (typeof value === 'number' ? ['None', 'Urgent', 'High', 'Medium', 'Low'][value] ?? 'None' : 'None')
  );
}

function issueRow(value: Record<string, unknown>): IssueRow | null {
  const identifier = stringField(value.identifier);
  const title = stringField(value.title);
  const url = stringField(value.url);
  if (!identifier || !title || !url) return null;
  return {
    identifier,
    title,
    url,
    state: stringField(record(value.state)?.name) ?? 'Unknown',
    assignee: displayName(record(value.assignee)),
    priority: priorityLabel(value.priority, value.priorityLabel),
  };
}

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

  async comment(identifier: string, body: string, parent?: string): Promise<{ url: string }> {
    const issueData = await request(this.fetchFn, this.apiKey, FIND_ISSUE, { id: identifier });
    const issueId = stringField(record(issueData.issue)?.id);
    if (!issueId) throw new Error('Linear issue not found');

    const parentId = parent ? await this.resolveCommentId(parent) : undefined;
    const input: Record<string, unknown> = { issueId, body, ...(parentId ? { parentId } : {}) };
    const data = await request(this.fetchFn, this.apiKey, CREATE_COMMENT, { input });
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

  async view(identifier: string): Promise<IssueView> {
    const data = await request(this.fetchFn, this.apiKey, ISSUE_VIEW, { id: identifier });
    const issue = record(data.issue);
    const resultIdentifier = stringField(issue?.identifier);
    const title = stringField(issue?.title);
    const url = stringField(issue?.url);
    if (!issue || !resultIdentifier || !title || !url) throw new Error('Linear issue not found');
    const state = record(issue.state);
    const labels = nodes(issue.labels).flatMap((label) => (stringField(label.name) ? [stringField(label.name)!] : []));
    const children = nodes(issue.children).flatMap((child) => {
      const childIdentifier = stringField(child.identifier);
      const childTitle = stringField(child.title);
      return childIdentifier && childTitle
        ? [{ identifier: childIdentifier, title: childTitle, state: stringField(record(child.state)?.name) ?? 'Unknown' }]
        : [];
    });
    const comments = nodes(issue.comments)
      .flatMap((comment) => {
        const id = stringField(comment.id);
        const commentUrl = stringField(comment.url);
        const createdAt = stringField(comment.createdAt);
        return id && commentUrl && createdAt
          ? [{
              id,
              url: commentUrl,
              author: displayName(record(comment.user)) ?? 'Unknown',
              body: typeof comment.body === 'string' ? comment.body : '',
              createdAt,
            }]
          : [];
      })
      .sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt));
    const attachments = nodes(issue.attachments).flatMap((attachment) => {
      const attachmentTitle = stringField(attachment.title);
      const attachmentUrl = stringField(attachment.url);
      return attachmentTitle && attachmentUrl ? [{ title: attachmentTitle, url: attachmentUrl }] : [];
    });
    return {
      identifier: resultIdentifier,
      title,
      url,
      description: typeof issue.description === 'string' ? issue.description : '',
      state: stringField(state?.name) ?? 'Unknown',
      assignee: displayName(record(issue.assignee)),
      priority: priorityLabel(issue.priority, issue.priorityLabel),
      labels,
      project: stringField(record(issue.project)?.name),
      cycle: typeof record(issue.cycle)?.number === 'number' ? (record(issue.cycle)!.number as number) : null,
      dueDate: stringField(issue.dueDate),
      estimate: typeof issue.estimate === 'number' ? issue.estimate : null,
      parent: stringField(record(issue.parent)?.identifier),
      archived: issue.archivedAt !== null && issue.archivedAt !== undefined,
      children,
      comments,
      attachments,
    };
  }

  async search(q: {
    term?: string;
    team?: string;
    state?: string;
    assignee?: string;
    label?: string;
    limit?: number;
  }): Promise<IssueRow[]> {
    const limit = pageLimit(q.limit, 10, 25);
    const filter: Record<string, unknown> = {};
    if (q.team?.trim()) filter.team = { key: { eq: q.team.trim() } };
    if (q.state?.trim()) filter.state = { name: { eqIgnoreCase: q.state.trim() } };
    if (q.assignee?.trim()) {
      const assignee = q.assignee.trim();
      filter.assignee = assignee.startsWith('id:')
        ? { id: { eq: assignee.slice(3) } }
        : {
            or: [
              { name: { eqIgnoreCase: assignee } },
              { displayName: { eqIgnoreCase: assignee } },
              { email: { eqIgnoreCase: assignee } },
            ],
          };
    }
    if (q.label?.trim()) filter.labels = { some: { name: { eqIgnoreCase: q.label.trim() } } };
    const term = q.term?.trim();
    const data = term
      ? await request(this.fetchFn, this.apiKey, SEARCH_ISSUES, { term, filter, first: limit })
      : await request(this.fetchFn, this.apiKey, LIST_ISSUES, { filter, first: limit });
    const connection = term ? data.searchIssues : data.issues;
    return nodes(connection).flatMap((item) => {
      const row = issueRow(item);
      return row ? [row] : [];
    });
  }

  async update(identifier: string, changes: IssueChanges): Promise<{ identifier: string; url: string; summary: string[] }> {
    const hasChanges = Object.entries(changes).some(([key, value]) =>
      value !== undefined && (!['addLabels', 'removeLabels'].includes(key) || (Array.isArray(value) && value.length > 0)),
    );
    if (!hasChanges) throw new Error('nothing to change');
    const issue = await this.issueIdentity(identifier);
    const input: Record<string, unknown> = {};
    const summary: string[] = [];
    if (changes.title !== undefined) {
      input.title = changes.title;
      summary.push(`title → ${changes.title}`);
    }
    if (changes.description !== undefined) {
      input.description = changes.description;
      summary.push('description updated');
    }
    if (changes.state !== undefined) {
      const state = await this.resolveState(issue.teamKey, changes.state);
      input.stateId = state.id;
      summary.push(`status → ${state.name}`);
    }
    if (changes.assignee !== undefined) {
      const assignee = changes.assignee === null ? null : await this.resolveAssignee(changes.assignee);
      input.assigneeId = assignee?.id ?? null;
      summary.push(`assignee → ${assignee?.label ?? 'none'}`);
    }
    if (changes.priority !== undefined) {
      if (![0, 1, 2, 3, 4].includes(changes.priority)) throw new Error('invalid priority');
      input.priority = changes.priority;
      summary.push(`priority → ${priorityLabel(changes.priority, null)}`);
    }
    if ((changes.addLabels?.length ?? 0) > 0 || (changes.removeLabels?.length ?? 0) > 0) {
      const { team, workspace } = await this.issueLabels(issue.teamKey);
      const added = (changes.addLabels ?? []).map((label) => this.resolveLabel(label, issue.teamKey, team, workspace));
      const removed = (changes.removeLabels ?? []).map((label) => this.resolveLabel(label, issue.teamKey, team, workspace));
      input.addedLabelIds = added.map((label) => label.id);
      input.removedLabelIds = removed.map((label) => label.id);
      const labelSummary = [
        ...added.map((label) => `+${label.name}`),
        ...removed.map((label) => `−${label.name}`),
      ];
      if (labelSummary.length) summary.push(`labels ${labelSummary.join(' ')}`);
    }
    if (changes.project !== undefined) {
      const project = changes.project === null ? null : await this.resolveProject(changes.project);
      input.projectId = project?.id ?? null;
      summary.push(`project → ${project?.name ?? 'none'}`);
    }
    if (changes.cycle !== undefined) {
      const cycle = changes.cycle === null ? null : await this.resolveCycle(issue.teamKey, changes.cycle);
      input.cycleId = cycle?.id ?? null;
      summary.push(`cycle → ${cycle?.number ?? 'none'}`);
    }
    if (changes.dueDate !== undefined) {
      if (changes.dueDate !== null && !validDate(changes.dueDate)) throw new Error('dueDate must be YYYY-MM-DD');
      input.dueDate = changes.dueDate;
      summary.push(`due → ${changes.dueDate ?? 'none'}`);
    }
    if (changes.estimate !== undefined) {
      if (changes.estimate !== null && !Number.isInteger(changes.estimate)) throw new Error('estimate must be an integer');
      input.estimate = changes.estimate;
      summary.push(`estimate → ${changes.estimate ?? 'none'}`);
    }
    if (changes.parent !== undefined) {
      const parent = changes.parent === null ? null : await this.resolveIssue(changes.parent);
      input.parentId = parent?.id ?? null;
      summary.push(`parent → ${parent?.identifier ?? 'none'}`);
    }
    const data = await request(this.fetchFn, this.apiKey, UPDATE_ISSUE, { id: issue.id, input });
    const result = record(data.issueUpdate);
    const updatedIssue = record(result?.issue);
    const resultIdentifier = stringField(updatedIssue?.identifier);
    const url = stringField(updatedIssue?.url);
    if (result?.success !== true || !resultIdentifier || !url) throw new Error('Linear issue update failed');
    return { identifier: resultIdentifier, url, summary };
  }

  private async resolveCommentId(ref: string): Promise<string> {
    const reference = ref.trim();
    let url: URL | null = null;
    if (reference.startsWith('http://') || reference.startsWith('https://')) {
      try {
        url = new URL(reference);
      } catch {
        throw new LinearResolveError(`Invalid Linear comment reference "${ref}".`);
      }
    }
    const hash = url?.hash.match(/^#comment-([A-Za-z0-9_-]+)$/)?.[1];
    const id = url ? null : reference;
    if (
      (!url && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(reference)) ||
      (url && (url.hostname !== 'linear.app' || !hash))
    ) {
      throw new LinearResolveError(`Invalid Linear comment reference "${ref}".`);
    }
    const data = await request(this.fetchFn, this.apiKey, GET_COMMENT, { id, hash });
    const comment = record(data.comment);
    const commentId = stringField(comment?.id);
    if (!commentId) throw new LinearResolveError(`No Linear comment "${ref}". Options: (none)`);
    return commentId;
  }

  async editComment(ref: string, body: string): Promise<{ url: string }> {
    const commentId = await this.resolveCommentId(ref);
    const updated = await request(this.fetchFn, this.apiKey, UPDATE_COMMENT, {
      id: commentId,
      input: { body },
    });
    const result = record(updated.commentUpdate);
    const resultUrl = stringField(record(result?.comment)?.url);
    if (result?.success !== true || !resultUrl) throw new Error('Linear comment update failed');
    return { url: resultUrl };
  }

  async archive(identifier: string): Promise<{ identifier: string; url: string }> {
    return this.setArchived(identifier, ARCHIVE_ISSUE, 'issueArchive');
  }

  async unarchive(identifier: string): Promise<{ identifier: string; url: string }> {
    return this.setArchived(identifier, UNARCHIVE_ISSUE, 'issueUnarchive');
  }

  async projects(limit = 25): Promise<{ name: string; state: string; progress: number; lead: string | null; targetDate: string | null; url: string }[]> {
    const data = await request(this.fetchFn, this.apiKey, GET_PROJECTS, { filter: {}, first: pageLimit(limit, 25, 250) });
    return nodes(data.projects).flatMap((project) => {
      const name = stringField(project.name);
      const url = stringField(project.url);
      if (!name || !url) return [];
      return [{
        name,
        state: stringField(project.state) ?? 'Unknown',
        progress: typeof project.progress === 'number' ? project.progress : 0,
        lead: displayName(record(project.lead)),
        targetDate: stringField(project.targetDate),
        url,
      }];
    });
  }

  async cycles(teamKey: string): Promise<{ number: number; name: string | null; startsAt: string; endsAt: string; active: boolean; progress: number; url?: string }[]> {
    const data = await request(this.fetchFn, this.apiKey, GET_CYCLES, {
      filter: { team: { key: { eq: teamKey } }, isPast: { eq: false } },
      first: 10,
    });
    return nodes(data.cycles).flatMap((cycle) => {
      if (typeof cycle.number !== 'number') return [];
      const startsAt = stringField(cycle.startsAt);
      const endsAt = stringField(cycle.endsAt);
      if (!startsAt || !endsAt) return [];
      const url = stringField(cycle.url);
      return [{
        number: cycle.number,
        name: stringField(cycle.name),
        startsAt,
        endsAt,
        active: cycle.isActive === true,
        progress: typeof cycle.progress === 'number' ? cycle.progress : 0,
        ...(url ? { url } : {}),
      }];
    });
  }

  async docs(term?: string, limit = 15): Promise<{ title: string; url: string; project: string | null; updatedAt: string }[]> {
    const filter = term?.trim() ? { title: { containsIgnoreCase: term.trim() } } : {};
    const data = await request(this.fetchFn, this.apiKey, GET_DOCUMENTS, {
      filter,
      first: pageLimit(limit, 15, 250),
    });
    return nodes(data.documents).flatMap((document) => {
      const title = stringField(document.title);
      const url = stringField(document.url);
      const updatedAt = stringField(document.updatedAt);
      return title && url && updatedAt
        ? [{ title, url, project: stringField(record(document.project)?.name), updatedAt }]
        : [];
    });
  }

  async userForDiscord(name: string): Promise<{ id: string; name: string } | null> {
    const users = await this.activeUsers();
    const matches = users.filter((user) => {
      const values = [
        stringField(user.name),
        stringField(user.displayName),
        stringField(user.email)?.split('@', 1)[0] ?? null,
      ].filter((value): value is string => value !== null);
      return values.some((value) => eqIgnoreCase(value, name.trim()));
    });
    const unique = [...new Map(matches.map((user) => [stringField(user.id), user])).values()];
    if (unique.length !== 1) return null;
    const user = unique[0]!;
    const id = stringField(user.id);
    const label = displayName(user);
    return id && label ? { id, name: label } : null;
  }

  async resolveUser(name: string): Promise<{ id: string; name: string }> {
    const user = await this.resolveAssignee(name);
    return { id: user.id, name: user.label };
  }

  async viewerId(): Promise<string> {
    const data = await request(this.fetchFn, this.apiKey, VIEWER_ID, {});
    const id = stringField(record(data.viewer)?.id);
    if (!id) throw new Error('Linear viewer not found');
    return id;
  }

  private async issueIdentity(identifier: string): Promise<IssueIdentity> {
    const data = await request(this.fetchFn, this.apiKey, ISSUE_IDENTITY, { id: identifier });
    const issue = record(data.issue);
    const id = stringField(issue?.id);
    const resultIdentifier = stringField(issue?.identifier);
    const url = stringField(issue?.url);
    const teamKey = stringField(record(issue?.team)?.key);
    if (!id || !resultIdentifier || !url || !teamKey) throw new LinearResolveError(`No issue "${identifier}". Options: (none)`);
    return { id, identifier: resultIdentifier, url, teamKey };
  }

  private async resolveIssue(identifier: string): Promise<{ id: string; identifier: string }> {
    if (!ISSUE_ID.test(identifier)) throw new LinearResolveError(`Invalid issue ID "${identifier}".`);
    const data = await request(this.fetchFn, this.apiKey, ISSUE_IDENTITY, { id: identifier });
    const issue = record(data.issue);
    const id = stringField(issue?.id);
    const resultIdentifier = stringField(issue?.identifier);
    if (!id || !resultIdentifier) throw new LinearResolveError(`No parent issue "${identifier}". Options: (none)`);
    return { id, identifier: resultIdentifier };
  }

  private async resolveState(teamKey: string, name: string): Promise<ResolvedNamedEntity> {
    const data = await request(this.fetchFn, this.apiKey, GET_STATES, { team: teamKey, first: 100 });
    const states = nodes(data.workflowStates).flatMap((state) => {
      const id = stringField(state.id);
      const stateName = stringField(state.name);
      return id && stateName ? [{ id, name: stateName }] : [];
    });
    const matches = states.filter((state) => eqIgnoreCase(state.name, name.trim()));
    if (matches.length === 0) {
      throw new LinearResolveError(resolveMessage('status', name, states.map((state) => state.name), `in ${teamKey}`));
    }
    if (matches.length > 1) throw new LinearResolveError(ambiguousMessage('status', name, matches.map((state) => state.name)));
    return matches[0]!;
  }

  private async activeUsers(): Promise<Record<string, unknown>[]> {
    const data = await request(this.fetchFn, this.apiKey, GET_ACTIVE_USERS, { first: 250 });
    return nodes(data.users).filter((user) => user.active === true);
  }

  private async resolveAssignee(name: string): Promise<ResolvedUser> {
    const users = await this.activeUsers();
    const idSelector = name.startsWith('id:') ? name.slice(3) : null;
    const matches = users.filter((user) =>
      idSelector
        ? stringField(user.id) === idSelector
        : [stringField(user.name), stringField(user.displayName), stringField(user.email)].some(
            (value) => value !== null && eqIgnoreCase(value, name.trim()),
          ),
    );
    const unique = [...new Map(matches.map((user) => [stringField(user.id), user])).values()];
    const options = users.map(userChoice);
    if (unique.length === 0) throw new LinearResolveError(resolveMessage('assignee', name, options));
    if (unique.length > 1) {
      throw new LinearResolveError(ambiguousMessage('assignee', name, unique.map(userChoice)));
    }
    const user = unique[0]!;
    const id = stringField(user.id);
    const label = displayName(user) ?? stringField(user.email);
    if (!id || !label) throw new Error('Linear returned an invalid user');
    return { id, label };
  }

  private async issueLabels(teamKey: string): Promise<{ team: ResolvedNamedEntity[]; workspace: ResolvedNamedEntity[] }> {
    const [teamData, workspaceData] = await Promise.all([
      request(this.fetchFn, this.apiKey, GET_LABELS, {
        filter: { team: { key: { eq: teamKey } } },
        first: 250,
      }),
      request(this.fetchFn, this.apiKey, GET_LABELS, { filter: { team: { null: true } }, first: 250 }),
    ]);
    const mapLabels = (data: Record<string, unknown>) =>
      nodes(data.issueLabels).flatMap((label) => {
        const id = stringField(label.id);
        const name = stringField(label.name);
        return id && name ? [{ id, name }] : [];
      });
    return { team: mapLabels(teamData), workspace: mapLabels(workspaceData) };
  }

  private resolveLabel(
    name: string,
    teamKey: string,
    team: ResolvedNamedEntity[],
    workspace: ResolvedNamedEntity[],
  ): ResolvedNamedEntity {
    const teamMatches = team.filter((label) => eqIgnoreCase(label.name, name.trim()));
    if (teamMatches.length === 1) return teamMatches[0]!;
    if (teamMatches.length > 1) {
      throw new LinearResolveError(ambiguousMessage('label', name, teamMatches.map((label) => label.name)));
    }
    const workspaceMatches = workspace.filter((label) => eqIgnoreCase(label.name, name.trim()));
    if (workspaceMatches.length === 1) return workspaceMatches[0]!;
    if (workspaceMatches.length > 1) {
      throw new LinearResolveError(ambiguousMessage('label', name, workspaceMatches.map((label) => label.name)));
    }
    throw new LinearResolveError(
      resolveMessage('label', name, [...team, ...workspace].map((label) => label.name), `in ${teamKey}`),
    );
  }

  private async resolveProject(name: string): Promise<ResolvedNamedEntity> {
    const data = await request(this.fetchFn, this.apiKey, GET_PROJECTS, {
      filter: { name: { eqIgnoreCase: name.trim() } },
      first: 100,
    });
    const matches = nodes(data.projects).flatMap((project) => {
      const id = stringField(project.id);
      const projectName = stringField(project.name);
      return id && projectName ? [{ id, name: projectName }] : [];
    });
    if (matches.length === 1) return matches[0]!;
    if (matches.length > 1) throw new LinearResolveError(ambiguousMessage('project', name, matches.map((project) => project.name)));
    const all = await request(this.fetchFn, this.apiKey, GET_PROJECTS, { filter: {}, first: 25 });
    throw new LinearResolveError(resolveMessage('project', name, nodes(all.projects).flatMap((project) => {
      const projectName = stringField(project.name);
      return projectName ? [projectName] : [];
    })));
  }

  private async resolveCycle(teamKey: string, number: number): Promise<{ id: string; number: number }> {
    if (!Number.isInteger(number)) throw new Error('cycle must be an integer');
    const data = await request(this.fetchFn, this.apiKey, GET_CYCLES, {
      filter: { team: { key: { eq: teamKey } }, number: { eq: number } },
      first: 10,
    });
    const matches = nodes(data.cycles).flatMap((cycle) => {
      const id = stringField(cycle.id);
      return id && typeof cycle.number === 'number' ? [{ id, number: cycle.number }] : [];
    });
    if (matches.length === 1) return matches[0]!;
    if (matches.length > 1) {
      throw new LinearResolveError(ambiguousMessage('cycle', String(number), matches.map((cycle) => String(cycle.number))));
    }
    const upcoming = await request(this.fetchFn, this.apiKey, GET_CYCLES, {
      filter: { team: { key: { eq: teamKey } }, isPast: { eq: false } },
      first: 10,
    });
    throw new LinearResolveError(resolveMessage(
      'cycle',
      String(number),
      nodes(upcoming.cycles).flatMap((cycle) => typeof cycle.number === 'number' ? [String(cycle.number)] : []),
      `in ${teamKey}`,
    ));
  }

  private async setArchived(
    identifier: string,
    query: string,
    field: 'issueArchive' | 'issueUnarchive',
  ): Promise<{ identifier: string; url: string }> {
    const issue = await this.issueIdentity(identifier);
    const data = await request(this.fetchFn, this.apiKey, query, { id: issue.id });
    const result = record(data[field]);
    const entity = record(result?.entity);
    const resultIdentifier = stringField(entity?.identifier);
    const url = stringField(entity?.url);
    if (result?.success !== true || !resultIdentifier || !url) {
      throw new Error(`Linear issue ${field === 'issueArchive' ? 'archive' : 'unarchive'} failed`);
    }
    return { identifier: resultIdentifier, url };
  }
}
