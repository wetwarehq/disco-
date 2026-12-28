import { ISSUE_ID, LinearResolveError, type IssueChanges } from './linear.js';
import { formatWriteResult, type LinearActor, type LinearOps } from './linear-ops.js';

export type LinearDirective =
  | { op: 'comment'; issue: string; body: string; parent?: string }
  | { op: 'create'; title: string; description: string; team?: string }
  | { op: 'update'; issue: string; changes: IssueChanges }
  | { op: 'edit-comment'; comment: string; body: string }
  | { op: 'archive'; issue: string }
  | { op: 'unarchive'; issue: string };

export const MAX_LINEAR_DIRECTIVES = 5;

const TEAM_KEY = /^[A-Z][A-Z0-9]*$/;
const ALLOWED_CHANGES = [
  'title',
  'description',
  'state',
  'assignee',
  'priority',
  'addLabels',
  'removeLabels',
  'project',
  'cycle',
  'dueDate',
  'estimate',
  'parent',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeIssueId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const id = value.trim().toUpperCase();
  return ISSUE_ID.test(id) ? id : null;
}

function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function parseChanges(value: unknown): IssueChanges | null {
  if (!isRecord(value) || Object.keys(value).length === 0) return null;
  if (!Object.keys(value).every((key) => ALLOWED_CHANGES.includes(key))) return null;
  const changes: IssueChanges = {};
  if ('title' in value) {
    if (typeof value.title !== 'string') return null;
    changes.title = value.title;
  }
  if ('description' in value) {
    if (typeof value.description !== 'string') return null;
    changes.description = value.description;
  }
  if ('state' in value) {
    if (typeof value.state !== 'string') return null;
    changes.state = value.state;
  }
  if ('assignee' in value) {
    if (value.assignee !== null && typeof value.assignee !== 'string') return null;
    changes.assignee = value.assignee;
  }
  if ('priority' in value) {
    if (
      typeof value.priority !== 'number' ||
      !Number.isInteger(value.priority) ||
      value.priority < 0 ||
      value.priority > 4
    ) {
      return null;
    }
    changes.priority = value.priority as 0 | 1 | 2 | 3 | 4;
  }
  if ('addLabels' in value) {
    if (!Array.isArray(value.addLabels) || value.addLabels.some((item) => typeof item !== 'string')) return null;
    changes.addLabels = value.addLabels;
  }
  if ('removeLabels' in value) {
    if (!Array.isArray(value.removeLabels) || value.removeLabels.some((item) => typeof item !== 'string')) return null;
    changes.removeLabels = value.removeLabels;
  }
  if ('project' in value) {
    if (value.project !== null && typeof value.project !== 'string') return null;
    changes.project = value.project;
  }
  if ('cycle' in value) {
    if (value.cycle !== null && (typeof value.cycle !== 'number' || !Number.isInteger(value.cycle))) return null;
    changes.cycle = value.cycle;
  }
  if ('dueDate' in value) {
    if (value.dueDate !== null && (typeof value.dueDate !== 'string' || !validDate(value.dueDate))) return null;
    changes.dueDate = value.dueDate;
  }
  if ('estimate' in value) {
    if (value.estimate !== null && (typeof value.estimate !== 'number' || !Number.isInteger(value.estimate))) return null;
    changes.estimate = value.estimate;
  }
  if ('parent' in value) {
    if (value.parent === null) {
      changes.parent = null;
    } else {
      const parentId = normalizeIssueId(value.parent);
      if (!parentId) return null;
      changes.parent = parentId;
    }
  }
  return changes;
}

function parseSingleDirective(raw: unknown): LinearDirective | null {
  if (!isRecord(raw) || typeof raw.op !== 'string') return null;
  const op = raw.op.trim().toLowerCase();
  if (op === 'comment') {
    const issue = normalizeIssueId(raw.issue);
    const body = asNonEmptyString(raw.body ?? raw.text);
    const parent = asNonEmptyString(raw.parent ?? raw.parentId);
    if (!issue || !body) return null;
    return { op: 'comment', issue, body, ...(parent ? { parent } : {}) };
  }
  if (op === 'create' || op === 'create-issue' || op === 'create_issue' || op === 'createissue') {
    const title = asNonEmptyString(raw.title);
    if (!title) return null;
    const description = typeof raw.description === 'string' ? raw.description : '';
    const rawTeam = asNonEmptyString(raw.team ?? raw.teamKey);
    const team = rawTeam ? rawTeam.toUpperCase() : undefined;
    if (team && !TEAM_KEY.test(team)) return null;
    return { op: 'create', title, description, ...(team ? { team } : {}) };
  }
  if (op === 'update') {
    const issue = normalizeIssueId(raw.issue);
    const changes = parseChanges(raw.changes);
    if (!issue || !changes) return null;
    return { op: 'update', issue, changes };
  }
  if (op === 'edit-comment' || op === 'edit_comment' || op === 'editcomment') {
    const comment = asNonEmptyString(raw.comment ?? raw.ref);
    const body = asNonEmptyString(raw.body ?? raw.text);
    if (!comment || !body) return null;
    return { op: 'edit-comment', comment, body };
  }
  if (op === 'archive' || op === 'unarchive') {
    const issue = normalizeIssueId(raw.issue);
    if (!issue) return null;
    return { op, issue };
  }
  return null;
}

export function formatLinearTurnContext(defaultTeamKey: string | null): string {
  const teamNote = defaultTeamKey ? ` (default team: ${defaultTeamKey})` : '';
  return [
    '# Linear (read-write)',
    `Linear is connected on this fleet${teamNote}. You CAN create issues, post or reply to comments, edit comments, update issues (status, assignee, priority, labels, title, description, project, cycle, dueDate, estimate, parent), and archive/unarchive issues directly from any channel or thread — never say you do not have Linear write access.`,
    `When the user asks you to write to Linear, end your reply with one or more fenced \`linear\` JSON blocks (max ${MAX_LINEAR_DIRECTIVES} per turn) and the host will execute them on Linear and append the live links:`,
    '```linear',
    '{"op":"comment","issue":"WET-198","body":"Markdown comment text"}',
    '```',
    'Supported ops:',
    '- `{"op":"comment","issue":"WET-198","body":"...","parent":"<optional comment UUID or URL>"}`',
    '- `{"op":"create","title":"...","description":"...","team":"WET"}` (`team` optional when default team is set)',
    '- `{"op":"update","issue":"WET-198","changes":{"state":"In Progress","assignee":"me","priority":2,"addLabels":["bug"],"removeLabels":[],"title":"...","description":"...","project":"...","cycle":1,"dueDate":"YYYY-MM-DD","estimate":2,"parent":"WET-100"}}`',
    '- `{"op":"edit-comment","comment":"<comment UUID or URL>","body":"..."}`',
    '- `{"op":"archive","issue":"WET-198"}` / `{"op":"unarchive","issue":"WET-198"}`',
  ].join('\n');
}

export function parseLinearDirectives(text: string): {
  visible: string;
  directives: LinearDirective[];
  malformed: number;
} {
  const directives: LinearDirective[] = [];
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

    const linearOpen = /^[ \t]{0,3}```linear[ \t]*$/.exec(line);
    if (linearOpen) {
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
              if (directives.length >= MAX_LINEAR_DIRECTIVES) break;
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
      // Backtick info strings cannot contain backticks (CommonMark); skip inline code spans on one line.
      if (char === '~' || !line.slice(fenceOpen[0].length).includes('`')) {
        outerFence = { char, length: marker.length };
      }
    }
    kept.push(line);
  }

  if (!matched) return { visible: text, directives, malformed };
  return { visible: kept.join('\n').replace(/\n{3,}/g, '\n\n').trim(), directives, malformed };
}

export async function executeLinearDirectives(
  ops: LinearOps,
  actor: LinearActor,
  directives: LinearDirective[],
  options: {
    defaultTeamKey?: string | null;
    log?: (message: string, extra: object) => void;
  } = {},
): Promise<string[]> {
  const outputs: string[] = [];
  for (const directive of directives) {
    try {
      if (directive.op === 'comment') {
        const result = await ops.comment(actor, directive.issue, directive.body, directive.parent);
        outputs.push(`**${directive.issue}**: comment added <${result.url}>`);
      } else if (directive.op === 'create') {
        const teamKey = directive.team ?? options.defaultTeamKey;
        if (!teamKey) {
          outputs.push('Linear error: A team key is required to create an issue.');
          continue;
        }
        const result = await ops.createIssue(actor, {
          teamKey,
          title: directive.title,
          description: directive.description,
        });
        outputs.push(`Created **${result.identifier}**: <${result.url}>`);
      } else if (directive.op === 'update') {
        outputs.push(formatWriteResult(await ops.update(actor, directive.issue, directive.changes)));
      } else if (directive.op === 'edit-comment') {
        const result = await ops.editComment(actor, directive.comment, directive.body);
        outputs.push(`Comment edited: <${result.url}>`);
      } else if (directive.op === 'archive') {
        outputs.push(formatWriteResult(await ops.archive(actor, directive.issue)));
      } else {
        outputs.push(formatWriteResult(await ops.unarchive(actor, directive.issue)));
      }
    } catch (error) {
      if (error instanceof LinearResolveError) {
        outputs.push(`Linear error: ${error.message}`);
      } else {
        options.log?.('linear directive failed', {
          op: directive.op,
          ...('issue' in directive ? { issue: directive.issue } : {}),
          error: error instanceof Error ? error.message : String(error),
        });
        const target = 'issue' in directive ? `**${directive.issue}**: ` : '';
        outputs.push(`Linear error: ${target}request failed.`);
      }
    }
  }
  return outputs;
}
