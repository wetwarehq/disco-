import { ISSUE_ID, type IssueChanges } from './linear.js';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';

export const LINEAR_INTENT_PROMPT = `You convert one Discord request into Linear write operations for disco. Reply with JSON only: no prose, no code fence.

Shape:
{"ops":[OP, ...]}
OP is one of:
{"op":"update","issue":"<ID>","changes":{...}}
{"op":"archive","issue":"<ID>"}
{"op":"unarchive","issue":"<ID>"}
{"op":"comment","issue":"<ID>","text":"<comment text>"}

"changes" may contain only the fields the request asks to change:
- "title": string
- "description": string
- "state": workflow state name as written by the user, e.g. "In Review", "Todo", "Done"
- "assignee": a person's name or email, "me" when the requester means themselves, or null to unassign
- "priority": 0 none, 1 urgent, 2 high, 3 medium, 4 low
- "addLabels", "removeLabels": arrays of label names
- "project": project name, or null to remove
- "cycle": cycle number, or null to remove
- "dueDate": "YYYY-MM-DD" (resolve relative dates against TODAY), or null to clear
- "estimate": number, or null to clear
- "parent": issue ID, or null to remove

Rules:
- Use only issue IDs that appear in REQUEST. Never invent IDs, names, labels or values.
- "close", "done", "complete", "resolve" → state "Done". "reopen" → state "Todo". "cancel" → state "Canceled". "start" → state "In Progress".
- Never delete. If asked to delete, use archive.
- If REQUEST asks a question, asks for information, or does not clearly ask to change Linear, reply {"ops":[]}.
- If REQUEST asks to summarize, draft, or synthesize content from prior conversation/context before commenting or updating, or asks to reply under an existing Linear comment, reply {"ops":[]} so the full agent handles it with conversation context.
- At most 5 ops.`;

export type LinearIntentOp =
  | { op: 'update'; issue: string; changes: IssueChanges }
  | { op: 'archive'; issue: string }
  | { op: 'unarchive'; issue: string }
  | { op: 'comment'; issue: string; text: string };

export interface LinearIntentOptions {
  apiKey: string;
  model: string;
  today: string;
  requester: string;
  fetchFn?: typeof fetch;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function keysAre(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function appearsInRequest(issue: string, request: string): boolean {
  if (!ISSUE_ID.test(issue)) return false;
  return (request.match(/\b[A-Z][A-Z0-9]*-\d+\b/gi) ?? []).some((candidate) => candidate.toUpperCase() === issue);
}

function validChanges(value: unknown, request: string): value is IssueChanges {
  const changes = record(value);
  if (!changes || Object.keys(changes).length === 0) return false;
  const allowed = [
    'title', 'description', 'state', 'assignee', 'priority', 'addLabels', 'removeLabels',
    'project', 'cycle', 'dueDate', 'estimate', 'parent',
  ];
  if (!keysAre(changes, allowed)) return false;
  if (['title', 'description', 'state'].some((key) => key in changes && typeof changes[key] !== 'string')) return false;
  if ('assignee' in changes && changes.assignee !== null && typeof changes.assignee !== 'string') return false;
  if ('priority' in changes && (!Number.isInteger(changes.priority) || Number(changes.priority) < 0 || Number(changes.priority) > 4)) {
    return false;
  }
  for (const key of ['addLabels', 'removeLabels']) {
    if (key in changes && (!Array.isArray(changes[key]) || changes[key].some((label) => typeof label !== 'string'))) return false;
  }
  if ('project' in changes && changes.project !== null && typeof changes.project !== 'string') return false;
  if ('cycle' in changes && changes.cycle !== null && (!Number.isInteger(changes.cycle) || typeof changes.cycle !== 'number')) return false;
  if ('dueDate' in changes && changes.dueDate !== null && (typeof changes.dueDate !== 'string' || !validDate(changes.dueDate))) return false;
  if ('estimate' in changes && changes.estimate !== null && (!Number.isInteger(changes.estimate) || typeof changes.estimate !== 'number')) return false;
  if ('parent' in changes && changes.parent !== null && (
    typeof changes.parent !== 'string' || !appearsInRequest(changes.parent, request)
  )) return false;
  return true;
}

export function parseLinearWritePlan(content: string, request: string, validationText = request): LinearIntentOp[] | null {
  const trimmed = content.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  let parsed: unknown;
  try {
    parsed = JSON.parse(fence?.[1] ?? trimmed);
  } catch {
    return null;
  }
  const root = record(parsed);
  if (!root || !keysAre(root, ['ops']) || !Array.isArray(root.ops) || root.ops.length === 0 || root.ops.length > 5) {
    return null;
  }
  const ops: LinearIntentOp[] = [];
  for (const value of root.ops) {
    const op = record(value);
    if (!op || typeof op.issue !== 'string') return null;
    const issue = op.issue.toUpperCase();
    if (!appearsInRequest(issue, validationText)) return null;
    if (op.op === 'update' && keysAre(op, ['op', 'issue', 'changes'])) {
      const changes = record(op.changes);
      if (changes && typeof changes.parent === 'string') changes.parent = changes.parent.toUpperCase();
      if (!validChanges(changes, validationText)) return null;
      ops.push({ op: 'update', issue, changes });
    } else if (op.op === 'archive' && keysAre(op, ['op', 'issue'])) {
      ops.push({ op: 'archive', issue });
    } else if (op.op === 'unarchive' && keysAre(op, ['op', 'issue'])) {
      ops.push({ op: 'unarchive', issue });
    } else if (op.op === 'comment' && keysAre(op, ['op', 'issue', 'text']) && typeof op.text === 'string' && op.text.trim()) {
      ops.push({ op: 'comment', issue, text: op.text });
    } else {
      return null;
    }
  }
  return ops;
}

export async function planLinearWrites(
  request: string,
  options: LinearIntentOptions,
  validationText = request,
): Promise<LinearIntentOp[] | null> {
  try {
    const response = await (options.fetchFn ?? fetch)(OPENROUTER_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${options.apiKey}` },
      body: JSON.stringify({
        model: options.model.replace(/^openrouter\//, ''),
        messages: [
          { role: 'system', content: LINEAR_INTENT_PROMPT },
          {
            role: 'user',
            content: `TODAY: ${options.today}\nREQUESTER: ${options.requester}\nREQUEST: ${request.toWellFormed()}`,
          },
        ],
        temperature: 0,
      }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) return null;
    const payload = record(await response.json());
    const choices = payload?.choices;
    const message = Array.isArray(choices) ? record(record(choices[0])?.message) : null;
    return typeof message?.content === 'string'
      ? parseLinearWritePlan(message.content, request, validationText)
      : null;
  } catch {
    return null;
  }
}
