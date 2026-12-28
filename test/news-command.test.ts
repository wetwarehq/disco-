import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageFlags, type ChatInputCommandInteraction } from 'discord.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { COMMANDS } from '../src/discord/commands.js';
import { BotClient } from '../src/discord/gateway.js';
import { parseFleet } from '../src/fleet/config.js';
import { createHttpServer } from '../src/http/server.js';
import { resolveFeeds, UpdateLoopService } from '../src/updates/index.js';
import { UpdatesStore } from '../src/updates/store.js';
import type { UpdateFeedConfig } from '../src/updates/types.js';

const HOOK_TOKEN = 'test-hook-token';
const FEED_URL = 'https://example.com/releases.atom';

function atom(count: number, title = (n: number) => `v1.${n}.0`): string {
  const entries = Array.from({ length: count }, (_, i) => {
    const n = i + 1;
    return `<entry><id>tag:example.com,2026:${n}</id><updated>2026-12-${String(n).padStart(2, '0')}T10:00:00Z</updated>
      <link href="https://example.com/releases/${n}"/><title>${title(n)}</title><content type="html">Notes for ${title(n)}</content></entry>`;
  });
  return `<feed xmlns="http://www.w3.org/2005/Atom"><title>Releases</title>${entries.join('')}</feed>`;
}

const dirs: string[] = [];
const services: UpdateLoopService[] = [];
const servers: Server[] = [];

function makeService(
  feeds: UpdateFeedConfig[],
  body: string,
  extra: Partial<ConstructorParameters<typeof UpdateLoopService>[0]> = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'disco-news-'));
  dirs.push(dir);
  const fetchFn = vi.fn(async () => new Response(body)) as unknown as typeof fetch;
  const svc = new UpdateLoopService({
    store: new UpdatesStore(join(dir, 'updates.db')),
    feeds: resolveFeeds({ feeds }),
    fetchFn,
    now: () => Date.parse('2026-12-28T00:00:00Z'),
    random: () => 0,
    ...extra,
  });
  services.push(svc);
  return { svc, fetchFn: fetchFn as unknown as ReturnType<typeof vi.fn> };
}

/** Runs `/news` through the gateway handler and records every way the bot could answer. */
async function runNews(updates: UpdateLoopService | null, limit: number | null = null) {
  const bot = new BotClient({ name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] }, () => {});
  (bot as unknown as { updates: UpdateLoopService | null }).updates = updates;
  const reply = vi.fn(async (_payload: { content: string; flags?: number }) => {});
  const deferReply = vi.fn(async (_payload: { flags?: number }) => {});
  const editReply = vi.fn(async (_payload: { content: string }) => {});
  const followUp = vi.fn(async (_payload: { content: string; flags?: number }) => {});
  const channelSend = vi.fn(async () => {});
  const interaction = {
    commandName: 'news',
    user: { id: '1' },
    guildId: '1',
    channel: { send: channelSend },
    options: { getInteger: (name: string) => (name === 'limit' ? limit : null) },
    reply,
    deferReply,
    editReply,
    followUp,
  };
  await (bot as unknown as { handleNewsCommand(i: ChatInputCommandInteraction): Promise<void> }).handleNewsCommand(
    interaction as unknown as ChatInputCommandInteraction,
  );
  const text = [...editReply.mock.calls, ...followUp.mock.calls].map(([payload]) => payload.content).join('\n');
  return { reply, deferReply, editReply, followUp, channelSend, text };
}

const rows = (text: string) => text.split('\n').filter((line) => /^- \d{4}-\d{2}-\d{2} · /.test(line));

async function listenHook(updates: UpdateLoopService | null) {
  const notify = vi.fn(async () => {});
  const notifyFile = vi.fn(async () => {});
  const server = createHttpServer({
    token: 'test-http-token',
    fleet: parseFleet({ bots: [{ name: 'disco', tokenEnv: 'TOKEN', role: 'r', channels: [] }] }),
    answer: async () => ({ text: 'stub' }),
    hook: {
      token: HOOK_TOKEN,
      research: null,
      analyze: null,
      linear: null,
      builds: null,
      recurse: null,
      openRecurseThread: null,
      image: null,
      video: null,
      canNotify: vi.fn(async () => true),
      rubric: null,
      listRubrics: null,
      notify,
      notifyFile,
      updates,
    },
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (body: unknown) =>
    fetch(`${url}/hook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${HOOK_TOKEN}` },
      body: JSON.stringify(body),
    });
  return { post, notify, notifyFile };
}

afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve));
  for (const svc of services.splice(0)) await svc.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('/news in Discord', () => {
  it('1: is offered with the 🗞️ description and only an optional limit', () => {
    const news = COMMANDS.find((command) => command.name === 'news')!;
    expect(news.description).toMatch(/^🗞️ /);
    expect(news.options).toHaveLength(1);
    expect(news.options![0]).toMatchObject({ name: 'limit', required: false, min_value: 1, max_value: 25 });
  });

  it('2: answers with one private reply headed 🗞️ News', async () => {
    const { svc } = makeService([{ id: 'helix', url: FEED_URL }], atom(4));
    await svc.tick();
    const { reply, deferReply, editReply, followUp, text } = await runNews(svc);
    expect(deferReply).toHaveBeenCalledExactlyOnceWith({ flags: MessageFlags.Ephemeral });
    expect(editReply).toHaveBeenCalledOnce();
    expect(reply).not.toHaveBeenCalled();
    expect(followUp).not.toHaveBeenCalled();
    expect(text.startsWith('## 🗞️ News')).toBe(true);
    expect(editReply.mock.calls[0]![0]).toMatchObject({ allowedMentions: { parse: [] } });
  });

  it('3: puts the summary before a dated list with linked titles', async () => {
    const chatFn = (async () =>
      Response.json({ choices: [{ message: { content: 'Four releases shipped this month.' } }] })) as unknown as typeof fetch;
    const { svc } = makeService([{ id: 'helix', url: FEED_URL }], atom(4), { openrouterApiKey: 'key', model: 'test/model', chatFn });
    await svc.tick();
    const { text } = await runNews(svc);
    expect(text.indexOf('Four releases shipped this month.')).toBeGreaterThan(0);
    expect(text.indexOf('Four releases shipped this month.')).toBeLessThan(text.indexOf('- 2026-12-04'));
    expect(rows(text)[0]).toBe('- 2026-12-04 · **helix** · [v1.4.0](<https://example.com/releases/4>)');
  });

  it('3: shows the list alone when no summary model is configured', async () => {
    const { svc } = makeService([{ id: 'helix', url: FEED_URL }], atom(2));
    await svc.tick();
    const { text } = await runNews(svc);
    expect(text.split('\n').slice(0, 3)).toEqual(['## 🗞️ News', '', '- 2026-12-02 · **helix** · [v1.2.0](<https://example.com/releases/2>)']);
  });

  it('4: limit caps the number of rows', async () => {
    const { svc } = makeService([{ id: 'helix', url: FEED_URL }], atom(12));
    await svc.tick();
    expect(rows((await runNews(svc, 3)).text)).toHaveLength(3);
    expect(rows((await runNews(svc)).text)).toHaveLength(10);
    expect(rows((await runNews(svc, 25)).text)).toHaveLength(12);
  });

  it('5: neither the command nor the loop posts to the channel or polls on demand', async () => {
    const { svc, fetchFn } = makeService([{ id: 'helix', url: FEED_URL }], atom(3));
    await svc.tick();
    expect(fetchFn).toHaveBeenCalledOnce();
    const { channelSend } = await runNews(svc);
    expect(channelSend).not.toHaveBeenCalled();
    expect(fetchFn).toHaveBeenCalledOnce();
    const hook = await listenHook(svc);
    await hook.post({ cmd: 'news', args: { op: 'poll' } });
    expect(hook.notify).not.toHaveBeenCalled();
    expect(hook.notifyFile).not.toHaveBeenCalled();
  });

  it('6: keeps every part of a long reply private', async () => {
    const { svc } = makeService([{ id: 'helix', url: FEED_URL }], atom(25, (n) => `Release ${n} ${'x'.repeat(170)}`));
    await svc.tick();
    const { deferReply, editReply, followUp, text } = await runNews(svc, 25);
    expect(deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(followUp.mock.calls.length).toBeGreaterThan(0);
    for (const [payload] of followUp.mock.calls) {
      expect(payload.flags).toBe(MessageFlags.Ephemeral);
      expect(payload.content.length).toBeLessThanOrEqual(2000);
    }
    expect(editReply.mock.calls[0]![0].content.length).toBeLessThanOrEqual(2000);
    expect(rows(text)).toHaveLength(25);
  });

  it('7: explains privately when no feeds are configured, nothing is stored yet, or news is off', async () => {
    const none = await runNews(makeService([], atom(1)).svc);
    expect(none.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(none.text).toContain('No news feeds are configured');

    const unread = await runNews(makeService([{ id: 'helix', url: FEED_URL }], atom(1)).svc);
    expect(unread.text).toContain('No updates yet');

    const off = await runNews(null);
    expect(off.reply).toHaveBeenCalledExactlyOnceWith({
      content: 'News is turned off on this fleet.',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
    expect(off.deferReply).not.toHaveBeenCalled();
  });

  it('7: reports a private failure instead of throwing', async () => {
    const broken = { news: async () => Promise.reject(new Error('db locked')) } as unknown as UpdateLoopService;
    const { editReply } = await runNews(broken);
    expect(editReply).toHaveBeenCalledExactlyOnceWith({ content: 'News is unavailable right now.', allowedMentions: { parse: [] } });
  });

  it('8: a feed with topics only shows matching items', async () => {
    const body = atom(4, (n) => (n % 2 === 0 ? `Voice replies ${n}` : `Billing fixes ${n}`));
    const { svc } = makeService([{ id: 'helix', url: FEED_URL, topics: ['voice'] }], body);
    await svc.tick();
    const shown = rows((await runNews(svc)).text);
    expect(shown).toHaveLength(2);
    expect(shown.every((row) => row.includes('Voice replies'))).toBe(true);
  });
});

describe('/news summary map-reduce', () => {
  const twoFeeds = () => {
    const prompts: { system: string; user: string }[] = [];
    let failMap = false;
    const chatFn = (async (_input: string | URL | Request, init?: RequestInit) => {
      const { messages } = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
      const prompt = { system: messages[0]!.content, user: messages[1]!.content };
      prompts.push(prompt);
      const reduce = prompt.user.startsWith('<feed-digests>');
      if (!reduce && failMap && prompt.user.includes('Beta')) return new Response('nope', { status: 500 });
      const content = reduce ? 'Overall summary.' : `Digest of ${prompt.user.includes('Alpha') ? 'alpha' : 'beta'}.`;
      return Response.json({ choices: [{ message: { content } }] });
    }) as unknown as typeof fetch;
    const dir = mkdtempSync(join(tmpdir(), 'disco-news-'));
    dirs.push(dir);
    const fetchFn = (async (input: string | URL | Request) =>
      new Response(atom(2, (n) => `${String(input).includes('alpha') ? 'Alpha' : 'Beta'} ${n}`))) as unknown as typeof fetch;
    const svc = new UpdateLoopService({
      store: new UpdatesStore(join(dir, 'updates.db')),
      feeds: resolveFeeds({
        feeds: [
          { id: 'alpha', url: 'https://example.com/alpha.atom' },
          { id: 'beta', url: 'https://example.com/beta.atom' },
        ],
      }),
      fetchFn,
      now: () => Date.parse('2026-12-28T00:00:00Z'),
      random: () => 0,
      openrouterApiKey: 'key',
      model: 'test/model',
      chatFn,
    });
    services.push(svc);
    return { svc, prompts, fail: () => (failMap = true) };
  };

  it('digests each feed on its own, then reduces the digests into one summary', async () => {
    const { svc, prompts } = twoFeeds();
    await svc.tick();
    const report = await svc.news();
    expect(report.summary).toBe('Overall summary.');
    const maps = prompts.filter((p) => p.user.startsWith('<feed-items>'));
    expect(maps).toHaveLength(2);
    expect(maps.some((p) => p.user.includes('Alpha') && !p.user.includes('Beta'))).toBe(true);
    expect(maps.some((p) => p.user.includes('Beta') && !p.user.includes('Alpha'))).toBe(true);
    const reduce = prompts.at(-1)!;
    expect(reduce.user).toContain('[alpha] Digest of alpha.');
    expect(reduce.user).toContain('[beta] Digest of beta.');
    expect(reduce.user).not.toContain('Alpha 1');
    await svc.news();
    expect(prompts).toHaveLength(3);
  });

  it('reuses unchanged feed digests when the selection changes', async () => {
    const { svc, prompts } = twoFeeds();
    await svc.tick();
    await svc.news();
    // limit 3 drops one beta item, so only beta is digested again before the reduce.
    await svc.news({ limit: 3 });
    const extra = prompts.slice(3);
    expect(extra.filter((p) => p.user.startsWith('<feed-items>'))).toHaveLength(1);
    expect(extra.filter((p) => p.user.startsWith('<feed-digests>'))).toHaveLength(1);
  });

  it('falls back to titles for a feed whose digest fails', async () => {
    const { svc, prompts, fail } = twoFeeds();
    fail();
    await svc.tick();
    expect((await svc.news()).summary).toBe('Overall summary.');
    expect(prompts.at(-1)!.user).toMatch(/\[beta\] Beta \d; Beta \d/);
  });
});

describe('news hook', () => {
  it('reports, polls and shows feed status', async () => {
    const { svc } = makeService([{ id: 'helix', url: FEED_URL }], atom(3));
    const hook = await listenHook(svc);

    const polled = (await (await hook.post({ cmd: 'news', args: { op: 'poll' } })).json()) as Record<string, unknown>;
    expect(polled).toMatchObject({ ok: true, polled: 1, added: 3, output: 'Polled 1 feed(s), 3 new update(s).' });

    const report = (await (await hook.post({ cmd: 'news', args: { limit: 2 } })).json()) as { output: string; items: unknown[] };
    expect(report.items).toHaveLength(2);
    expect(rows(report.output)).toHaveLength(2);

    const status = (await (await hook.post({ cmd: 'news', args: { op: 'status' } })).json()) as { output: string };
    expect(status.output).toContain('| Feed | Last read | Failures | Last error |');
    expect(status.output).toContain('| helix | 2026-12-28T00:00:00.000Z | 0 |  |');
  });

  it('rejects bad input and a fleet without news', async () => {
    const hook = await listenHook(makeService([{ id: 'helix', url: FEED_URL }], atom(1)).svc);
    expect((await hook.post({ cmd: 'news', args: { limit: 99 } })).status).toBe(400);
    expect((await hook.post({ cmd: 'news', args: { op: 'delete' } })).status).toBe(400);
    expect((await (await listenHook(null)).post({ cmd: 'news' })).status).toBe(503);
  });
});
