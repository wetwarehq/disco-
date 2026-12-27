import { describe, expect, it, vi } from 'vitest';
import { LinearOps } from '../src/tools/linear-ops.js';
import type { LinearClient } from '../src/tools/linear.js';

function fakeClient(overrides: Record<string, unknown> = {}): LinearClient {
  return {
    resolveUser: vi.fn(async () => ({ id: 'mapped-id', name: 'Micah' })),
    userForDiscord: vi.fn(async () => ({ id: 'name-id', name: 'Micah' })),
    viewerId: vi.fn(async () => 'viewer-id'),
    update: vi.fn(async () => ({ identifier: 'WET-198', url: 'https://linear.app/issue/WET-198', summary: ['status → Done'] })),
    comment: vi.fn(async () => ({ url: 'https://linear.app/comment/1' })),
    archive: vi.fn(async () => ({ identifier: 'WET-198', url: 'https://linear.app/issue/WET-198' })),
    unarchive: vi.fn(async () => ({ identifier: 'WET-198', url: 'https://linear.app/issue/WET-198' })),
    editComment: vi.fn(async () => ({ url: 'https://linear.app/acme/issue/WET-198#comment-abc' })),
    ...overrides,
  } as unknown as LinearClient;
}

describe('LinearOps', () => {
  it('resolves me through the configured Discord mapping and audits updates', async () => {
    const client = fakeClient();
    const ops = new LinearOps(client, { users: { 'discord-1': 'micah@example.test' } });

    await expect(ops.update({ name: 'Micah', discordId: 'discord-1' }, 'WET-198', { state: 'Done', assignee: 'me' }))
      .resolves.toMatchObject({ identifier: 'WET-198', summary: ['status → Done'] });

    expect(client.resolveUser).toHaveBeenCalledWith('micah@example.test');
    expect(client.userForDiscord).not.toHaveBeenCalled();
    expect(client.update).toHaveBeenCalledWith('WET-198', { state: 'Done', assignee: 'id:mapped-id' });
    expect(client.comment).toHaveBeenCalledWith(
      'WET-198',
      '- status → Done\n\n— Micah (discord:discord-1) via disco',
    );
  });

  it('falls back from Discord name matching to the viewer for hook actors', async () => {
    const client = fakeClient({ userForDiscord: vi.fn(async () => null) });
    const ops = new LinearOps(client);

    await ops.update({ name: 'hook' }, 'WET-198', { assignee: 'me' });

    expect(client.userForDiscord).toHaveBeenCalledWith('hook');
    expect(client.viewerId).toHaveBeenCalledOnce();
    expect(client.update).toHaveBeenCalledWith('WET-198', { assignee: 'id:viewer-id' });
    expect(client.comment).toHaveBeenCalledWith('WET-198', '- status → Done\n\n— hook via disco');
  });

  it('resolves me by Discord name before viewer fallback and errors when unknown', async () => {
    const matched = fakeClient();
    await new LinearOps(matched).update({ name: 'Micah', discordId: 'not-configured' }, 'WET-198', { assignee: 'me' });
    expect(matched.userForDiscord).toHaveBeenCalledWith('Micah');
    expect(matched.viewerId).not.toHaveBeenCalled();
    expect(matched.update).toHaveBeenCalledWith('WET-198', { assignee: 'id:name-id' });

    const unknown = fakeClient({ userForDiscord: vi.fn(async () => null) });
    await expect(
      new LinearOps(unknown).update({ name: 'someone', discordId: 'discord-unknown' }, 'WET-198', { assignee: 'me' }),
    ).rejects.toThrow("I don't know your Linear account; name the person instead.");
  });

  it('does not use the viewer fallback for a Discord user named hook', async () => {
    const client = fakeClient({ userForDiscord: vi.fn(async () => null) });
    const ops = new LinearOps(client);

    await expect(
      ops.update({ name: 'hook', discordId: 'discord-1' }, 'WET-198', { assignee: 'me' }),
    ).rejects.toThrow("I don't know your Linear account; name the person instead.");
    expect(client.viewerId).not.toHaveBeenCalled();
  });

  it('keeps a successful write result and marks audit comment failures', async () => {
    const log = vi.fn();
    const client = fakeClient({ comment: vi.fn(async () => { throw new Error('audit unavailable'); }) });
    await expect(new LinearOps(client, { log }).archive({ name: 'Alex' }, 'WET-198')).resolves.toEqual({
      identifier: 'WET-198',
      url: 'https://linear.app/issue/WET-198',
      summary: ['archived'],
      auditFailed: true,
    });
    expect(client.comment).toHaveBeenCalledWith('WET-198', '- archived\n\n— Alex via disco');
    expect(log).toHaveBeenCalledOnce();
  });

  it('signs edited comments and notifies the configured Linear events channel', async () => {
    const client = fakeClient();
    const notify = vi.fn(async () => {});
    const ops = new LinearOps(client, { eventsChannelId: 'channel-1', notify });

    await expect(ops.editComment({ name: 'Micah' }, 'comment-ref', 'Updated body')).resolves.toEqual({
      url: 'https://linear.app/acme/issue/WET-198#comment-abc',
    });
    expect(client.editComment).toHaveBeenCalledWith('comment-ref', 'Updated body\n\n— Micah via disco');
    expect(notify).toHaveBeenCalledWith(
      'channel-1',
      '**WET-198** comment edited by Micah: https://linear.app/acme/issue/WET-198#comment-abc',
    );
  });
});
