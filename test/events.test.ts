import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { COMMANDS } from '../src/discord/commands.js';
import { parseFleet } from '../src/fleet/config.js';
import { createHttpServer } from '../src/http/server.js';
import {
  buildJoinedDescription,
  formatEventsTurnContext,
  formatPeopleTable,
  parseEventActionPlan,
  parseEventsDirectives,
  parsePeopleInput,
  runEventsCommand,
  scrapePeople,
} from '../src/tools/events.js';
import { LumaClient, normalizeLumaDateTime } from '../src/tools/luma.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function htmlResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}

describe('parsePeopleInput', () => {
  it('parses social handles, URLs, emails, Discord mentions, and plain names with deduplication', () => {
    const parsed = parsePeopleInput(
      '@alice, https://github.com/bob, gh:bob, linkedin.com/in/carol, bsky:dave.bsky.social, eve@wetware.xyz, <@123456789012345678>, Jane Doe',
      { '123456789012345678': { name: 'Frank', username: 'frank_d' } },
    );
    expect(parsed.map((p) => [p.platform, p.handle ?? p.email ?? p.name])).toEqual([
      ['x', 'alice'],
      ['github', 'bob'],
      ['linkedin', 'carol'],
      ['bluesky', 'dave.bsky.social'],
      ['email', 'eve@wetware.xyz'],
      ['discord', 'frank_d'],
      ['name', 'Jane Doe'],
    ]);
    expect(parsed[0]!.url).toBe('https://x.com/alice');
    expect(parsed[1]!.url).toBe('https://github.com/bob');
    expect(parsed[5]!.name).toBe('Frank');
  });

  it('splits space-separated structured handles without splitting multi-word names', () => {
    const handles = parsePeopleInput('@alice @bob https://x.com/carol');
    expect(handles).toHaveLength(3);
    expect(handles.map((p) => p.handle)).toEqual(['alice', 'bob', 'carol']);

    const singleName = parsePeopleInput('Ada Lovelace');
    expect(singleName).toHaveLength(1);
    expect(singleName[0]).toMatchObject({ platform: 'name', name: 'Ada Lovelace' });
  });

  it('parses profile URLs containing @ as web profiles and does not truncate past 12 people', () => {
    const tiktok = parsePeopleInput('https://www.tiktok.com/@jane.doe');
    expect(tiktok).toEqual([{ raw: 'https://www.tiktok.com/@jane.doe', platform: 'web', url: 'https://www.tiktok.com/@jane.doe' }]);

    const fifteen = Array.from({ length: 15 }, (_, i) => `p${i + 1}@wetware.xyz`).join(', ');
    expect(parsePeopleInput(fifteen)).toHaveLength(15);
  });
});

describe('scrapePeople', () => {
  it('scrapes X API, GitHub API, Bluesky API, and HTML profile pages and extracts public emails', async () => {
    const fetchFn: typeof fetch = async (input) => {
      const url = String(input);
      if (url.startsWith('https://api.x.com/2/users/by/username/alice')) {
        return jsonResponse({
          data: {
            username: 'alice',
            name: 'Alice Chen',
            description: 'Building bio-interfaces. Reach me at alice@wetware.xyz',
            location: 'Sydney',
            entities: { url: { urls: [{ expanded_url: 'https://alice.dev' }] } },
          },
        });
      }
      if (url === 'https://api.github.com/users/bob') {
        return jsonResponse({
          login: 'bob',
          name: 'Bob Builder',
          bio: 'Distributed systems researcher',
          company: 'Wetware',
          email: 'bob@wetware.xyz',
          html_url: 'https://github.com/bob',
        });
      }
      if (url.includes('public.api.bsky.app/xrpc/app.bsky.actor.getProfile')) {
        return jsonResponse({
          handle: 'dave.bsky.social',
          displayName: 'Dave',
          description: 'Synthetic biology & salons',
        });
      }
      if (url === 'https://carol.example/') {
        return htmlResponse(
          '<html><head><title>Carol Lin</title><meta property="og:description" content="Founder of Lab X"/></head><body><p>Hello world</p></body></html>',
        );
      }
      return new Response('not found', { status: 404 });
    };

    const parsed = parsePeopleInput('@alice, gh:bob, bsky:dave.bsky.social, https://carol.example/');
    const scraped = await scrapePeople(parsed, { xBearerToken: 'x-tok', fetchFn }, true);

    expect(scraped).toHaveLength(4);
    expect(scraped[0]).toMatchObject({
      displayName: 'Alice Chen',
      bio: 'Building bio-interfaces. Reach me at alice@wetware.xyz',
      email: 'alice@wetware.xyz',
      website: 'https://alice.dev',
      scraped: true,
      scrapeSource: 'x-api',
    });
    expect(scraped[1]).toMatchObject({
      displayName: 'Bob Builder',
      bio: 'Distributed systems researcher · Company: Wetware',
      email: 'bob@wetware.xyz',
      scraped: true,
      scrapeSource: 'github-api',
    });
    expect(scraped[2]).toMatchObject({
      displayName: 'Dave',
      bio: 'Synthetic biology & salons',
      scraped: true,
      scrapeSource: 'bluesky-api',
    });
    expect(scraped[3]).toMatchObject({
      displayName: 'Carol Lin',
      bio: 'Founder of Lab X',
      scraped: true,
      scrapeSource: 'html',
    });

    const skipped = await scrapePeople(parsed, { xBearerToken: 'x-tok', fetchFn }, false);
    expect(skipped.every((p) => p.scraped === false)).toBe(true);
  });
});

describe('DETAILS:: JOIN $context $people & runEventsCommand', () => {
  it('fast-paths bare /events to list upcoming events without calling OpenRouter', async () => {
    let openrouterCalled = false;
    const fetchFn: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('openrouter.ai')) openrouterCalled = true;
      if (url.includes('/v1/calendars/events/list')) {
        return jsonResponse({
          entries: [{ id: 'evt-1', name: 'Wetware Salon', start_at: '2026-12-30T07:00:00Z', url: 'https://lu.ma/salon' }],
          has_more: false,
        });
      }
      return jsonResponse({}, 404);
    };
    const luma = new LumaClient('k', { fetchFn });
    const res = await runEventsCommand(
      {},
      { luma, openrouterApiKey: 'or-key', model: 'google/gemini-2.5-flash', fetchFn, now: () => new Date('2026-12-28T00:00:00Z') },
    );
    expect(openrouterCalled).toBe(false);
    expect(res.action).toBe('list');
    expect(res.events).toHaveLength(1);
    expect(res.output).toContain('Wetware Salon');
  });

  it('scrapes $people, auto-retrieves channel context, joins details into Luma create, and invites scraped emails', async () => {
    let createBody: Record<string, unknown> | undefined;
    let inviteBody: Record<string, unknown> | undefined;
    let plannerUserPrompt = '';

    const fetchFn: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/v1/calendars/events/list')) {
        return jsonResponse({ entries: [], has_more: false });
      }
      if (url.startsWith('https://api.x.com/2/users/by/username/alice')) {
        return jsonResponse({
          data: {
            username: 'alice',
            name: 'Alice Chen',
            description: 'Bio-computing lead. alice@wetware.xyz',
          },
        });
      }
      if (url === 'https://api.github.com/users/bob') {
        return jsonResponse({
          login: 'bob',
          name: 'Bob Builder',
          bio: 'Compiler & MLIR hacker',
          html_url: 'https://github.com/bob',
        });
      }
      if (url === 'https://openrouter.ai/api/v1/chat/completions') {
        const body = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] };
        plannerUserPrompt = body.messages.find((m) => m.role === 'user')?.content ?? '';
        return jsonResponse({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  action: 'create',
                  name: 'Wetware Bio-Compute Salon',
                  startAt: '2026-12-30 18:00',
                  location: '123 George St, Sydney',
                  description: 'An evening on bio-computing and MLIR compilers.',
                  maxCapacity: 40,
                  inviteEmails: ['alice@wetware.xyz'],
                }),
              },
            },
          ],
        });
      }
      if (url.endsWith('/v1/events/create')) {
        createBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonResponse({ id: 'evt-joined' });
      }
      if (url.includes('/v1/events/get')) {
        return jsonResponse({
          id: 'evt-joined',
          name: 'Wetware Bio-Compute Salon',
          start_at: '2026-12-30T18:00:00+11:00',
          timezone: 'Australia/Sydney',
          url: 'https://lu.ma/bio-salon',
          description_md: String(createBody?.description_md ?? ''),
        });
      }
      if (url.endsWith('/v1/events/guests/send-invites')) {
        inviteBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonResponse({ skipped: [] });
      }
      return jsonResponse({}, 404);
    };

    const luma = new LumaClient('k', { fetchFn, defaultTimezone: 'Australia/Sydney' });
    const res = await runEventsCommand(
      {
        context: 'Create the bio-compute salon we just discussed',
        people: '@alice, gh:bob',
        channelMessages: ['michael: Let us host Wetware Bio-Compute Salon on Dec 30 at 6pm at 123 George St Sydney, cap 40'],
        memorySnippets: ['Wetware salons are hosted in Sydney (Australia/Sydney).'],
        requester: 'michael',
      },
      {
        luma,
        openrouterApiKey: 'or-key',
        model: 'google/gemini-2.5-flash',
        xBearerToken: 'x-tok',
        fetchFn,
        now: () => new Date('2026-12-28T00:00:00Z'),
      },
    );

    expect(plannerUserPrompt).toContain('Wetware Bio-Compute Salon on Dec 30');
    expect(plannerUserPrompt).toContain('Alice Chen');
    expect(plannerUserPrompt).toContain('Bob Builder');
    expect(res.action).toBe('create');
    expect(createBody?.name).toBe('Wetware Bio-Compute Salon');
    // Guaranteed JOIN of scraped people into description_md
    expect(String(createBody?.description_md)).toContain('Alice Chen');
    expect(String(createBody?.description_md)).toContain('Bob Builder');
    expect(String(createBody?.description_md)).toContain('https://x.com/alice');
    expect(String(createBody?.description_md)).toContain('https://github.com/bob');
    // Public email extracted from Alice's bio is invited automatically
    expect(inviteBody).toEqual({
      event_id: 'evt-joined',
      guests: [{ email: 'alice@wetware.xyz' }],
    });
    expect(res.invited).toBe(1);
    expect(res.unemailedPeople?.map((p) => p.handle)).toEqual(['bob']);
    expect(res.output).toContain('**People joined (2)**');
    expect(res.output).toContain('| Person | Handle / Source | Bio | Status |');
  });

  it('blocks write actions when allowWrites is false (DM temp mode)', async () => {
    const fetchFn: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/v1/calendars/events/list')) return jsonResponse({ entries: [], has_more: false });
      if (url === 'https://openrouter.ai/api/v1/chat/completions') {
        return jsonResponse({
          choices: [{ message: { content: JSON.stringify({ action: 'create', name: 'Test', startAt: '2026-12-30 18:00' }) } }],
        });
      }
      return jsonResponse({}, 404);
    };
    const luma = new LumaClient('k', { fetchFn });
    const res = await runEventsCommand(
      { context: 'create Test tomorrow 6pm', allowWrites: false },
      { luma, openrouterApiKey: 'or-key', model: 'm', fetchFn },
    );
    expect(res.ephemeral).toBe(true);
    expect(res.output).toContain('DM temp mode');
  });

  it('marks guest list responses as ephemeral', async () => {
    const fetchFn: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/v1/calendars/events/list')) return jsonResponse({ entries: [], has_more: false });
      if (url.includes('/v1/events/guests/list')) {
        return jsonResponse({
          entries: [{ id: 'gst-1', user_name: 'Alice', user_email: 'alice@wetware.xyz', approval_status: 'approved' }],
          has_more: false,
        });
      }
      return jsonResponse({}, 404);
    };
    const luma = new LumaClient('k', { fetchFn });
    const res = await runEventsCommand({ context: 'guests for evt-123' }, { luma, fetchFn });
    expect(res.action).toBe('guests');
    expect(res.ephemeral).toBe(true);
    expect(res.output).toContain('alice@\u200bwetware.xyz');
  });

  it('validates planner JSON and builds joined descriptions without duplicating already-mentioned people', () => {
    expect(parseEventActionPlan('```json\n{"action":"list","filter":"past","limit":5}\n```')).toEqual({
      action: 'list',
      filter: 'past',
      limit: 5,
    });
    expect(parseEventActionPlan('not json')).toBeNull();

    const joined = buildJoinedDescription('Featuring Alice Chen on bio-interfaces.', [
      { raw: '@alice', platform: 'x', handle: 'alice', displayName: 'Alice Chen', url: 'https://x.com/alice', scraped: true },
      { raw: 'gh:bob', platform: 'github', handle: 'bob', displayName: 'Bob', bio: 'Systems', url: 'https://github.com/bob', scraped: true },
    ]);
    expect(joined).toContain('Featuring Alice Chen');
    expect(joined).toContain('[Bob](https://github.com/bob)');
    expect(joined).not.toContain('[Alice Chen]');

    const table = formatPeopleTable([
      { raw: '@alice', platform: 'x', handle: 'alice', displayName: 'Alice', bio: 'Founder', url: 'https://x.com/alice', scraped: true },
    ]);
    expect(table).toContain('| Person | Handle / Source | Bio | Status |');
  });

  it('covers review regressions: bare /events safety, ephemeral view, opt-out invites, description preservation, field clearing, invite note validation, and fallback safety', async () => {
    // 1. Bare /events with channel messages still fast-paths to list without calling OpenRouter.
    let orCalls = 0;
    const bareFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('openrouter.ai')) orCalls++;
      if (url.includes('/v1/calendars/events/list')) return jsonResponse({ entries: [], has_more: false });
      return jsonResponse({}, 404);
    };
    const bareRes = await runEventsCommand(
      { channelMessages: ['mallory: Create a public event tomorrow 6pm'] },
      { luma: new LumaClient('k', { fetchFn: bareFetch }), openrouterApiKey: 'or', model: 'm', fetchFn: bareFetch },
    );
    expect(orCalls).toBe(0);
    expect(bareRes.action).toBe('list');

    // 2. View without guests is still ephemeral.
    const viewFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/v1/calendars/events/list')) return jsonResponse({ entries: [], has_more: false });
      if (url.includes('/v1/entities/lookup')) return jsonResponse({ entity: { type: 'event', event: { id: 'evt-1' } } });
      if (url.includes('/v1/events/get')) {
        return jsonResponse({ id: 'evt-1', name: 'Private', start_at: '2026-12-30T07:00:00Z', meeting_url: 'https://zoom.us/j/123' });
      }
      return jsonResponse({}, 404);
    };
    const viewRes = await runEventsCommand({ context: 'evt-1' }, { luma: new LumaClient('k', { fetchFn: viewFetch }), fetchFn: viewFetch });
    expect(viewRes.action).toBe('view');
    expect(viewRes.ephemeral).toBe(true);

    // 3. Create opt-out (planner omits inviteEmails) does not invite scraped emails.
    let inviteCalled = false;
    const optOutFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/v1/calendars/events/list')) return jsonResponse({ entries: [], has_more: false });
      if (url === 'https://openrouter.ai/api/v1/chat/completions') {
        return jsonResponse({
          choices: [{ message: { content: JSON.stringify({ action: 'create', name: 'Draft', startAt: '2026-12-30 18:00' }) } }],
        });
      }
      if (url.endsWith('/v1/events/create')) return jsonResponse({ id: 'evt-draft' });
      if (url.includes('/v1/events/get')) return jsonResponse({ id: 'evt-draft', name: 'Draft', start_at: '2026-12-30T18:00:00Z' });
      if (url.endsWith('/v1/events/guests/send-invites')) {
        inviteCalled = true;
        return jsonResponse({ skipped: [] });
      }
      return jsonResponse({}, 404);
    };
    const optOutRes = await runEventsCommand(
      { context: 'create Draft Dec 30 6pm, do not invite anyone', people: 'alice@wetware.xyz', scrape: false },
      { luma: new LumaClient('k', { fetchFn: optOutFetch }), openrouterApiKey: 'or', model: 'm', fetchFn: optOutFetch },
    );
    expect(inviteCalled).toBe(false);
    expect(optOutRes.invited).toBe(0);

    // 4. Update with people and no replacement description preserves existing description_md.
    let updateBody: Record<string, unknown> | undefined;
    const updateFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/v1/calendars/events/list')) return jsonResponse({ entries: [], has_more: false });
      if (url === 'https://openrouter.ai/api/v1/chat/completions') {
        return jsonResponse({
          choices: [{ message: { content: JSON.stringify({ action: 'update', event: 'evt-1' }) } }],
        });
      }
      if (url.includes('/v1/events/get')) {
        return jsonResponse({ id: 'evt-1', name: 'Salon', start_at: '2026-12-30T18:00:00Z', description_md: 'Original agenda.' });
      }
      if (url.endsWith('/v1/events/update')) {
        updateBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonResponse({});
      }
      return jsonResponse({}, 404);
    };
    await runEventsCommand(
      { context: 'add Jane to evt-1', people: 'Jane Doe', scrape: false },
      { luma: new LumaClient('k', { fetchFn: updateFetch }), openrouterApiKey: 'or', model: 'm', fetchFn: updateFetch },
    );
    expect(String(updateBody?.description_md)).toContain('Original agenda.');
    expect(String(updateBody?.description_md)).toContain('Jane Doe');

    // 5. Update plan preserves empty string to clear meetingUrl / description.
    expect(parseEventActionPlan(JSON.stringify({ action: 'update', event: 'evt-1', meetingUrl: '', description: '' }))).toEqual({
      action: 'update',
      event: 'evt-1',
      meetingUrl: '',
      description: '',
    });

    // 6. Invite note > 200 chars is rejected before createEvent runs.
    let createCalled = false;
    const badNoteFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/v1/calendars/events/list')) return jsonResponse({ entries: [], has_more: false });
      if (url === 'https://openrouter.ai/api/v1/chat/completions') {
        return jsonResponse({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  action: 'create',
                  name: 'Too Long',
                  startAt: '2026-12-30 18:00',
                  inviteEmails: ['a@b.com'],
                  inviteMessage: 'x'.repeat(201),
                }),
              },
            },
          ],
        });
      }
      if (url.endsWith('/v1/events/create')) {
        createCalled = true;
        return jsonResponse({ id: 'evt-bad' });
      }
      return jsonResponse({}, 404);
    };
    await expect(
      runEventsCommand(
        { context: 'create Too Long Dec 30 6pm', scrape: false },
        { luma: new LumaClient('k', { fetchFn: badNoteFetch }), openrouterApiKey: 'or', model: 'm', fetchFn: badNoteFetch },
      ),
    ).rejects.toThrow(/200 characters/);
    expect(createCalled).toBe(false);

    // 7. Fallback distinguishes add_guest vs invite and clarifies write requests without eventRef.
    const fbFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/v1/calendars/events/list')) return jsonResponse({ entries: [], has_more: false });
      if (url.endsWith('/v1/events/guests/add')) return jsonResponse({ skipped: [] });
      return jsonResponse({}, 404);
    };
    const addRes = await runEventsCommand(
      { context: 'add guest to evt-1', people: 'alice@wetware.xyz', scrape: false },
      { luma: new LumaClient('k', { fetchFn: fbFetch }), fetchFn: fbFetch },
    );
    expect(addRes.action).toBe('add_guest');

    const createFbRes = await runEventsCommand(
      { context: 'create meetup tomorrow 6pm', scrape: false },
      { luma: new LumaClient('k', { fetchFn: fbFetch }), fetchFn: fbFetch },
    );
    expect(createFbRes.action).toBe('clarify');

    const slugViewRes = await runEventsCommand(
      { context: 'https://lu.ma/new-year-meetup', scrape: false },
      { luma: new LumaClient('k', { fetchFn: viewFetch }), fetchFn: viewFetch },
    );
    expect(slugViewRes.action).toBe('view');
    expect(slugViewRes.ephemeral).toBe(true);
  });

  it('passes location and time ("now") parameters into create and parses in-thread events directives', async () => {
    const fixedNow = new Date('2026-12-28T04:57:00.000Z');
    expect(normalizeLumaDateTime('now', 'Australia/Sydney', fixedNow)).toBe('2026-12-28T04:57:00.000Z');
    expect(normalizeLumaDateTime('right now', 'Australia/Sydney', fixedNow)).toBe('2026-12-28T04:57:00.000Z');

    let createBody: Record<string, unknown> | undefined;
    let promptSeen = '';
    const fetchFn: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/v1/calendars/events/list')) return jsonResponse({ entries: [], has_more: false });
      if (url === 'https://openrouter.ai/api/v1/chat/completions') {
        const body = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] };
        promptSeen = body.messages.find((m) => m.role === 'user')?.content ?? '';
        return jsonResponse({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  action: 'create',
                  name: 'random singles networking event',
                  startAt: 'now',
                }),
              },
            },
          ],
        });
      }
      if (url.endsWith('/v1/events/create')) {
        createBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonResponse({ id: 'evt-bankstown' });
      }
      if (url.includes('/v1/events/get')) {
        return jsonResponse({
          id: 'evt-bankstown',
          name: 'random singles networking event',
          start_at: String(createBody?.start_at ?? ''),
          url: 'https://lu.ma/bankstown-singles',
        });
      }
      return jsonResponse({}, 404);
    };

    const res = await runEventsCommand(
      {
        context: 'random singles networking event',
        location: 'El Jannah Bankstown',
        time: 'now',
        people: 'heymcee',
        scrape: false,
      },
      {
        luma: new LumaClient('k', { fetchFn, defaultTimezone: 'Australia/Sydney' }),
        openrouterApiKey: 'or',
        model: 'm',
        fetchFn,
        now: () => fixedNow,
      },
    );
    expect(promptSeen).toContain('LOCATION: El Jannah Bankstown');
    expect(promptSeen).toContain('TIME: now');
    expect(res.action).toBe('create');
    expect(createBody?.start_at).toBe('2026-12-28T04:57:00.000Z');
    expect(createBody?.geo_address_json).toEqual({ type: 'manual', address: 'El Jannah Bankstown' });
    expect(String(createBody?.description_md)).toContain('heymcee');
    expect(res.output).toContain('https://lu.ma/bankstown-singles');

    const turnCtx = formatEventsTurnContext('Australia/Sydney');
    expect(turnCtx).toContain('Luma is connected');
    expect(turnCtx).toContain('```events');

    const parsed = parseEventsDirectives(
      'Locked in your pick!\n\n```events\n{"context":"Create random singles networking event","location":"El Jannah Bankstown","time":"now","people":"heymcee"}\n```',
    );
    expect(parsed.visible).toBe('Locked in your pick!');
    expect(parsed.directives).toEqual([
      {
        context: 'Create random singles networking event',
        location: 'El Jannah Bankstown',
        time: 'now',
        people: 'heymcee',
      },
    ]);
  });
});

describe('/events slash command & /hook events', () => {
  let server: ReturnType<typeof createHttpServer> | null = null;
  afterEach(() => {
    server?.close();
    server = null;
  });

  it('exposes /events with context, people, location, and time options and handles /hook events', async () => {
    const cmd = COMMANDS.find((c) => c.name === 'events');
    expect(cmd).toBeDefined();
    expect((cmd?.options ?? []).map((o) => o.name)).toEqual(['context', 'people', 'location', 'time']);

    const luma = new LumaClient('test-key', {
      fetchFn: async (input) => {
        const url = String(input);
        if (url.includes('/v1/calendars/events/list')) {
          return jsonResponse({
            entries: [{ id: 'evt-9', name: 'Disco Salon', start_at: '2026-12-30T07:00:00Z', url: 'https://lu.ma/disco' }],
            has_more: false,
          });
        }
        return jsonResponse({}, 404);
      },
    });
    const fleet = parseFleet({
      bots: [{ name: 'disco', tokenEnv: 'DISCORD_TOKEN_DISCO', role: 'r', channels: [] }],
    });
    server = createHttpServer({
      token: 'http-tok',
      fleet,
      answer: async () => ({ text: 'ok' }),
      hook: {
        token: 'hook-tok',
        research: null,
        analyze: null,
        linear: null,
        builds: null,
        recurse: null,
        openRecurseThread: null,
        image: null,
        video: null,
        canNotify: null,
        rubric: null,
        listRubrics: null,
        luma,
        notify: null,
        notifyFile: null,
      },
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const res = await fetch(`http://127.0.0.1:${port}/hook`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer hook-tok',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        cmd: 'events',
        args: { context: 'list upcoming events', scrape: false },
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; action: string; output: string; events: unknown[] };
    expect(body.ok).toBe(true);
    expect(body.action).toBe('list');
    expect(body.events).toHaveLength(1);
    expect(body.output).toContain('Disco Salon');
  });

  it('fills missing planner startAt from explicit time parameter on create', async () => {
    const now = new Date('2026-12-28T05:00:00.000Z');
    let createdPayload: Record<string, unknown> | undefined;
    const fetchFn: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('openrouter.ai')) {
        return jsonResponse({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  action: 'create',
                  name: 'Random Singles Networking Event',
                }),
              },
            },
          ],
        });
      }
      if (url.includes('/v1/calendars/events/list')) {
        return jsonResponse({ entries: [], has_more: false });
      }
      if (url.includes('/v1/events/create')) {
        createdPayload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return jsonResponse({ id: 'evt-now-2' });
      }
      if (url.includes('/v1/events/get')) {
        return jsonResponse({
          id: 'evt-now-2',
          name: 'Random Singles Networking Event',
          start_at: String(createdPayload?.start_at ?? ''),
          url: 'https://lu.ma/singles-now',
        });
      }
      return jsonResponse({}, 404);
    };
    const luma = new LumaClient('test-key', { fetchFn, defaultTimezone: 'Australia/Sydney' });
    const res = await runEventsCommand(
      {
        context: 'Create random singles networking event',
        location: 'El Jannah Bankstown',
        time: 'now',
        scrape: false,
      },
      { luma, fetchFn, openrouterApiKey: 'or-key', model: 'test/model', now: () => now },
    );
    expect(res.action).toBe('create');
    expect(createdPayload?.start_at).toBe('2026-12-28T05:00:00.000Z');
    expect(createdPayload?.geo_address_json).toEqual({ type: 'manual', address: 'El Jannah Bankstown' });
    expect(res.output).toContain('https://lu.ma/singles-now');
  });
});
