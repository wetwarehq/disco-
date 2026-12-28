import { describe, expect, it } from 'vitest';
import {
  LINEAR_INTENT_PROMPT,
  parseLinearWritePlan,
  planLinearWrites,
} from '../src/tools/linear-intent.js';

const prompt = `You convert one Discord request into Linear write operations for disco. Reply with JSON only: no prose, no code fence.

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

describe('Linear intent planner', () => {
  it('passes the verbatim system prompt and formats the requester context', async () => {
    const fetchFn: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { model: string; temperature: number; messages: { role: string; content: string }[] };
      expect(body.model).toBe('openai/gpt-test');
      expect(body.temperature).toBe(0);
      expect(body.messages).toEqual([
        { role: 'system', content: prompt },
        { role: 'user', content: 'TODAY: 2027-01-03\nREQUESTER: Alex\nREQUEST: Move WET-198 to Done' },
      ]);
      return Response.json({ choices: [{ message: { content: '```json\n{"ops":[{"op":"archive","issue":"WET-198"}]}\n```' } }] });
    };

    expect(LINEAR_INTENT_PROMPT).toBe(prompt);
    await expect(planLinearWrites('Move WET-198 to Done', {
      apiKey: 'test',
      model: 'openrouter/openai/gpt-test',
      today: '2027-01-03',
      requester: 'Alex',
      fetchFn,
    })).resolves.toEqual([{ op: 'archive', issue: 'WET-198' }]);
  });

  it('keeps substituted names in the prompt but validates IDs against sender text', async () => {
    const promptRequest = 'assign WET-1 to @WET-5';
    const validationText = 'assign WET-1 to';
    const fetchFn: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] };
      expect(body.messages[1]?.content).toContain(`REQUEST: ${promptRequest}`);
      return Response.json({
        choices: [{ message: { content: '{"ops":[{"op":"update","issue":"WET-5","changes":{"state":"Done"}}]}' } }],
      });
    };

    await expect(
      planLinearWrites(
        promptRequest,
        { apiKey: 'test', model: 'model', today: '2027-01-03', requester: 'Alex', fetchFn },
        validationText,
      ),
    ).resolves.toBeNull();
  });

  it('accepts only strict operations with request-grounded issue IDs and known fields', () => {
    const request = 'Move WET-198 to Done and set WET-100 as its parent.';
    expect(parseLinearWritePlan('{"ops":[{"op":"update","issue":"WET-198","changes":{"state":"Done","parent":"WET-100"}}]}', request))
      .toEqual([{ op: 'update', issue: 'WET-198', changes: { state: 'Done', parent: 'WET-100' } }]);
    expect(parseLinearWritePlan('{"ops":[{"op":"archive","issue":"WET-999"}]}', request)).toBeNull();
    expect(parseLinearWritePlan('{"ops":[{"op":"update","issue":"WET-198","changes":{"wat":true}}]}', request)).toBeNull();
    expect(parseLinearWritePlan('{"ops":[{"op":"update","issue":"WET-198","changes":{"priority":"urgent"}}]}', request)).toBeNull();
    expect(parseLinearWritePlan(JSON.stringify({ ops: Array.from({ length: 6 }, () => ({ op: 'archive', issue: 'WET-198' })) }), request))
      .toBeNull();
    expect(parseLinearWritePlan('{"ops":[]}', request)).toBeNull();
    expect(parseLinearWritePlan('not json', request)).toBeNull();
  });

  it('normalizes issue and parent IDs before validation', () => {
    expect(
      parseLinearWritePlan(
        '{"ops":[{"op":"update","issue":"wet-1","changes":{"parent":"wet-2"}}]}',
        'Set WET-2 as the parent of wet-1.',
      ),
    ).toEqual([{ op: 'update', issue: 'WET-1', changes: { parent: 'WET-2' } }]);
  });

  it('falls through on planner network or response failures', async () => {
    const options = { apiKey: 'test', model: 'model', today: '2027-01-03', requester: 'Alex' };
    await expect(planLinearWrites('Close WET-198', {
      ...options,
      fetchFn: (async () => { throw new Error('offline'); }) as typeof fetch,
    })).resolves.toBeNull();
    await expect(planLinearWrites('Close WET-198', {
      ...options,
      fetchFn: (async () => Response.json({ choices: [] })) as typeof fetch,
    })).resolves.toBeNull();
  });
});
