import { describe, expect, it, vi } from 'vitest';
import {
  MAX_LINEAR_DIRECTIVES,
  executeLinearDirectives,
  formatLinearTurnContext,
  parseLinearDirectives,
} from '../src/tools/linear-directives.js';
import { LinearResolveError } from '../src/tools/linear.js';
import type { LinearOps } from '../src/tools/linear-ops.js';

function fakeOps(overrides: Record<string, unknown> = {}): LinearOps {
  return {
    comment: vi.fn(async () => ({ url: 'https://linear.app/wetwarehq/issue/WET-198#comment-123' })),
    createIssue: vi.fn(async () => ({ identifier: 'WET-201', url: 'https://linear.app/wetwarehq/issue/WET-201' })),
    update: vi.fn(async () => ({
      identifier: 'WET-198',
      url: 'https://linear.app/wetwarehq/issue/WET-198',
      summary: ['status → Done'],
    })),
    editComment: vi.fn(async () => ({ url: 'https://linear.app/wetwarehq/issue/WET-198#comment-abc' })),
    archive: vi.fn(async () => ({
      identifier: 'WET-198',
      url: 'https://linear.app/wetwarehq/issue/WET-198',
      summary: ['archived'],
    })),
    unarchive: vi.fn(async () => ({
      identifier: 'WET-198',
      url: 'https://linear.app/wetwarehq/issue/WET-198',
      summary: ['unarchived'],
    })),
    ...overrides,
  } as unknown as LinearOps;
}

describe('formatLinearTurnContext', () => {
  it('describes read-write Linear directives with default team', () => {
    const context = formatLinearTurnContext('WET');
    expect(context).toContain('# Linear (read-write)');
    expect(context).toContain('default team: WET');
    expect(context).toContain('```linear');
    expect(context).toContain('never say you do not have Linear write access');
  });

  it('omits default team note when null', () => {
    const context = formatLinearTurnContext(null);
    expect(context).toContain('# Linear (read-write)');
    expect(context).not.toContain('default team:');
  });
});

describe('parseLinearDirectives', () => {
  it('returns text untouched when no linear block is present', () => {
    const input = 'Summary of WET-198 without directives.';
    expect(parseLinearDirectives(input)).toEqual({
      visible: input,
      directives: [],
      malformed: 0,
    });
  });

  it('parses comment, create, update, edit-comment, archive, unarchive and strips blocks', () => {
    const reply = [
      'Posted the summary to WET-198.',
      '',
      '```linear',
      JSON.stringify({
        op: 'comment',
        issue: 'wet-198',
        body: '**Algorithm: DISTIL Taste**\n\n1. Abstract `c = α_k(text)`\n2. Gate on `τ`',
        parent: 'https://linear.app/wetwarehq/issue/WET-198#comment-abc',
      }),
      '```',
      '',
      '```linear',
      JSON.stringify({
        ops: [
          { op: 'create', title: 'Follow-up task', description: 'Details', team: 'wet' },
          {
            op: 'update',
            issue: 'WET-198',
            changes: { state: 'In Progress', assignee: 'me', priority: 2, addLabels: ['HOMO'], dueDate: '2026-12-31' },
          },
          { op: 'edit-comment', comment: 'https://linear.app/wetwarehq/issue/WET-198#comment-abc', body: 'Edited' },
          { op: 'archive', issue: 'WET-199' },
        ],
      }),
      '```',
    ].join('\n');

    const parsed = parseLinearDirectives(reply);
    expect(parsed.visible).toBe('Posted the summary to WET-198.');
    expect(parsed.malformed).toBe(0);
    expect(parsed.directives).toEqual([
      {
        op: 'comment',
        issue: 'WET-198',
        body: '**Algorithm: DISTIL Taste**\n\n1. Abstract `c = α_k(text)`\n2. Gate on `τ`',
        parent: 'https://linear.app/wetwarehq/issue/WET-198#comment-abc',
      },
      { op: 'create', title: 'Follow-up task', description: 'Details', team: 'WET' },
      {
        op: 'update',
        issue: 'WET-198',
        changes: { state: 'In Progress', assignee: 'me', priority: 2, addLabels: ['HOMO'], dueDate: '2026-12-31' },
      },
      {
        op: 'edit-comment',
        comment: 'https://linear.app/wetwarehq/issue/WET-198#comment-abc',
        body: 'Edited',
      },
      { op: 'archive', issue: 'WET-199' },
    ]);
  });

  it('supports JSON arrays, aliases, and caps at MAX_LINEAR_DIRECTIVES', () => {
    const items = Array.from({ length: MAX_LINEAR_DIRECTIVES + 2 }, (_, idx) => ({
      op: 'unarchive',
      issue: `WET-${100 + idx}`,
    }));
    const reply = `Done.\n\n\`\`\`linear\n${JSON.stringify(items)}\n\`\`\``;
    const parsed = parseLinearDirectives(reply);
    expect(parsed.visible).toBe('Done.');
    expect(parsed.directives).toHaveLength(MAX_LINEAR_DIRECTIVES);
    expect(parsed.directives[0]).toEqual({ op: 'unarchive', issue: 'WET-100' });
    expect(parsed.directives[MAX_LINEAR_DIRECTIVES - 1]).toEqual({ op: 'unarchive', issue: 'WET-104' });
  });

  it('accepts text alias for comment body and rejects invalid ops or invalid changes', () => {
    const reply = [
      'Trying.',
      '```linear',
      '{"op":"comment","issue":"WET-198","text":"via text alias"}',
      '```',
      '```linear',
      '{"op":"delete","issue":"WET-198"}',
      '```',
      '```linear',
      '{"op":"update","issue":"WET-198","changes":{"priority":9}}',
      '```',
      '```linear',
      'not valid json',
      '```',
    ].join('\n');

    const parsed = parseLinearDirectives(reply);
    expect(parsed.visible).toBe('Trying.');
    expect(parsed.directives).toEqual([{ op: 'comment', issue: 'WET-198', body: 'via text alias' }]);
    expect(parsed.malformed).toBe(3);
  });

  it('preserves inline triple backticks inside JSON strings without breaking block matching', () => {
    const bodyWithCode = 'Example:\n```ts\nconst x = 1;\n```';
    const reply = `Posted.\n\n\`\`\`linear\n${JSON.stringify({ op: 'comment', issue: 'WET-198', body: bodyWithCode })}\n\`\`\``;
    const parsed = parseLinearDirectives(reply);
    expect(parsed.visible).toBe('Posted.');
    expect(parsed.malformed).toBe(0);
    expect(parsed.directives).toEqual([{ op: 'comment', issue: 'WET-198', body: bodyWithCode }]);
  });

  it('ignores linear examples quoted inside a larger outer code fence', () => {
    const reply = [
      'Here is an example directive:',
      '````markdown',
      '```linear',
      '{"op":"comment","issue":"WET-198","body":"literal example"}',
      '```',
      '````',
    ].join('\n');
    const parsed = parseLinearDirectives(reply);
    expect(parsed.visible).toBe(reply);
    expect(parsed.directives).toEqual([]);
    expect(parsed.malformed).toBe(0);
  });
});

describe('executeLinearDirectives', () => {
  it('executes all supported directive types and formats live links', async () => {
    const ops = fakeOps();
    const actor = { name: 'heymcee', discordId: '12345' };
    const outputs = await executeLinearDirectives(
      ops,
      actor,
      [
        { op: 'comment', issue: 'WET-198', body: 'Summary', parent: 'parent-uuid' },
        { op: 'create', title: 'New issue', description: 'Body' },
        { op: 'update', issue: 'WET-198', changes: { state: 'Done' } },
        { op: 'edit-comment', comment: 'comment-uuid', body: 'Revised' },
        { op: 'archive', issue: 'WET-198' },
        { op: 'unarchive', issue: 'WET-198' },
      ],
      { defaultTeamKey: 'WET' },
    );

    expect(ops.comment).toHaveBeenCalledWith(actor, 'WET-198', 'Summary', 'parent-uuid');
    expect(ops.createIssue).toHaveBeenCalledWith(actor, { teamKey: 'WET', title: 'New issue', description: 'Body' });
    expect(ops.update).toHaveBeenCalledWith(actor, 'WET-198', { state: 'Done' });
    expect(ops.editComment).toHaveBeenCalledWith(actor, 'comment-uuid', 'Revised');
    expect(ops.archive).toHaveBeenCalledWith(actor, 'WET-198');
    expect(ops.unarchive).toHaveBeenCalledWith(actor, 'WET-198');
    expect(outputs).toEqual([
      '**WET-198**: comment added <https://linear.app/wetwarehq/issue/WET-198#comment-123>',
      'Created **WET-201**: <https://linear.app/wetwarehq/issue/WET-201>',
      '**WET-198**: status → Done <https://linear.app/wetwarehq/issue/WET-198>',
      'Comment edited: <https://linear.app/wetwarehq/issue/WET-198#comment-abc>',
      '**WET-198**: archived <https://linear.app/wetwarehq/issue/WET-198>',
      '**WET-198**: unarchived <https://linear.app/wetwarehq/issue/WET-198>',
    ]);
  });

  it('reports missing team key, surfaces LinearResolveError, and redacts unexpected errors', async () => {
    const log = vi.fn();
    const ops = fakeOps({
      update: vi.fn(async () => {
        throw new LinearResolveError('No status "Shipped". Options: Todo, In Progress, Done');
      }),
      comment: vi.fn(async () => {
        throw new Error('Linear 503 secret-ish detail');
      }),
    });

    const outputs = await executeLinearDirectives(
      ops,
      { name: 'heymcee', discordId: '12345' },
      [
        { op: 'create', title: 'No team', description: '' },
        { op: 'update', issue: 'WET-198', changes: { state: 'Shipped' } },
        { op: 'comment', issue: 'WET-198', body: 'Hello' },
      ],
      { defaultTeamKey: null, log },
    );

    expect(outputs).toEqual([
      'Linear error: A team key is required to create an issue.',
      'Linear error: No status "Shipped". Options: Todo, In Progress, Done',
      'Linear error: **WET-198**: request failed.',
    ]);
    expect(log).toHaveBeenCalledOnce();
  });
});
