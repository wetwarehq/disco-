import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { COMMANDS } from '../src/discord/commands.js';
import { loadRuntime, parseFleet } from '../src/fleet/config.js';
import { createHttpServer } from '../src/http/server.js';
import { SETUP_KEYS } from '../src/http/setup.js';
import { formatLumaEvent } from '../src/integrations/luma-events.js';
import {
  LumaApiError,
  LumaClient,
  LumaResolveError,
  formatCalendarInfo,
  formatEventDetail,
  formatEventList,
  formatGuestList,
  normalizeLumaDateTime,
  parseEmailList,
} from '../src/tools/luma.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Luma helpers & formatters', () => {
  it('normalizes ISO 8601 and local wall-clock datetimes with timezone', () => {
    expect(normalizeLumaDateTime('2026-12-30T18:00:00Z', 'Australia/Sydney')).toBe('2026-12-30T18:00:00Z');
    expect(normalizeLumaDateTime('2026-12-30 18:00', 'Australia/Sydney')).toBe('2026-12-30T18:00:00+11:00');
    expect(normalizeLumaDateTime('2026-07-15 09:30', 'Australia/Sydney')).toBe('2026-07-15T09:30:00+10:00');
    expect(() => normalizeLumaDateTime('not-a-date', 'UTC')).toThrow(LumaResolveError);
    expect(() => normalizeLumaDateTime('2026-02-31 10:00', 'UTC')).toThrow(LumaResolveError);
    // 2026-10-04 02:30 is skipped in Australia/Sydney spring-forward DST transition
    expect(() => normalizeLumaDateTime('2026-10-04 02:30', 'Australia/Sydney')).toThrow(LumaResolveError);
  });

  it('parses and deduplicates email lists', () => {
    expect(parseEmailList('Alice@Example.com, bob@test.org; alice@example.com')).toEqual([
      { email: 'alice@example.com' },
      { email: 'bob@test.org' },
    ]);
    expect(() => parseEmailList('not-an-email')).toThrow(LumaResolveError);
  });

  it('formats event list, detail, guest list, and calendar safely without Discord pings', () => {
    const event = {
      id: 'evt-123',
      name: 'Wetware @everyone Salon',
      start_at: '2026-12-30T07:00:00Z',
      end_at: '2026-12-30T09:00:00Z',
      timezone: 'Australia/Sydney',
      url: 'https://lu.ma/wetware-salon',
      visibility: 'public',
      geo_address_json: { full_address: '123 George St, Sydney' },
      max_capacity: 50,
      spots_remaining: 12,
      hosts: [{ name: '@host' }],
      guest_counts: {
        approved: { guests: 38, tickets: 38 },
        pending_approval: { guests: 2, tickets: 2 },
        waitlist: { guests: 0, tickets: 0 },
        invited: { guests: 5, tickets: 0 },
        declined: { guests: 1, tickets: 0 },
        checked_in: { guests: 0, tickets: 0 },
      },
    };
    const listMd = formatEventList([event], 'Upcoming events');
    expect(listMd).toContain('| Event | ID | When | Location | Link |');
    expect(listMd).toContain('evt-123');
    expect(listMd).not.toContain('@everyone');
    expect(listMd).toContain('@\u200beveryone');

    const detailMd = formatEventDetail(event);
    expect(detailMd).toContain('**Guests:** 38 going · 2 pending');
    expect(detailMd).toContain('<https://lu.ma/wetware-salon>');

    const guestsMd = formatGuestList(
      [
        {
          id: 'gst-1',
          user_name: 'Alice',
          user_email: 'alice@example.com',
          approval_status: 'approved',
          registered_at: '2026-12-28T01:00:00Z',
        },
      ],
      'evt-123',
    );
    expect(guestsMd).toContain('| Name | Email | Status | Registered |');
    expect(guestsMd).toContain('alice@\u200bexample.com');

    const calMd = formatCalendarInfo({
      id: 'cal-1',
      name: 'Wetware',
      slug: 'wetware',
      url: 'https://lu.ma/wetware',
    });
    expect(calMd).toContain('**Wetware** (`cal-1`)');
  });
});

describe('LumaClient', () => {
  it('sends x-luma-api-key and optional x-luma-calendar-id headers', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchFn: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init });
      return jsonResponse({
        entries: [{ id: 'evt-1', name: 'Demo', start_at: '2026-12-30T07:00:00Z' }],
        has_more: false,
      });
    };
    const client = new LumaClient('secret-key-xyz', {
      calendarId: 'cal-99',
      fetchFn,
    });
    const result = await client.listEvents({ filter: 'upcoming', limit: 10, now: new Date('2026-12-28T00:00:00Z') });
    expect(result.entries).toHaveLength(1);
    expect(calls[0]!.url).toContain('/v1/calendars/events/list');
    expect(calls[0]!.url).toContain('after=2026-12-28T00%3A00%3A00.000Z');
    const headers = calls[0]!.init?.headers as Record<string, string>;
    expect(headers['x-luma-api-key']).toBe('secret-key-xyz');
    expect(headers['x-luma-calendar-id']).toBe('cal-99');
  });

  it('resolves Luma URLs and slugs via /v1/entities/lookup', async () => {
    const calls: string[] = [];
    const fetchFn: typeof fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('/v1/entities/lookup')) {
        return jsonResponse({ entity: { type: 'event', event: { id: 'evt-abc' } } });
      }
      if (url.includes('/v1/events/get')) {
        return jsonResponse({ id: 'evt-abc', name: 'Salon', start_at: '2026-12-30T07:00:00Z' });
      }
      return jsonResponse({}, 404);
    };
    const client = new LumaClient('key', { fetchFn });
    const event = await client.getEvent('https://lu.ma/wetware-salon');
    expect(event.id).toBe('evt-abc');
    expect(calls[0]).toContain('/v1/entities/lookup?slug=https%3A%2F%2Flu.ma%2Fwetware-salon');
    expect(calls[1]).toContain('/v1/events/get?event_id=evt-abc');
  });

  it('creates and updates events and manages guests', async () => {
    const requests: { url: string; body?: Record<string, unknown> }[] = [];
    const fetchFn: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      requests.push({ url, body });
      if (url.endsWith('/v1/events/create')) return jsonResponse({ id: 'evt-new' });
      if (url.includes('/v1/events/get')) {
        return jsonResponse({
          id: 'evt-new',
          name: 'Launch Night',
          start_at: '2026-12-30T18:00:00+11:00',
          timezone: 'Australia/Sydney',
          url: 'https://lu.ma/launch',
        });
      }
      if (url.endsWith('/v1/events/update')) return jsonResponse({});
      if (url.endsWith('/v1/events/guests/send-invites')) return jsonResponse({ skipped: [] });
      if (url.endsWith('/v1/events/guests/add')) return jsonResponse({ skipped: [] });
      if (url.endsWith('/v1/events/guests/update-status')) return jsonResponse({});
      if (url.includes('/v1/events/guests/list')) {
        return jsonResponse({
          entries: [{ id: 'gst-1', user_email: 'a@b.com', approval_status: 'approved' }],
          has_more: false,
        });
      }
      return jsonResponse({ message: 'not found' }, 404);
    };

    const client = new LumaClient('key', { fetchFn });
    const created = await client.createEvent({
      name: 'Launch Night',
      startAt: '2026-12-30 18:00',
      endAt: '2026-12-30 20:00',
      location: 'Sydney CBD',
      visibility: 'public',
      maxCapacity: 40,
    });
    expect(created.id).toBe('evt-new');
    expect(requests[0]!.body).toMatchObject({
      name: 'Launch Night',
      start_at: '2026-12-30T18:00:00+11:00',
      end_at: '2026-12-30T20:00:00+11:00',
      timezone: 'Australia/Sydney',
      geo_address_json: { type: 'manual', address: 'Sydney CBD' },
      visibility: 'public',
      max_capacity: 40,
    });

    await client.updateEvent('evt-new', { name: 'Launch Night v2' });
    const inv = await client.inviteGuests('evt-new', [{ email: 'a@b.com' }], { message: 'Join us!' });
    expect(inv.invited).toBe(1);
    const added = await client.addGuests('evt-new', [{ email: 'c@d.com', name: 'Cara' }]);
    expect(added.added).toBe(1);
    const updated = await client.updateGuestStatus('evt-new', 'gst-1', 'approved');
    expect(updated.status).toBe('approved');
    const guests = await client.listGuests('evt-new');
    expect(guests.entries).toHaveLength(1);
  });

  it('uses the existing event timezone when rescheduling without an explicit timezone', async () => {
    const updates: Record<string, unknown>[] = [];
    const fetchFn: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/v1/events/get')) {
        return jsonResponse({
          id: 'evt-ny',
          name: 'NYC Meetup',
          start_at: '2026-12-30T18:00:00-05:00',
          timezone: 'America/New_York',
        });
      }
      if (url.endsWith('/v1/events/update')) {
        updates.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return jsonResponse({});
      }
      return jsonResponse({}, 404);
    };
    const client = new LumaClient('key', { defaultTimezone: 'Australia/Sydney', fetchFn });
    await client.updateEvent('evt-ny', { startAt: '2026-12-30 19:00', endAt: '2026-12-30 21:00' });
    expect(updates[0]).toMatchObject({
      event_id: 'evt-ny',
      start_at: '2026-12-30T19:00:00-05:00',
      end_at: '2026-12-30T21:00:00-05:00',
    });
  });

  it('surfaces LumaApiError without leaking the API key', async () => {
    const fetchFn: typeof fetch = async () => jsonResponse({ message: 'Invalid API key' }, 401);
    const client = new LumaClient('super-secret-luma-key', { fetchFn });
    await expect(client.getCalendar()).rejects.toThrow(LumaApiError);
    try {
      await client.getCalendar();
    } catch (err) {
      expect(String(err)).not.toContain('super-secret-luma-key');
    }
  });
});

describe('formatLumaEvent', () => {
  it('formats event and guest webhook payloads safely', () => {
    expect(
      formatLumaEvent({
        type: 'event.created',
        data: { name: 'Demo @here', url: 'https://lu.ma/demo' },
      }),
    ).toBe('**Luma event created:** Demo @\u200bhere <https://lu.ma/demo>');

    expect(
      formatLumaEvent({
        type: 'guest.registered',
        data: {
          user_name: 'Alice',
          user_email: 'alice@example.com',
          approval_status: 'approved',
          event: { name: 'Salon', url: 'https://lu.ma/salon' },
        },
      }),
    ).toBe('**Luma RSVP:** Alice (alice@\u200bexample.com) registered for **Salon** (approved) <https://lu.ma/salon>');

    expect(formatLumaEvent({ type: 'unknown.type', data: {} })).toBeNull();
  });
});

describe('Config, commands, /hook, and /webhooks/luma', () => {
  let server: ReturnType<typeof createHttpServer> | null = null;
  afterEach(() => {
    server?.close();
    server = null;
  });

  it('registers /event command with all subcommands and validates integrations.luma', () => {
    const eventCmd = COMMANDS.find((c) => c.name === 'event');
    expect(eventCmd).toBeDefined();
    const subNames = (eventCmd?.options ?? []).map((o) => o.name);
    expect(subNames).toEqual([
      'list',
      'view',
      'create',
      'update',
      'guests',
      'invite',
      'add-guest',
      'guest-status',
      'calendar',
    ]);

    const fleet = parseFleet({
      bots: [{ name: 'disco', tokenEnv: 'DISCORD_TOKEN_DISCO', role: 'r', channels: [] }],
      integrations: {
        luma: { eventsChannelId: '1576533669923917885', defaultTimezone: 'Australia/Sydney' },
      },
    });
    expect(fleet.integrations?.luma?.eventsChannelId).toBe('1576533669923917885');
    expect(() =>
      parseFleet({
        bots: [{ name: 'disco', tokenEnv: 'DISCORD_TOKEN_DISCO', role: 'r', channels: [] }],
        integrations: { luma: { eventsChannelId: 'not-a-channel' } },
      }),
    ).toThrow(/eventsChannelId/);

    const rt = loadRuntime({
      LUMA_API_KEY: 'luma-k',
      LUMA_CALENDAR_ID: 'cal-1',
      LUMA_WEBHOOK_SECRET: 'wh-s',
    });
    expect(rt.lumaApiKey).toBe('luma-k');
    expect(rt.lumaCalendarId).toBe('cal-1');
    expect(rt.lumaWebhookSecret).toBe('wh-s');
    expect(SETUP_KEYS).toContain('LUMA_API_KEY');
    expect(SETUP_KEYS).toContain('LUMA_WEBHOOK_SECRET');
  });

  it('verifies /webhooks/luma signatures and handles /hook event commands', async () => {
    const notified: string[] = [];
    const luma = new LumaClient('test-key', {
      fetchFn: async (input) => {
        const url = String(input);
        if (url.includes('/v1/calendars/events/list')) {
          return jsonResponse({
            entries: [{ id: 'evt-1', name: 'Wetware Meetup', start_at: '2026-12-30T07:00:00Z', url: 'https://lu.ma/m' }],
            has_more: false,
          });
        }
        return jsonResponse({ id: 'cal-1', name: 'Wetware', url: 'https://lu.ma/wetware' });
      },
    });
    const fleet = parseFleet({
      bots: [{ name: 'disco', tokenEnv: 'DISCORD_TOKEN_DISCO', role: 'r', channels: [] }],
    });
    server = createHttpServer({
      token: 'http-tok',
      fleet,
      answer: async () => ({ text: 'ok' }),
      lumaWebhook: {
        secret: 'luma-wh-secret',
        notify: async (content) => {
          notified.push(content);
        },
      },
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
    const base = `http://127.0.0.1:${port}`;

    // Webhook rejects bad signature
    const payload = JSON.stringify({
      type: 'event.created',
      data: { name: 'Wetware Salon', url: 'https://lu.ma/salon' },
    });
    const badRes = await fetch(`${base}/webhooks/luma`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'webhook-signature': 't=1700000000,v1=deadbeef' },
      body: payload,
    });
    expect(badRes.status).toBe(401);

    // Webhook accepts valid Luma Webhook-Signature (t=<ts>,v1=<hex>) and deduplicates by Webhook-Id
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac('sha256', 'luma-wh-secret').update(`${ts}.${payload}`).digest('hex');
    const okRes = await fetch(`${base}/webhooks/luma`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'webhook-signature': `t=${ts},v1=${sig}`,
        'webhook-id': 'wh-deliv-1',
      },
      body: payload,
    });
    expect(okRes.status).toBe(200);
    await fetch(`${base}/webhooks/luma`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'webhook-signature': `t=${ts},v1=${sig}`,
        'webhook-id': 'wh-deliv-1',
      },
      body: payload,
    });
    await vi.waitFor(() => expect(notified).toHaveLength(1));
    expect(notified[0]).toContain('Wetware Salon');

    // /hook event list
    const hookRes = await fetch(`${base}/hook`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer hook-tok',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ cmd: 'event', args: { op: 'list' } }),
    });
    expect(hookRes.status).toBe(200);
    const hookJson = (await hookRes.json()) as { ok: boolean; events: unknown[]; output: string };
    expect(hookJson.ok).toBe(true);
    expect(hookJson.events).toHaveLength(1);
    expect(hookJson.output).toContain('Wetware Meetup');
  });
});
