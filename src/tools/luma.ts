import type { Fetch } from '../context/github.js';

export const LUMA_API_BASE = 'https://public-api.luma.com';
export const DEFAULT_LUMA_TIMEZONE = 'Australia/Sydney';
const REQUEST_TIMEOUT_MS = 15_000;
const EVENT_ID_RE = /^evt-[A-Za-z0-9_-]+$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type LumaVisibility = 'public' | 'members-only' | 'private';
export type LumaGuestStatus = 'approved' | 'declined' | 'pending_approval' | 'waitlist';
export type LumaGuestListStatus = LumaGuestStatus | 'invited' | 'session';
export type LumaEventFilter = 'upcoming' | 'past' | 'all';

export interface LumaGeoAddress {
  type?: string;
  address?: string;
  city?: string | null;
  region?: string | null;
  country?: string | null;
  city_state?: string | null;
  full_address?: string | null;
  description?: string | null;
  place_id?: string;
}

export interface LumaHost {
  id?: string;
  name?: string | null;
  email?: string | null;
  avatar_url?: string | null;
}

export interface LumaGuestCountBucket {
  guests: number;
  tickets: number;
}

export interface LumaGuestCounts {
  approved: LumaGuestCountBucket;
  pending_approval: LumaGuestCountBucket;
  waitlist: LumaGuestCountBucket;
  invited: LumaGuestCountBucket;
  declined: LumaGuestCountBucket;
  checked_in: LumaGuestCountBucket;
}

export interface LumaEvent {
  id: string;
  name: string;
  start_at: string;
  end_at?: string | null;
  timezone?: string | null;
  url?: string | null;
  visibility?: LumaVisibility | string | null;
  location_type?: string | null;
  geo_address_json?: LumaGeoAddress | null;
  meeting_url?: string | null;
  cover_url?: string | null;
  description?: string | null;
  description_md?: string | null;
  max_capacity?: number | null;
  spots_remaining?: number | null;
  registration_open?: boolean | null;
  require_approval?: boolean | null;
  access?: 'manage' | 'view' | string;
  hosts?: LumaHost[];
  guest_counts?: LumaGuestCounts;
}

export interface LumaGuest {
  id: string;
  user_id?: string | null;
  user_email?: string | null;
  user_name?: string | null;
  user_first_name?: string | null;
  user_last_name?: string | null;
  approval_status?: string | null;
  registered_at?: string | null;
  invited_at?: string | null;
  joined_at?: string | null;
}

export interface LumaCalendar {
  id: string;
  name?: string | null;
  slug?: string | null;
  url?: string | null;
  description?: string | null;
  website?: string | null;
  is_personal?: boolean;
  location?: LumaGeoAddress | null;
}

export interface LumaApiKeySelf {
  id: string;
  name?: string | null;
  masked_key?: string | null;
  scope?: string | null;
  calendar?: { id?: string; name?: string | null; slug?: string | null } | null;
}

export interface LumaCreateEventInput {
  name: string;
  startAt: string;
  endAt?: string;
  timezone?: string;
  description?: string;
  location?: string;
  meetingUrl?: string;
  visibility?: LumaVisibility;
  maxCapacity?: number;
  coverUrl?: string;
}

export interface LumaUpdateEventInput {
  name?: string;
  startAt?: string;
  endAt?: string;
  timezone?: string;
  description?: string;
  location?: string;
  meetingUrl?: string;
  visibility?: LumaVisibility;
  maxCapacity?: number | null;
  coverUrl?: string;
  suppressEmail?: boolean;
}

export interface LumaGuestInput {
  email: string;
  name?: string;
}

export interface LumaSkippedGuest {
  email?: string;
  reason?: string;
}

export class LumaApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'LumaApiError';
  }
}

export class LumaResolveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LumaResolveError';
  }
}

export interface LumaClientOptions {
  calendarId?: string;
  defaultTimezone?: string;
  baseUrl?: string;
  fetchFn?: Fetch;
}

export function isValidTimezone(tz: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function offsetMinutesForTimeZone(utcMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(utcMs));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? '0');
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return Math.round((asUtc - utcMs) / 60_000);
}

function formatOffset(minutes: number): string {
  const sign = minutes >= 0 ? '+' : '-';
  const abs = Math.abs(minutes);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${sign}${hh}:${mm}`;
}

/**
 * Normalizes an ISO 8601 datetime or local `YYYY-MM-DD HH:MM` string into an ISO 8601
 * string with explicit offset suitable for Luma's `start_at` / `end_at` fields.
 */
export function normalizeLumaDateTime(raw: string, timezone: string, now: Date = new Date()): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new LumaResolveError('Date/time must not be empty.');
  if (/^(?:right\s+)?now$/i.test(trimmed)) {
    return now.toISOString();
  }

  const explicitTz = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?)(Z|[+-]\d{2}:\d{2})$/i.exec(
    trimmed,
  );
  if (explicitTz) {
    const iso = `${explicitTz[1]}T${explicitTz[2]!.length === 5 ? `${explicitTz[2]}:00` : explicitTz[2]}${explicitTz[3]!.toUpperCase()}`;
    if (Number.isNaN(Date.parse(iso))) {
      throw new LumaResolveError(`Invalid date/time "${trimmed}".`);
    }
    return iso;
  }

  const localMatch = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(trimmed);
  if (!localMatch) {
    throw new LumaResolveError(
      `Invalid date/time "${trimmed}". Use ISO 8601 (e.g. 2026-12-30T18:00:00+11:00) or YYYY-MM-DD HH:MM.`,
    );
  }
  const year = Number(localMatch[1]);
  const month = Number(localMatch[2]);
  const day = Number(localMatch[3]);
  const hour = Number(localMatch[4]);
  const minute = Number(localMatch[5]);
  const second = Number(localMatch[6] ?? '0');

  const guessUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  const check = new Date(guessUtc);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    throw new LumaResolveError(`Invalid calendar date/time "${trimmed}".`);
  }

  if (!isValidTimezone(timezone)) {
    throw new LumaResolveError(`Invalid IANA timezone "${timezone}".`);
  }
  const offset1 = offsetMinutesForTimeZone(guessUtc, timezone);
  const refinedUtc = guessUtc - offset1 * 60_000;
  const offset2 = offsetMinutesForTimeZone(refinedUtc, timezone);
  const finalUtc = guessUtc - offset2 * 60_000;
  const verifiedParts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(finalUtc));
  const pv = (type: string) => Number(verifiedParts.find((p) => p.type === type)?.value ?? NaN);
  const vHour = pv('hour') === 24 ? 0 : pv('hour');
  if (
    pv('year') !== year ||
    pv('month') !== month ||
    pv('day') !== day ||
    vHour !== hour ||
    pv('minute') !== minute ||
    pv('second') !== second
  ) {
    throw new LumaResolveError(
      `Local time "${trimmed}" does not exist in timezone "${timezone}" (skipped by daylight saving transition).`,
    );
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${localMatch[1]}-${localMatch[2]}-${localMatch[3]}T${pad(hour)}:${pad(minute)}:${pad(second)}${formatOffset(offset2)}`;
}

export function parseEmailList(raw: string): LumaGuestInput[] {
  const tokens = raw
    .split(/[\s,;]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  if (tokens.length === 0) {
    throw new LumaResolveError('Provide at least one email address.');
  }
  const seen = new Set<string>();
  const guests: LumaGuestInput[] = [];
  for (const token of tokens) {
    const email = token.toLowerCase();
    if (!EMAIL_RE.test(email)) {
      throw new LumaResolveError(`Invalid email address: "${token}".`);
    }
    if (!seen.has(email)) {
      seen.add(email);
      guests.push({ email });
    }
  }
  return guests;
}

export class LumaClient {
  readonly defaultTimezone: string;
  private readonly apiKey: string;
  private readonly calendarId?: string;
  private readonly baseUrl: string;
  private readonly fetchFn: Fetch;

  constructor(apiKey: string, options: LumaClientOptions = {}) {
    this.apiKey = apiKey;
    this.calendarId = options.calendarId;
    this.defaultTimezone = options.defaultTimezone ?? DEFAULT_LUMA_TIMEZONE;
    this.baseUrl = (options.baseUrl ?? LUMA_API_BASE).replace(/\/+$/, '');
    this.fetchFn = options.fetchFn ?? fetch;
  }

  private async request<T>(method: 'GET' | 'POST', path: string, query?: Record<string, string | undefined>, body?: unknown): Promise<T> {
    const url = new URL(`${this.baseUrl}${path}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== '') url.searchParams.set(key, value);
      }
    }
    const headers: Record<string, string> = {
      accept: 'application/json',
      'x-luma-api-key': this.apiKey,
      ...(this.calendarId ? { 'x-luma-calendar-id': this.calendarId } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    };
    const response = await this.fetchFn(url.toString(), {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await response.text();
    let payload: unknown = {};
    if (text.trim()) {
      try {
        payload = JSON.parse(text);
      } catch {
        if (!response.ok) throw new LumaApiError(response.status, `Luma API ${response.status}`);
        throw new LumaApiError(response.status, 'Luma API returned invalid JSON');
      }
    }
    if (!response.ok) {
      const record = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;
      const detail =
        typeof record?.message === 'string' && record.message.trim()
          ? record.message.trim()
          : typeof record?.error === 'string' && record.error.trim()
            ? record.error.trim()
            : `HTTP ${response.status}`;
      throw new LumaApiError(response.status, `Luma API ${response.status}: ${detail}`);
    }
    return payload as T;
  }

  async getSelf(): Promise<LumaApiKeySelf> {
    return this.request<LumaApiKeySelf>('GET', '/v1/api-keys/get-self');
  }

  async getCalendar(): Promise<LumaCalendar> {
    return this.request<LumaCalendar>('GET', '/v1/calendars/get');
  }

  async resolveEventId(eventRef: string): Promise<string> {
    const trimmed = eventRef.trim();
    if (!trimmed) throw new LumaResolveError('Event ID, slug, or URL is required.');
    if (EVENT_ID_RE.test(trimmed)) return trimmed;

    const result = await this.request<{ entity: { type?: string; event?: { id?: string } } | null }>(
      'GET',
      '/v1/entities/lookup',
      { slug: trimmed },
    );
    const id = result.entity?.type === 'event' ? result.entity.event?.id : undefined;
    if (!id) {
      throw new LumaResolveError(`No Luma event found for "${trimmed}".`);
    }
    return id;
  }

  async listEvents(options: {
    filter?: LumaEventFilter;
    limit?: number;
    cursor?: string;
    now?: Date;
  } = {}): Promise<{ entries: LumaEvent[]; hasMore: boolean; nextCursor?: string }> {
    const filter = options.filter ?? 'upcoming';
    const limit = Math.min(Math.max(options.limit ?? 15, 1), 50);
    const nowIso = (options.now ?? new Date()).toISOString();
    const query: Record<string, string | undefined> = {
      pagination_limit: String(limit),
      pagination_cursor: options.cursor,
      sort_column: 'start_at',
      sort_direction: filter === 'past' ? 'desc' : 'asc',
      ...(filter === 'upcoming' ? { after: nowIso } : {}),
      ...(filter === 'past' ? { before: nowIso } : {}),
    };
    const res = await this.request<{ entries?: LumaEvent[]; has_more?: boolean; next_cursor?: string | null }>(
      'GET',
      '/v1/calendars/events/list',
      query,
    );
    return {
      entries: Array.isArray(res.entries) ? res.entries : [],
      hasMore: Boolean(res.has_more),
      ...(typeof res.next_cursor === 'string' && res.next_cursor ? { nextCursor: res.next_cursor } : {}),
    };
  }

  async getEvent(eventRef: string): Promise<LumaEvent> {
    const eventId = await this.resolveEventId(eventRef);
    return this.request<LumaEvent>('GET', '/v1/events/get', { event_id: eventId });
  }

  async createEvent(input: LumaCreateEventInput): Promise<LumaEvent> {
    const name = input.name.trim();
    if (!name) throw new LumaResolveError('Event name is required.');
    const timezone = input.timezone?.trim() || this.defaultTimezone;
    if (!isValidTimezone(timezone)) {
      throw new LumaResolveError(`Invalid IANA timezone "${timezone}".`);
    }
    const start_at = normalizeLumaDateTime(input.startAt, timezone);
    const end_at = input.endAt?.trim() ? normalizeLumaDateTime(input.endAt, timezone) : undefined;
    if (end_at && Date.parse(end_at) <= Date.parse(start_at)) {
      throw new LumaResolveError('End time must be after start time.');
    }

    const body: Record<string, unknown> = {
      name,
      start_at,
      timezone,
      ...(end_at ? { end_at } : {}),
      ...(input.description?.trim() ? { description_md: input.description.trim() } : {}),
      ...(input.location?.trim()
        ? { geo_address_json: { type: 'manual', address: input.location.trim() } }
        : {}),
      ...(input.meetingUrl?.trim() ? { meeting_url: input.meetingUrl.trim() } : {}),
      ...(input.visibility ? { visibility: input.visibility } : {}),
      ...(input.maxCapacity !== undefined ? { max_capacity: input.maxCapacity } : {}),
      ...(input.coverUrl?.trim() ? { cover_url: input.coverUrl.trim() } : {}),
    };

    const created = await this.request<{ id: string }>('POST', '/v1/events/create', undefined, body);
    try {
      return await this.getEvent(created.id);
    } catch {
      return {
        id: created.id,
        name,
        start_at,
        ...(end_at ? { end_at } : {}),
        timezone,
      };
    }
  }

  async updateEvent(eventRef: string, input: LumaUpdateEventInput): Promise<LumaEvent> {
    const eventId = await this.resolveEventId(eventRef);
    const timezone = input.timezone?.trim();
    if (timezone && !isValidTimezone(timezone)) {
      throw new LumaResolveError(`Invalid IANA timezone "${timezone}".`);
    }
    let effectiveTz = timezone || this.defaultTimezone;
    if (!timezone && (input.startAt?.trim() || input.endAt?.trim())) {
      const existing = await this.getEvent(eventId);
      if (existing.timezone && isValidTimezone(existing.timezone)) {
        effectiveTz = existing.timezone;
      }
    }
    const start_at = input.startAt?.trim() ? normalizeLumaDateTime(input.startAt, effectiveTz) : undefined;
    const end_at = input.endAt?.trim() ? normalizeLumaDateTime(input.endAt, effectiveTz) : undefined;
    if (start_at && end_at && Date.parse(end_at) <= Date.parse(start_at)) {
      throw new LumaResolveError('End time must be after start time.');
    }

    const body: Record<string, unknown> = {
      event_id: eventId,
      ...(input.name?.trim() ? { name: input.name.trim() } : {}),
      ...(start_at ? { start_at } : {}),
      ...(end_at ? { end_at } : {}),
      ...(timezone ? { timezone } : {}),
      ...(input.description !== undefined ? { description_md: input.description.trim() } : {}),
      ...(input.location?.trim()
        ? { geo_address_json: { type: 'manual', address: input.location.trim() } }
        : {}),
      ...(input.meetingUrl !== undefined ? { meeting_url: input.meetingUrl.trim() || null } : {}),
      ...(input.visibility ? { visibility: input.visibility } : {}),
      ...(input.maxCapacity !== undefined ? { max_capacity: input.maxCapacity } : {}),
      ...(input.coverUrl?.trim() ? { cover_url: input.coverUrl.trim() } : {}),
      ...(input.suppressEmail !== undefined ? { suppress_email: input.suppressEmail } : {}),
    };

    if (Object.keys(body).length <= 1) {
      throw new LumaResolveError('Specify at least one field to update.');
    }

    await this.request<Record<string, never>>('POST', '/v1/events/update', undefined, body);
    return this.getEvent(eventId);
  }

  async listGuests(
    eventRef: string,
    options: { status?: LumaGuestListStatus; limit?: number; cursor?: string } = {},
  ): Promise<{ eventId: string; entries: LumaGuest[]; hasMore: boolean; nextCursor?: string }> {
    const eventId = await this.resolveEventId(eventRef);
    const limit = Math.min(Math.max(options.limit ?? 25, 1), 50);
    const res = await this.request<{ entries?: LumaGuest[]; has_more?: boolean; next_cursor?: string | null }>(
      'GET',
      '/v1/events/guests/list',
      {
        event_id: eventId,
        approval_status: options.status,
        pagination_limit: String(limit),
        pagination_cursor: options.cursor,
      },
    );
    return {
      eventId,
      entries: Array.isArray(res.entries) ? res.entries : [],
      hasMore: Boolean(res.has_more),
      ...(typeof res.next_cursor === 'string' && res.next_cursor ? { nextCursor: res.next_cursor } : {}),
    };
  }

  async addGuests(
    eventRef: string,
    guests: LumaGuestInput[],
    options: { approvalStatus?: 'approved' | 'pending_approval' | 'waitlist'; notifyGuests?: boolean } = {},
  ): Promise<{ eventId: string; added: number; skipped: LumaSkippedGuest[] }> {
    if (guests.length === 0) throw new LumaResolveError('Provide at least one guest.');
    const eventId = await this.resolveEventId(eventRef);
    const res = await this.request<{ skipped?: LumaSkippedGuest[] }>('POST', '/v1/events/guests/add', undefined, {
      event_id: eventId,
      guests: guests.map((g) => ({ email: g.email, ...(g.name ? { name: g.name } : {}) })),
      ...(options.approvalStatus ? { approval_status: options.approvalStatus } : {}),
      ...(options.notifyGuests !== undefined ? { notify_guests: options.notifyGuests } : {}),
    });
    const skipped = Array.isArray(res.skipped) ? res.skipped : [];
    return { eventId, added: Math.max(0, guests.length - skipped.length), skipped };
  }

  async inviteGuests(
    eventRef: string,
    guests: LumaGuestInput[],
    options: { message?: string } = {},
  ): Promise<{ eventId: string; invited: number; skipped: LumaSkippedGuest[] }> {
    if (guests.length === 0) throw new LumaResolveError('Provide at least one email to invite.');
    if (options.message && options.message.length > 200) {
      throw new LumaResolveError('Invite message must be at most 200 characters.');
    }
    const eventId = await this.resolveEventId(eventRef);
    const res = await this.request<{ skipped?: LumaSkippedGuest[] }>(
      'POST',
      '/v1/events/guests/send-invites',
      undefined,
      {
        event_id: eventId,
        guests: guests.map((g) => ({ email: g.email, ...(g.name ? { name: g.name } : {}) })),
        ...(options.message?.trim() ? { message: options.message.trim() } : {}),
      },
    );
    const skipped = Array.isArray(res.skipped) ? res.skipped : [];
    return { eventId, invited: Math.max(0, guests.length - skipped.length), skipped };
  }

  async updateGuestStatus(
    eventRef: string,
    guestIdOrEmail: string,
    status: LumaGuestStatus,
    options: { shouldRefund?: boolean; notifyGuest?: boolean; message?: string } = {},
  ): Promise<{ eventId: string; guest: string; status: LumaGuestStatus }> {
    const guest = guestIdOrEmail.trim();
    if (!guest) throw new LumaResolveError('Guest ID or email is required.');
    const eventId = await this.resolveEventId(eventRef);
    await this.request<Record<string, never>>('POST', '/v1/events/guests/update-status', undefined, {
      event_id: eventId,
      guest_id: guest,
      status,
      ...(options.shouldRefund !== undefined ? { should_refund: options.shouldRefund } : {}),
      ...(options.notifyGuest !== undefined ? { notify_guest: options.notifyGuest } : {}),
      ...(options.message?.trim() ? { message: options.message.trim() } : {}),
    });
    return { eventId, guest, status };
  }
}

function safe(value: string): string {
  return value.replace(/@/g, '@\u200b');
}

function cell(value: string, max = 60): string {
  const flat = safe(value).replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat || '—';
  return `${flat.slice(0, max - 1)}…`;
}

function formatWhen(iso: string | null | undefined, timezone?: string | null): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const tz = timezone && isValidTimezone(timezone) ? timezone : 'UTC';
  try {
    return new Intl.DateTimeFormat('en-AU', {
      timeZone: tz,
      weekday: 'short',
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZoneName: 'short',
    }).format(new Date(ms));
  } catch {
    return iso;
  }
}

function formatLocation(event: LumaEvent): string {
  const geo = event.geo_address_json;
  const address = geo?.full_address || geo?.address || geo?.city_state || geo?.city;
  if (address && event.meeting_url) return `${address} + online`;
  if (address) return address;
  if (event.meeting_url || event.location_type === 'online') return 'Online';
  return 'TBA';
}

export function formatEventList(events: LumaEvent[], label = 'Upcoming events'): string {
  if (events.length === 0) return `No ${label.toLowerCase()} found on Luma.`;
  const rows = [
    `**${safe(label)} (${events.length})**`,
    '',
    '| Event | ID | When | Location | Link |',
    '| --- | --- | --- | --- | --- |',
    ...events.map((event) => {
      const link = event.url ? `<${safe(event.url)}>` : '—';
      return `| ${cell(event.name, 48)} | \`${event.id}\` | ${cell(formatWhen(event.start_at, event.timezone), 32)} | ${cell(formatLocation(event), 32)} | ${link} |`;
    }),
  ];
  return rows.join('\n');
}

export function formatEventDetail(event: LumaEvent): string {
  const lines = [`**${safe(event.name)}** (\`${event.id}\`)`];
  const when = formatWhen(event.start_at, event.timezone);
  const end = event.end_at ? ` → ${formatWhen(event.end_at, event.timezone)}` : '';
  lines.push(`- **When:** ${when}${end}${event.timezone ? ` (${safe(event.timezone)})` : ''}`);
  lines.push(`- **Location:** ${safe(formatLocation(event))}`);
  if (event.meeting_url) lines.push(`- **Meeting:** <${safe(event.meeting_url)}>`);
  if (event.visibility) lines.push(`- **Visibility:** ${safe(event.visibility)}`);
  if (event.max_capacity !== undefined && event.max_capacity !== null) {
    const remaining =
      event.spots_remaining !== undefined && event.spots_remaining !== null
        ? ` (${event.spots_remaining} remaining)`
        : '';
    lines.push(`- **Capacity:** ${event.max_capacity}${remaining}`);
  }
  if (event.guest_counts) {
    const gc = event.guest_counts;
    lines.push(
      `- **Guests:** ${gc.approved.guests} going · ${gc.pending_approval.guests} pending · ${gc.waitlist.guests} waitlist · ${gc.invited.guests} invited · ${gc.checked_in.guests} checked in`,
    );
  }
  if (event.hosts && event.hosts.length > 0) {
    const names = event.hosts.map((h) => safe(h.name || h.email || 'Host')).join(', ');
    lines.push(`- **Hosts:** ${names}`);
  }
  if (event.url) lines.push(`- **Link:** <${safe(event.url)}>`);
  const desc = (event.description_md || event.description || '').trim();
  if (desc) {
    const excerpt = desc.length > 500 ? `${desc.slice(0, 499)}…` : desc;
    lines.push('', safe(excerpt));
  }
  return lines.join('\n');
}

export function formatGuestList(guests: LumaGuest[], eventId: string): string {
  if (guests.length === 0) return `No guests found for \`${eventId}\`.`;
  const rows = [
    `**Guests for \`${eventId}\` (${guests.length})**`,
    '',
    '| Name | Email | Status | Registered |',
    '| --- | --- | --- | --- |',
    ...guests.map((guest) => {
      const name = guest.user_name || [guest.user_first_name, guest.user_last_name].filter(Boolean).join(' ') || '—';
      const email = guest.user_email || '—';
      const status = guest.approval_status || '—';
      const when = formatWhen(guest.registered_at || guest.invited_at);
      return `| ${cell(name, 32)} | ${cell(email, 36)} | ${cell(status, 20)} | ${cell(when, 28)} |`;
    }),
  ];
  return rows.join('\n');
}

export function formatCalendarInfo(calendar: LumaCalendar): string {
  const lines = [`**${safe(calendar.name || 'Luma Calendar')}** (\`${calendar.id}\`)`];
  if (calendar.slug) lines.push(`- **Slug:** ${safe(calendar.slug)}`);
  if (calendar.url) lines.push(`- **URL:** <${safe(calendar.url)}>`);
  if (calendar.website) lines.push(`- **Website:** <${safe(calendar.website)}>`);
  const loc = calendar.location?.city_state || calendar.location?.full_address || calendar.location?.city;
  if (loc) lines.push(`- **Location:** ${safe(loc)}`);
  if (calendar.description?.trim()) {
    const desc = calendar.description.trim();
    lines.push('', safe(desc.length > 400 ? `${desc.slice(0, 399)}…` : desc));
  }
  return lines.join('\n');
}
