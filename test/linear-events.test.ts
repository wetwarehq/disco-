import { describe, expect, it } from 'vitest';
import { formatLinearEvent } from '../src/integrations/linear-events.js';

describe('formatLinearEvent', () => {
  it('formats issue creation, state changes, and new comments', () => {
    expect(
      formatLinearEvent({
        type: 'Issue',
        action: 'create',
        actor: { name: 'Ari' },
        data: { identifier: 'WET-123', title: 'A new issue', url: 'https://linear.app/issue/WET-123' },
      }),
    ).toBe('**WET-123** created by Ari: A new issue <https://linear.app/issue/WET-123>');

    expect(
      formatLinearEvent({
        type: 'Issue',
        action: 'update',
        updatedFrom: { stateId: 'old-state' },
        actor: { name: 'Ari' },
        data: {
          identifier: 'WET-123',
          title: 'A new issue',
          url: 'https://linear.app/issue/WET-123',
          state: { name: 'Done' },
        },
      }),
    ).toBe('**WET-123** → Done: A new issue <https://linear.app/issue/WET-123>');

    expect(
      formatLinearEvent({
        type: 'Comment',
        action: 'create',
        actor: { name: 'Ari' },
        data: {
          issue: { identifier: 'WET-123' },
          body: 'A comment',
          url: 'https://linear.app/comment/1',
        },
      }),
    ).toBe('**WET-123** comment by Ari: A comment <https://linear.app/comment/1>');
  });

  it('ignores unsupported events and issue updates without state changes', () => {
    expect(formatLinearEvent({ type: 'IssueLabel', action: 'create', data: {} })).toBeNull();
    expect(formatLinearEvent({ type: 'Issue', action: 'update', updatedFrom: { title: 'old' }, data: {} })).toBeNull();
  });

  it('neutralizes mentions and caps collapsed comment text', () => {
    const formatted = formatLinearEvent({
      type: 'Comment',
      action: 'create',
      actor: { name: '@everyone' },
      data: { issue: { identifier: 'WET-1' }, body: `  ${'@here  '.repeat(60)}  `, url: 'https://linear.app/comment/1' },
    })!;
    expect(formatted).not.toContain('@everyone');
    expect(formatted).not.toContain('@here');
    const body = formatted.split(': ')[1]!.split(' <')[0]!;
    expect(body.endsWith('…')).toBe(true);
    expect(Array.from(body.slice(0, -1)).length).toBeLessThanOrEqual(300);
  });
});
