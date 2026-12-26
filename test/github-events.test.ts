import { describe, expect, it } from 'vitest';
import { formatGitHubEvent } from '../src/integrations/github-events.js';

describe('formatGitHubEvent', () => {
  it('formats pull request opened, reopened, merged and closed events', () => {
    const payload = {
      repository: { full_name: 'wetwareorg/helix' },
      number: 12,
      pull_request: {
        number: 12,
        title: 'Add a feature',
        html_url: 'https://github.com/wetwareorg/helix/pull/12',
        user: { login: 'alice' },
      },
    };
    expect(formatGitHubEvent('pull_request', { ...payload, action: 'opened' })).toBe(
      '**wetwareorg/helix#12** PR opened by alice: Add a feature <https://github.com/wetwareorg/helix/pull/12>',
    );
    expect(formatGitHubEvent('pull_request', { ...payload, action: 'reopened' })).toBe(
      '**wetwareorg/helix#12** PR opened by alice: Add a feature <https://github.com/wetwareorg/helix/pull/12>',
    );
    expect(
      formatGitHubEvent('pull_request', {
        ...payload,
        action: 'closed',
        pull_request: { ...payload.pull_request, merged: true, merged_by: { login: 'reviewer' } },
      }),
    ).toBe('**wetwareorg/helix#12** merged by reviewer: Add a feature <https://github.com/wetwareorg/helix/pull/12>');
    expect(
      formatGitHubEvent('pull_request', {
        ...payload,
        action: 'closed',
        pull_request: { ...payload.pull_request, merged: false },
      }),
    ).toBe('**wetwareorg/helix#12** closed: Add a feature <https://github.com/wetwareorg/helix/pull/12>');
  });

  it('formats opened issues and completed failed workflows', () => {
    expect(
      formatGitHubEvent('issues', {
        action: 'opened',
        repository: { full_name: 'wetwareorg/helix' },
        issue: {
          number: 8,
          title: 'Fix docs',
          html_url: 'https://github.com/wetwareorg/helix/issues/8',
          user: { login: 'alice' },
        },
      }),
    ).toBe('**wetwareorg/helix#8** issue opened by alice: Fix docs <https://github.com/wetwareorg/helix/issues/8>');

    for (const conclusion of ['failure', 'timed_out', 'startup_failure']) {
      expect(
        formatGitHubEvent('workflow_run', {
          action: 'completed',
          repository: { full_name: 'wetwareorg/helix' },
          workflow_run: {
            name: 'Tests',
            head_branch: 'feature',
            conclusion,
            html_url: 'https://github.com/wetwareorg/helix/actions/runs/99',
          },
        }),
      ).toBe('**wetwareorg/helix** CI failed: Tests on feature <https://github.com/wetwareorg/helix/actions/runs/99>');
    }
    expect(
      formatGitHubEvent('workflow_run', {
        action: 'completed',
        repository: { full_name: 'wetwareorg/helix' },
        workflow_run: { conclusion: 'success' },
      }),
    ).toBeNull();
  });

  it('neutralizes mentions and ignores unsupported events', () => {
    const formatted = formatGitHubEvent('issues', {
      action: 'opened',
      repository: { full_name: 'wetwareorg/helix' },
      issue: { number: 1, title: '@everyone', html_url: 'https://github.com/wetwareorg/helix/issues/1', user: { login: '@here' } },
    })!;
    expect(formatted).not.toContain('@everyone');
    expect(formatted).not.toContain('@here');
    expect(formatGitHubEvent('push', {})).toBeNull();
    expect(formatGitHubEvent('pull_request', { action: 'synchronize' })).toBeNull();
  });
});
