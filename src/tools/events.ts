import type { Fetch } from '../context/github.js';
import { fetchPublicDocument } from './fetch-url.js';
import { htmlToMarkdown } from './html-md.js';
import {
  LumaClient,
  LumaResolveError,
  formatCalendarInfo,
  formatEventDetail,
  formatEventList,
  formatGuestList,
  type LumaEvent,
  type LumaEventFilter,
  type LumaGuest,
  type LumaGuestInput,
  type LumaGuestListStatus,
  type LumaGuestStatus,
  type LumaSkippedGuest,
  type LumaVisibility,
} from './luma.js';
import { openRouterChat } from './openrouter-chat.js';

const EMAIL_RE = /^[^\s@/:]+@[^\s@/:]+\.[^\s@/:]+$/;
const INLINE_EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const URL_RE = /https?:\/\/[^\s<>()]+/gi;
const DISCORD_MENTION_RE = /^<@!?(\d{17,22})>$/;
const MAX_CONTEXT_URLS = 3;
const SCRAPE_CONCURRENCY = 4;
const API_TIMEOUT_MS = 10_000;
const USER_AGENT = 'disco-events/1.0 (+https://github.com/wetwarehq/disco-)';

export type SocialPlatform =
  | 'x'
  | 'github'
  | 'linkedin'
  | 'instagram'
  | 'bluesky'
  | 'luma'
  | 'web'
  | 'email'
  | 'discord'
  | 'name';

export interface ParsedPerson {
  raw: string;
  platform: SocialPlatform;
  handle?: string;
  url?: string;
  email?: string;
  name?: string;
  discordUserId?: string;
}

export interface ScrapedPerson extends ParsedPerson {
  displayName?: string;
  bio?: string;
  location?: string;
  website?: string;
  excerpt?: string;
  scraped: boolean;
  scrapeSource?: string;
  scrapeError?: string;
}

export interface ContextPage {
  url: string;
  title: string;
  excerpt: string;
}

export interface AutoRetrievedContext {
  channelMessages: string[];
  memorySnippets: string[];
  contextPages: ContextPage[];
  upcomingEvents: LumaEvent[];
}

export type EventActionPlan =
  | {
      action: 'list';
      filter?: LumaEventFilter;
      limit?: number;
      summary?: string;
    }
  | {
      action: 'view';
      event: string;
      includeGuests?: boolean;
      summary?: string;
    }
  | {
      action: 'guests';
      event: string;
      status?: LumaGuestListStatus;
      limit?: number;
      summary?: string;
    }
  | {
      action: 'create';
      name: string;
      startAt: string;
      endAt?: string;
      timezone?: string;
      location?: string;
      meetingUrl?: string;
      description?: string;
      visibility?: LumaVisibility;
      maxCapacity?: number;
      inviteEmails?: string[];
      inviteMessage?: string;
      summary?: string;
    }
  | {
      action: 'update';
      event: string;
      name?: string;
      startAt?: string;
      endAt?: string;
      timezone?: string;
      location?: string;
      meetingUrl?: string;
      description?: string;
      visibility?: LumaVisibility;
      maxCapacity?: number;
      inviteEmails?: string[];
      inviteMessage?: string;
      summary?: string;
    }
  | {
      action: 'invite';
      event: string;
      emails: string[];
      message?: string;
      summary?: string;
    }
  | {
      action: 'add_guest';
      event: string;
      guests: LumaGuestInput[];
      approvalStatus?: 'approved' | 'pending_approval' | 'waitlist';
      summary?: string;
    }
  | {
      action: 'guest_status';
      event: string;
      guest: string;
      status: LumaGuestStatus;
      message?: string;
      summary?: string;
    }
  | {
      action: 'calendar';
      summary?: string;
    }
  | {
      action: 'clarify';
      question: string;
    };

export interface EventsCommandInput {
  context?: string;
  people?: string;
  location?: string;
  time?: string;
  allowAutoRetrieve?: boolean;
  scrape?: boolean;
  requester?: string;
  allowWrites?: boolean;
  channelMessages?: string[];
  memorySnippets?: string[];
  discordMentions?: Record<string, { name: string; username?: string }>;
}

export interface EventsDirective {
  context?: string;
  people?: string;
  location?: string;
  time?: string;
}

export const MAX_EVENTS_DIRECTIVES = 2;
const EVENTS_DIRECTIVE_BLOCK = /```events[ \t]*\n([\s\S]*?)```/g;

export function formatEventsTurnContext(defaultTimezone: string): string {
  return [
    '# Luma events (read-write)',
    `Luma is connected on this fleet (default timezone: ${defaultTimezone}). You CAN create, update, list, and invite guests to real Luma events directly from any server channel or thread — never say you cannot create or update an external event link.`,
    'When the user asks to create, lock in, update, or invite people to an event, end your reply with a fenced `events` JSON block (max 2 per turn) and the host will execute it on Luma and append the live event link:',
    '```events',
    '{"context":"Create random singles networking event","location":"El Jannah Bankstown","time":"now","people":"heymcee"}',
    '```',
    'Supported JSON fields: `context` (natural-language request/brief), `people` (social handles, URLs, names, or emails to scrape & join), `location` (venue, address, or meeting URL), `time` (e.g. "now", "tomorrow 6pm", or ISO 8601).',
  ].join('\n');
}

export function parseEventsDirectives(text: string): { visible: string; directives: EventsDirective[] } {
  const directives: EventsDirective[] = [];
  let matched = false;
  const visible = text.replace(EVENTS_DIRECTIVE_BLOCK, (_block, body: string) => {
    matched = true;
    if (directives.length >= MAX_EVENTS_DIRECTIVES) return '';
    try {
      const parsed: unknown = JSON.parse(body.trim());
      if (!isRecord(parsed)) return '';
      const context = asOptionalString(parsed.context);
      const people = asOptionalString(parsed.people);
      const location = asOptionalString(parsed.location);
      const time = asOptionalString(parsed.time);
      if (context || people || location || time) {
        directives.push({
          ...(context ? { context } : {}),
          ...(people ? { people } : {}),
          ...(location ? { location } : {}),
          ...(time ? { time } : {}),
        });
      }
    } catch {
      // Ignore malformed directive JSON while still stripping the block.
    }
    return '';
  });
  if (!matched) return { visible: text, directives };
  return { visible: visible.replace(/\n{3,}/g, '\n\n').trim(), directives };
}

export interface EventsCommandDeps {
  luma: LumaClient;
  openrouterApiKey?: string;
  model?: string;
  xBearerToken?: string;
  fetchFn?: Fetch;
  now?: () => Date;
}

export interface EventsCommandResult {
  action: EventActionPlan['action'];
  output: string;
  ephemeral?: boolean;
  event?: LumaEvent;
  events?: LumaEvent[];
  guests?: LumaGuest[];
  people: ScrapedPerson[];
  plan: EventActionPlan;
  invited?: number;
  skipped?: LumaSkippedGuest[];
  unemailedPeople?: ScrapedPerson[];
}

function safe(value: string): string {
  return value.replace(/@/g, '@\u200b');
}

function cell(value: string, max = 56): string {
  const flat = safe(value).replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat || '—';
  return `${flat.slice(0, max - 1)}…`;
}

function trimTrailingPunctuation(token: string): string {
  return token.replace(/^[([<{"']+/, '').replace(/[)\]>}"'.,;:!?]+$/, '');
}

function looksLikeStructuredToken(token: string): boolean {
  const trimmed = token.trim();
  if (DISCORD_MENTION_RE.test(trimmed)) return true;
  const clean = trimTrailingPunctuation(trimmed);
  if (!clean) return false;
  if (EMAIL_RE.test(clean)) return true;
  if (/^https?:\/\//i.test(clean)) return true;
  if (/^@[A-Za-z0-9_.-]{1,64}$/.test(clean)) return true;
  if (/^(?:x|twitter|gh|github|li|linkedin|ig|instagram|bsky|bluesky):@?[A-Za-z0-9_.-]+$/i.test(clean)) return true;
  if (/^(?:www\.)?(?:x\.com|twitter\.com|github\.com|linkedin\.com|instagram\.com|bsky\.app|lu\.ma)\/\S+$/i.test(clean)) {
    return true;
  }
  return false;
}

function parseUrlPerson(raw: string, urlString: string): ParsedPerson {
  let parsed: URL;
  try {
    parsed = new URL(urlString);
  } catch {
    return { raw, platform: 'name', name: raw };
  }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  const segments = parsed.pathname.split('/').filter(Boolean);
  if (host === 'x.com' || host === 'twitter.com' || host === 'mobile.x.com' || host === 'mobile.twitter.com') {
    const handle = segments[0]?.replace(/^@/, '');
    if (handle) {
      return { raw, platform: 'x', handle, url: `https://x.com/${handle}` };
    }
  }
  if (host === 'github.com' && segments[0]) {
    const handle = segments[0];
    return { raw, platform: 'github', handle, url: `https://github.com/${handle}` };
  }
  if (host === 'linkedin.com' && segments[0] === 'in' && segments[1]) {
    const handle = segments[1];
    return { raw, platform: 'linkedin', handle, url: `https://www.linkedin.com/in/${handle}` };
  }
  if (host === 'instagram.com' && segments[0]) {
    const handle = segments[0].replace(/^@/, '');
    return { raw, platform: 'instagram', handle, url: `https://www.instagram.com/${handle}/` };
  }
  if (host === 'bsky.app' && segments[0] === 'profile' && segments[1]) {
    const handle = segments[1].replace(/^@/, '');
    return { raw, platform: 'bluesky', handle, url: `https://bsky.app/profile/${handle}` };
  }
  if (host === 'lu.ma' || host === 'luma.com') {
    return { raw, platform: 'luma', handle: segments.join('/'), url: parsed.href };
  }
  return { raw, platform: 'web', url: parsed.href };
}

function parseSinglePerson(
  rawToken: string,
  discordMentions?: Record<string, { name: string; username?: string }>,
): ParsedPerson | null {
  const trimmed = rawToken.trim();
  if (!trimmed) return null;

  const mentionMatch = DISCORD_MENTION_RE.exec(trimmed);
  if (mentionMatch) {
    const id = mentionMatch[1]!;
    const resolved = discordMentions?.[id];
    return {
      raw: trimmed,
      platform: 'discord',
      discordUserId: id,
      name: resolved?.name,
      handle: resolved?.username,
    };
  }

  const clean = trimTrailingPunctuation(trimmed);
  if (!clean) return null;

  if (/^https?:\/\//i.test(clean)) {
    return parseUrlPerson(clean, clean);
  }

  if (/^(?:www\.)?(?:x\.com|twitter\.com|github\.com|linkedin\.com|instagram\.com|bsky\.app|lu\.ma)\/\S+$/i.test(clean)) {
    return parseUrlPerson(clean, `https://${clean}`);
  }

  if (EMAIL_RE.test(clean)) {
    return { raw: clean, platform: 'email', email: clean.toLowerCase() };
  }

  const prefixed = /^(x|twitter|gh|github|li|linkedin|ig|instagram|bsky|bluesky):@?([A-Za-z0-9_.-]+)$/i.exec(clean);
  if (prefixed) {
    const prefix = prefixed[1]!.toLowerCase();
    const handle = prefixed[2]!;
    if (prefix === 'x' || prefix === 'twitter') {
      return { raw: clean, platform: 'x', handle, url: `https://x.com/${handle}` };
    }
    if (prefix === 'gh' || prefix === 'github') {
      return { raw: clean, platform: 'github', handle, url: `https://github.com/${handle}` };
    }
    if (prefix === 'li' || prefix === 'linkedin') {
      return { raw: clean, platform: 'linkedin', handle, url: `https://www.linkedin.com/in/${handle}` };
    }
    if (prefix === 'ig' || prefix === 'instagram') {
      return { raw: clean, platform: 'instagram', handle, url: `https://www.instagram.com/${handle}/` };
    }
    return { raw: clean, platform: 'bluesky', handle, url: `https://bsky.app/profile/${handle}` };
  }

  if (/^@([A-Za-z0-9_.-]{1,64})$/.test(clean)) {
    const handle = clean.slice(1);
    return { raw: clean, platform: 'x', handle, url: `https://x.com/${handle}` };
  }

  return { raw: trimmed, platform: 'name', name: trimmed };
}

function personDedupKey(person: ParsedPerson): string {
  if (person.email) return `email:${person.email.toLowerCase()}`;
  if (person.discordUserId) return `discord:${person.discordUserId}`;
  if (person.handle) return `${person.platform}:${person.handle.toLowerCase()}`;
  if (person.url) return `url:${person.url.toLowerCase().replace(/\/+$/, '')}`;
  return `name:${(person.name ?? person.raw).toLowerCase().replace(/\s+/g, ' ').trim()}`;
}

/**
 * Parses `$people` into structured social handles, URLs, emails, Discord mentions, or names.
 */
export function parsePeopleInput(
  raw: string | undefined,
  discordMentions?: Record<string, { name: string; username?: string }>,
): ParsedPerson[] {
  if (!raw?.trim()) return [];
  const segments = raw
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const tokens: string[] = [];
  for (const segment of segments) {
    const words = segment.split(/\s+/).filter(Boolean);
    if (words.length > 1 && words.every((w) => looksLikeStructuredToken(w))) {
      tokens.push(...words);
    } else {
      tokens.push(segment);
    }
  }

  const seen = new Set<string>();
  const parsed: ParsedPerson[] = [];
  for (const token of tokens) {
    const person = parseSinglePerson(token, discordMentions);
    if (!person) continue;
    const key = personDedupKey(person);
    if (seen.has(key)) continue;
    seen.add(key);
    parsed.push(person);
  }
  return parsed;
}

function extractFirstPublicEmail(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const matches = text.match(INLINE_EMAIL_RE);
  if (!matches) return undefined;
  for (const candidate of matches) {
    const lower = candidate.toLowerCase();
    if (
      lower.includes('noreply') ||
      lower.includes('no-reply') ||
      lower.endsWith('@example.com') ||
      lower.endsWith('@example.org') ||
      lower.endsWith('@sentry.io') ||
      lower.endsWith('@w3.org')
    ) {
      continue;
    }
    return lower;
  }
  return undefined;
}

function extractHtmlMeta(html: string, attr: 'property' | 'name', key: string): string | undefined {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = [
    new RegExp(`<meta\\b[^>]*\\b${attr}=["']${escaped}["'][^>]*\\bcontent=["']([^"']+)["'][^>]*>`, 'i'),
    new RegExp(`<meta\\b[^>]*\\bcontent=["']([^"']+)["'][^>]*\\b${attr}=["']${escaped}["'][^>]*>`, 'i'),
  ];
  for (const re of patterns) {
    const match = re.exec(html);
    if (match?.[1]?.trim()) {
      return decodeBasicEntities(match[1].trim());
    }
  }
  return undefined;
}

function decodeBasicEntities(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

function summarizeMarkdownExcerpt(markdown: string, maxChars = 900): string {
  const compact = markdown
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n');
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, maxChars - 1)}…`;
}

async function scrapeGenericUrl(
  person: ParsedPerson,
  url: string,
  fetchFn?: Fetch,
): Promise<ScrapedPerson> {
  const doc = await fetchPublicDocument(url, fetchFn);
  let displayName: string | undefined;
  let bio: string | undefined;
  let excerpt: string | undefined;
  let email = person.email;

  if (doc.contentType === 'text/html' || doc.contentType === 'application/xhtml+xml') {
    const ogTitle = extractHtmlMeta(doc.body, 'property', 'og:title');
    const ogDesc =
      extractHtmlMeta(doc.body, 'property', 'og:description') ??
      extractHtmlMeta(doc.body, 'name', 'description');
    const parsed = htmlToMarkdown(doc.body, doc.url);
    displayName = ogTitle || parsed.title || undefined;
    bio = ogDesc || undefined;
    excerpt = summarizeMarkdownExcerpt(parsed.markdown, 900) || undefined;
    email = email ?? extractFirstPublicEmail(bio) ?? extractFirstPublicEmail(parsed.markdown);
  } else {
    excerpt = summarizeMarkdownExcerpt(doc.body, 900) || undefined;
    email = email ?? extractFirstPublicEmail(doc.body);
  }

  return {
    ...person,
    url: doc.url,
    ...(displayName ? { displayName } : {}),
    ...(bio ? { bio } : {}),
    ...(excerpt ? { excerpt } : {}),
    ...(email ? { email } : {}),
    scraped: true,
    scrapeSource: 'html',
  };
}

async function scrapeXProfile(
  person: ParsedPerson,
  deps: Pick<EventsCommandDeps, 'xBearerToken' | 'fetchFn'>,
): Promise<ScrapedPerson> {
  const handle = person.handle;
  const fallbackUrl = person.url ?? (handle ? `https://x.com/${handle}` : undefined);
  if (handle && deps.xBearerToken) {
    try {
      const apiUrl = `https://api.x.com/2/users/by/username/${encodeURIComponent(handle)}?user.fields=name,username,description,url,location,entities`;
      const response = await (deps.fetchFn ?? fetch)(apiUrl, {
        headers: { authorization: `Bearer ${deps.xBearerToken}` },
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
      if (response.ok) {
        const payload = (await response.json()) as {
          data?: {
            name?: string;
            username?: string;
            description?: string;
            url?: string;
            location?: string;
            entities?: { url?: { urls?: { expanded_url?: string }[] } };
          };
        };
        const user = payload.data;
        if (user) {
          const website = user.entities?.url?.urls?.[0]?.expanded_url || user.url || undefined;
          const email = person.email ?? extractFirstPublicEmail(user.description);
          return {
            ...person,
            handle: user.username || handle,
            url: `https://x.com/${user.username || handle}`,
            displayName: user.name || handle,
            ...(user.description?.trim() ? { bio: user.description.trim() } : {}),
            ...(user.location?.trim() ? { location: user.location.trim() } : {}),
            ...(website ? { website } : {}),
            ...(email ? { email } : {}),
            scraped: true,
            scrapeSource: 'x-api',
          };
        }
      }
    } catch {
      // Fall through to HTML scraping
    }
  }
  if (!fallbackUrl) return { ...person, scraped: false };
  return scrapeGenericUrl(person, fallbackUrl, deps.fetchFn);
}

async function scrapeGitHubProfile(
  person: ParsedPerson,
  deps: Pick<EventsCommandDeps, 'fetchFn'>,
): Promise<ScrapedPerson> {
  const handle = person.handle;
  const fallbackUrl = person.url ?? (handle ? `https://github.com/${handle}` : undefined);
  if (handle) {
    try {
      const response = await (deps.fetchFn ?? fetch)(`https://api.github.com/users/${encodeURIComponent(handle)}`, {
        headers: {
          accept: 'application/vnd.github+json',
          'user-agent': USER_AGENT,
        },
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
      if (response.ok) {
        const data = (await response.json()) as {
          login?: string;
          name?: string | null;
          bio?: string | null;
          company?: string | null;
          blog?: string | null;
          location?: string | null;
          email?: string | null;
          html_url?: string | null;
        };
        const bioParts = [data.bio?.trim(), data.company?.trim() ? `Company: ${data.company.trim()}` : ''].filter(
          Boolean,
        );
        const bio = bioParts.join(' · ') || undefined;
        const email =
          person.email ??
          (data.email && EMAIL_RE.test(data.email.trim()) ? data.email.trim().toLowerCase() : undefined) ??
          extractFirstPublicEmail(bio);
        return {
          ...person,
          handle: data.login || handle,
          url: data.html_url || `https://github.com/${handle}`,
          displayName: data.name?.trim() || data.login || handle,
          ...(bio ? { bio } : {}),
          ...(data.location?.trim() ? { location: data.location.trim() } : {}),
          ...(data.blog?.trim() ? { website: data.blog.trim() } : {}),
          ...(email ? { email } : {}),
          scraped: true,
          scrapeSource: 'github-api',
        };
      }
    } catch {
      // Fall through to HTML scraping
    }
  }
  if (!fallbackUrl) return { ...person, scraped: false };
  return scrapeGenericUrl(person, fallbackUrl, deps.fetchFn);
}

async function scrapeBlueskyProfile(
  person: ParsedPerson,
  deps: Pick<EventsCommandDeps, 'fetchFn'>,
): Promise<ScrapedPerson> {
  const handle = person.handle;
  const fallbackUrl = person.url ?? (handle ? `https://bsky.app/profile/${handle}` : undefined);
  if (handle) {
    try {
      const response = await (deps.fetchFn ?? fetch)(
        `https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(handle)}`,
        {
          headers: { accept: 'application/json', 'user-agent': USER_AGENT },
          signal: AbortSignal.timeout(API_TIMEOUT_MS),
        },
      );
      if (response.ok) {
        const data = (await response.json()) as {
          handle?: string;
          displayName?: string;
          description?: string;
        };
        const bio = data.description?.trim() || undefined;
        const email = person.email ?? extractFirstPublicEmail(bio);
        return {
          ...person,
          handle: data.handle || handle,
          url: `https://bsky.app/profile/${data.handle || handle}`,
          displayName: data.displayName?.trim() || data.handle || handle,
          ...(bio ? { bio } : {}),
          ...(email ? { email } : {}),
          scraped: true,
          scrapeSource: 'bluesky-api',
        };
      }
    } catch {
      // Fall through to HTML scraping
    }
  }
  if (!fallbackUrl) return { ...person, scraped: false };
  return scrapeGenericUrl(person, fallbackUrl, deps.fetchFn);
}

export async function scrapePerson(
  person: ParsedPerson,
  deps: Pick<EventsCommandDeps, 'xBearerToken' | 'fetchFn'>,
): Promise<ScrapedPerson> {
  if (person.platform === 'email' || person.platform === 'discord' || person.platform === 'name') {
    return {
      ...person,
      ...(person.name ? { displayName: person.name } : {}),
      scraped: false,
    };
  }
  try {
    if (person.platform === 'x') return await scrapeXProfile(person, deps);
    if (person.platform === 'github') return await scrapeGitHubProfile(person, deps);
    if (person.platform === 'bluesky') return await scrapeBlueskyProfile(person, deps);
    if (person.url) return await scrapeGenericUrl(person, person.url, deps.fetchFn);
    return { ...person, scraped: false };
  } catch (error) {
    return {
      ...person,
      scraped: false,
      scrapeError: error instanceof Error ? error.message : String(error),
    };
  }
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx]!);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function scrapePeople(
  people: ParsedPerson[],
  deps: Pick<EventsCommandDeps, 'xBearerToken' | 'fetchFn'>,
  scrape = true,
): Promise<ScrapedPerson[]> {
  if (people.length === 0) return [];
  if (!scrape) {
    return people.map((person) => ({
      ...person,
      ...(person.name ? { displayName: person.name } : {}),
      scraped: false,
    }));
  }
  return mapLimit(people, SCRAPE_CONCURRENCY, (person) => scrapePerson(person, deps));
}

function extractContextUrls(text: string | undefined): string[] {
  if (!text) return [];
  const matches = text.match(URL_RE) ?? [];
  const urls: string[] = [];
  const seen = new Set<string>();
  for (const match of matches) {
    const clean = trimTrailingPunctuation(match);
    try {
      const parsed = new URL(clean);
      const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
      if (host === 'lu.ma' || host === 'luma.com') continue;
      if (seen.has(parsed.href)) continue;
      seen.add(parsed.href);
      urls.push(parsed.href);
      if (urls.length >= MAX_CONTEXT_URLS) break;
    } catch {
      // Ignore malformed URLs
    }
  }
  return urls;
}

async function fetchContextPages(text: string | undefined, fetchFn?: Fetch): Promise<ContextPage[]> {
  const urls = extractContextUrls(text);
  if (urls.length === 0) return [];
  const results = await mapLimit(urls, SCRAPE_CONCURRENCY, async (url): Promise<ContextPage | null> => {
    try {
      const doc = await fetchPublicDocument(url, fetchFn);
      if (doc.contentType === 'text/html' || doc.contentType === 'application/xhtml+xml') {
        const parsed = htmlToMarkdown(doc.body, doc.url);
        return {
          url: doc.url,
          title: parsed.title || new URL(doc.url).hostname,
          excerpt: summarizeMarkdownExcerpt(parsed.markdown, 800),
        };
      }
      return {
        url: doc.url,
        title: new URL(doc.url).hostname,
        excerpt: summarizeMarkdownExcerpt(doc.body, 800),
      };
    } catch {
      return null;
    }
  });
  return results.filter((page): page is ContextPage => page !== null);
}

export const EVENTS_PLANNER_PROMPT = `You convert a natural-language /events request + auto-retrieved context + scraped people profiles into ONE Luma event operation.
Reply with JSON ONLY: no prose, no markdown fences.

Allowed shapes:
1. {"action":"list","filter":"upcoming"|"past"|"all","limit":15,"summary":"..."}
2. {"action":"view","event":"<evt-id or slug or URL>","includeGuests":false,"summary":"..."}
3. {"action":"guests","event":"<evt-id or slug or URL>","status":"approved"|"pending_approval"|"waitlist"|"invited"|"declined","limit":25,"summary":"..."}
4. {"action":"create","name":"...","startAt":"YYYY-MM-DD HH:MM or ISO 8601","endAt":"...","timezone":"IANA tz","location":"...","meetingUrl":"...","description":"Markdown description JOINING context and people","visibility":"public"|"members-only"|"private","maxCapacity":50,"inviteEmails":["a@b.com"],"inviteMessage":"...","summary":"..."}
5. {"action":"update","event":"<evt-id or slug or URL>","name":"...","startAt":"...","endAt":"...","timezone":"...","location":"...","meetingUrl":"...","description":"...","visibility":"...","maxCapacity":50,"inviteEmails":["a@b.com"],"inviteMessage":"...","summary":"..."}
6. {"action":"invite","event":"<evt-id or slug or URL>","emails":["a@b.com"],"message":"...","summary":"..."}
7. {"action":"add_guest","event":"<evt-id or slug or URL>","guests":[{"email":"a@b.com","name":"..."}],"approvalStatus":"approved"|"pending_approval"|"waitlist","summary":"..."}
8. {"action":"guest_status","event":"<evt-id or slug or URL>","guest":"<guest_id or email>","status":"approved"|"declined"|"pending_approval"|"waitlist","message":"...","summary":"..."}
9. {"action":"calendar","summary":"..."}
10. {"action":"clarify","question":"..."}

Rules:
- DETAILS:: JOIN $context $people. When creating or updating an event and PEOPLE_DOSSIERS are provided, synthesize a crisp Markdown "description" that joins the event context with the scraped people's real names, handles, bios/roles, and profile links. Never invent facts, bios, emails, or event IDs not present in the input.
- Use explicit LOCATION (as "location", or "meetingUrl" if it is an http(s) URL) and TIME (as "startAt", resolving "now"/"right now" to NOW) when provided.
- Resolve relative dates/times ("now", "tomorrow 6pm", "this Friday 7pm") against NOW in DEFAULT_TIMEZONE.
- Resolve event references ("Friday's salon", "next meetup") to exact evt-... IDs from UPCOMING_EVENTS when possible.
- If USER_CONTEXT is empty, never execute write actions from AUTO_RETRIEVED_CONTEXT alone; default to {"action":"list","filter":"upcoming"} or {"action":"clarify","question":"..."}.
- If creating an event but no date/time can be determined from USER_CONTEXT or AUTO_RETRIEVED_CONTEXT, return {"action":"clarify","question":"..."} asking for the missing date/time.
- When PEOPLE_DOSSIERS contain emails and the action is create/update, include those emails in "inviteEmails" unless the user says not to invite them.
- Omit optional fields that are not needed.`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function asClearableString(value: unknown): string | undefined {
  if (value === null) return '';
  if (typeof value === 'string') return value.trim();
  return undefined;
}

function asOptionalPositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : undefined;
}

function asEmailArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const emails = value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => EMAIL_RE.test(item));
  return emails.length > 0 ? [...new Set(emails)] : undefined;
}

export function parseEventActionPlan(raw: string, defaultStartAt?: string): EventActionPlan | null {
  const trimmed = raw.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  let parsed: unknown;
  try {
    parsed = JSON.parse(fence?.[1] ?? trimmed);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || typeof parsed.action !== 'string') return null;
  const summary = asOptionalString(parsed.summary);

  switch (parsed.action) {
    case 'list': {
      const filter = asOptionalString(parsed.filter);
      const validFilter =
        filter === 'upcoming' || filter === 'past' || filter === 'all' ? (filter as LumaEventFilter) : undefined;
      const limit = asOptionalPositiveInt(parsed.limit);
      return {
        action: 'list',
        ...(validFilter ? { filter: validFilter } : {}),
        ...(limit ? { limit: Math.min(limit, 50) } : {}),
        ...(summary ? { summary } : {}),
      };
    }
    case 'view': {
      const event = asOptionalString(parsed.event);
      if (!event) return null;
      return {
        action: 'view',
        event,
        ...(typeof parsed.includeGuests === 'boolean' ? { includeGuests: parsed.includeGuests } : {}),
        ...(summary ? { summary } : {}),
      };
    }
    case 'guests': {
      const event = asOptionalString(parsed.event);
      if (!event) return null;
      const status = asOptionalString(parsed.status);
      const validStatus =
        status && ['approved', 'pending_approval', 'waitlist', 'invited', 'declined', 'session'].includes(status)
          ? (status as LumaGuestListStatus)
          : undefined;
      const limit = asOptionalPositiveInt(parsed.limit);
      return {
        action: 'guests',
        event,
        ...(validStatus ? { status: validStatus } : {}),
        ...(limit ? { limit: Math.min(limit, 50) } : {}),
        ...(summary ? { summary } : {}),
      };
    }
    case 'create': {
      const name = asOptionalString(parsed.name);
      const startAt = asOptionalString(parsed.startAt) ?? defaultStartAt;
      if (!name || !startAt) return null;
      const visibility = asOptionalString(parsed.visibility);
      const validVis =
        visibility === 'public' || visibility === 'members-only' || visibility === 'private'
          ? (visibility as LumaVisibility)
          : undefined;
      const inviteEmails = asEmailArray(parsed.inviteEmails);
      return {
        action: 'create',
        name,
        startAt,
        ...(asOptionalString(parsed.endAt) ? { endAt: asOptionalString(parsed.endAt) } : {}),
        ...(asOptionalString(parsed.timezone) ? { timezone: asOptionalString(parsed.timezone) } : {}),
        ...(asOptionalString(parsed.location) ? { location: asOptionalString(parsed.location) } : {}),
        ...(asOptionalString(parsed.meetingUrl) ? { meetingUrl: asOptionalString(parsed.meetingUrl) } : {}),
        ...(asOptionalString(parsed.description) ? { description: asOptionalString(parsed.description) } : {}),
        ...(validVis ? { visibility: validVis } : {}),
        ...(asOptionalPositiveInt(parsed.maxCapacity) ? { maxCapacity: asOptionalPositiveInt(parsed.maxCapacity) } : {}),
        ...(inviteEmails ? { inviteEmails } : {}),
        ...(asOptionalString(parsed.inviteMessage) ? { inviteMessage: asOptionalString(parsed.inviteMessage) } : {}),
        ...(summary ? { summary } : {}),
      };
    }
    case 'update': {
      const event = asOptionalString(parsed.event);
      if (!event) return null;
      const visibility = asOptionalString(parsed.visibility);
      const validVis =
        visibility === 'public' || visibility === 'members-only' || visibility === 'private'
          ? (visibility as LumaVisibility)
          : undefined;
      const inviteEmails = asEmailArray(parsed.inviteEmails);
      const meetingUrl = asClearableString(parsed.meetingUrl);
      const description = asClearableString(parsed.description);
      return {
        action: 'update',
        event,
        ...(asOptionalString(parsed.name) ? { name: asOptionalString(parsed.name) } : {}),
        ...(asOptionalString(parsed.startAt) ? { startAt: asOptionalString(parsed.startAt) } : {}),
        ...(asOptionalString(parsed.endAt) ? { endAt: asOptionalString(parsed.endAt) } : {}),
        ...(asOptionalString(parsed.timezone) ? { timezone: asOptionalString(parsed.timezone) } : {}),
        ...(asOptionalString(parsed.location) ? { location: asOptionalString(parsed.location) } : {}),
        ...(meetingUrl !== undefined ? { meetingUrl } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(validVis ? { visibility: validVis } : {}),
        ...(asOptionalPositiveInt(parsed.maxCapacity) ? { maxCapacity: asOptionalPositiveInt(parsed.maxCapacity) } : {}),
        ...(inviteEmails ? { inviteEmails } : {}),
        ...(asOptionalString(parsed.inviteMessage) ? { inviteMessage: asOptionalString(parsed.inviteMessage) } : {}),
        ...(summary ? { summary } : {}),
      };
    }
    case 'invite': {
      const event = asOptionalString(parsed.event);
      const emails = asEmailArray(parsed.emails);
      if (!event || !emails) return null;
      return {
        action: 'invite',
        event,
        emails,
        ...(asOptionalString(parsed.message) ? { message: asOptionalString(parsed.message) } : {}),
        ...(summary ? { summary } : {}),
      };
    }
    case 'add_guest': {
      const event = asOptionalString(parsed.event);
      if (!event || !Array.isArray(parsed.guests)) return null;
      const guests: LumaGuestInput[] = [];
      for (const item of parsed.guests) {
        if (!isRecord(item)) continue;
        const email = asOptionalString(item.email)?.toLowerCase();
        if (!email || !EMAIL_RE.test(email)) continue;
        const name = asOptionalString(item.name);
        guests.push({ email, ...(name ? { name } : {}) });
      }
      if (guests.length === 0) return null;
      const approvalStatus = asOptionalString(parsed.approvalStatus);
      const validApproval =
        approvalStatus === 'approved' || approvalStatus === 'pending_approval' || approvalStatus === 'waitlist'
          ? approvalStatus
          : undefined;
      return {
        action: 'add_guest',
        event,
        guests,
        ...(validApproval ? { approvalStatus: validApproval } : {}),
        ...(summary ? { summary } : {}),
      };
    }
    case 'guest_status': {
      const event = asOptionalString(parsed.event);
      const guest = asOptionalString(parsed.guest);
      const status = asOptionalString(parsed.status);
      if (
        !event ||
        !guest ||
        (status !== 'approved' && status !== 'declined' && status !== 'pending_approval' && status !== 'waitlist')
      ) {
        return null;
      }
      return {
        action: 'guest_status',
        event,
        guest,
        status,
        ...(asOptionalString(parsed.message) ? { message: asOptionalString(parsed.message) } : {}),
        ...(summary ? { summary } : {}),
      };
    }
    case 'calendar':
      return { action: 'calendar', ...(summary ? { summary } : {}) };
    case 'clarify': {
      const question = asOptionalString(parsed.question);
      if (!question) return null;
      return { action: 'clarify', question };
    }
    default:
      return null;
  }
}

function fallbackEventPlan(
  context: string | undefined,
  people: ScrapedPerson[],
  location?: string,
  time?: string,
): EventActionPlan {
  const text = (context ?? '').trim();
  const lower = text.toLowerCase();
  const eventRef = /\b(evt-[A-Za-z0-9_-]+)\b/.exec(text)?.[1] ?? /https?:\/\/(?:www\.)?(?:lu\.ma|luma\.com)\/[^\s]+/i.exec(text)?.[0];
  const emails = people.map((p) => p.email).filter((e): e is string => Boolean(e));

  if (!text && people.length === 0 && !location && !time) {
    return { action: 'list', filter: 'upcoming' };
  }
  if (lower.includes('calendar')) {
    return { action: 'calendar' };
  }
  if (eventRef && emails.length > 0 && /\binvite\b/i.test(text)) {
    return { action: 'invite', event: eventRef, emails };
  }
  if (eventRef && emails.length > 0 && /\badd\b/i.test(text)) {
    const guests: LumaGuestInput[] = people
      .filter((p): p is ScrapedPerson & { email: string } => Boolean(p.email))
      .map((p) => {
        const name = p.displayName || p.name;
        return { email: p.email, ...(name ? { name } : {}) };
      });
    return { action: 'add_guest', event: eventRef, guests };
  }
  if (eventRef && /\b(guest|guests|rsvp|attending|going)\b/i.test(text) && !/\b(invite|add)\b/i.test(text)) {
    return { action: 'guests', event: eventRef };
  }
  const nonRefText = eventRef ? text.split(eventRef).join(' ') : text;
  if (
    location ||
    time ||
    /\b(create|host|schedule|make|new|update|edit|change|rename|move|reschedule|invite|add|approve|decline|waitlist)\b/i.test(
      nonRefText,
    )
  ) {
    return {
      action: 'clarify',
      question:
        'The natural-language event planner is unavailable right now, so I did not modify Luma. Please retry when OpenRouter is configured or specify an exact event ID.',
    };
  }
  if (eventRef) {
    return { action: 'view', event: eventRef };
  }
  if (/\bpast\b/.test(lower)) return { action: 'list', filter: 'past' };
  if (/\ball\b/.test(lower) && /\bevents?\b/.test(lower)) return { action: 'list', filter: 'all' };
  return { action: 'list', filter: 'upcoming' };
}

function formatPeoplePromptBlock(people: ScrapedPerson[]): string {
  if (people.length === 0) return '(none)';
  return people
    .map((p, idx) => {
      const parts = [
        `${idx + 1}. raw="${p.raw}" platform=${p.platform}`,
        p.displayName ? `name="${p.displayName}"` : p.name ? `name="${p.name}"` : '',
        p.handle ? `handle="@${p.handle}"` : '',
        p.url ? `url=${p.url}` : '',
        p.email ? `email=${p.email}` : '',
        p.location ? `location="${p.location}"` : '',
        p.bio ? `bio="${p.bio}"` : '',
        p.website ? `website=${p.website}` : '',
        p.excerpt && !p.bio ? `excerpt="${p.excerpt.slice(0, 350)}"` : '',
      ].filter(Boolean);
      return parts.join(' | ');
    })
    .join('\n');
}

function formatRetrievedPromptBlock(retrieved: AutoRetrievedContext): string {
  const sections: string[] = [];
  if (retrieved.channelMessages.length > 0) {
    sections.push(`Recent channel messages:\n${retrieved.channelMessages.slice(-15).join('\n')}`);
  }
  if (retrieved.memorySnippets.length > 0) {
    sections.push(`Memory snippets:\n${retrieved.memorySnippets.slice(0, 5).map((m) => `- ${m}`).join('\n')}`);
  }
  if (retrieved.contextPages.length > 0) {
    sections.push(
      `Referenced pages:\n${retrieved.contextPages
        .map((page) => `- ${page.title} (${page.url}): ${page.excerpt.slice(0, 400)}`)
        .join('\n')}`,
    );
  }
  return sections.length > 0 ? sections.join('\n\n') : '(none)';
}

function formatUpcomingPromptBlock(events: LumaEvent[]): string {
  if (events.length === 0) return '(none)';
  return events
    .slice(0, 15)
    .map((e) => `- ${e.id} | "${e.name}" | start=${e.start_at} | tz=${e.timezone ?? 'UTC'} | url=${e.url ?? ''}`)
    .join('\n');
}

/**
 * Ensures `DETAILS:: JOIN $context $people` by guaranteeing scraped people profiles
 * are represented in the event Markdown description when creating or updating an event.
 */
export function buildJoinedDescription(baseDescription: string | undefined, people: ScrapedPerson[]): string | undefined {
  const base = baseDescription?.trim() ?? '';
  if (people.length === 0) return base || undefined;

  const missing = people.filter((person) => {
    const needles = [person.displayName, person.name, person.handle, person.email]
      .filter((n): n is string => Boolean(n && n.trim()))
      .map((n) => n.toLowerCase());
    if (needles.length === 0) return false;
    const lowerBase = base.toLowerCase();
    return !needles.some((needle) => lowerBase.includes(needle));
  });

  if (missing.length === 0) return base || undefined;

  const lines = missing.map((person) => {
    const label = person.displayName || person.name || (person.handle ? `@${person.handle}` : person.email || person.raw);
    const linked = person.url ? `[${label}](${person.url})` : `**${label}**`;
    const handleTag = person.handle && !label.includes(person.handle) ? ` (@${person.handle})` : '';
    const bio = person.bio ? ` — ${person.bio.replace(/\s+/g, ' ').trim().slice(0, 180)}` : '';
    return `- ${linked}${handleTag}${bio}`;
  });

  const block = `### People\n${lines.join('\n')}`;
  return base ? `${base}\n\n${block}` : block;
}

export function formatPeopleTable(people: ScrapedPerson[], invitedEmails: Set<string> = new Set()): string {
  if (people.length === 0) return '';
  const rows = [
    `**People joined (${people.length})**`,
    '',
    '| Person | Handle / Source | Bio | Status |',
    '| --- | --- | --- | --- |',
    ...people.map((person) => {
      const name = person.displayName || person.name || person.email || person.raw;
      const source = person.url
        ? `<${safe(person.url)}>`
        : person.handle
          ? `@\u200b${person.handle}`
          : person.platform;
      const bio = person.bio || (person.scrapeError ? `scrape failed: ${person.scrapeError}` : '—');
      const status = person.email
        ? invitedEmails.has(person.email.toLowerCase())
          ? `invited (${safe(person.email)})`
          : safe(person.email)
        : person.scraped
          ? 'scraped (no public email)'
          : 'joined';
      return `| ${cell(name, 28)} | ${source} | ${cell(bio, 48)} | ${cell(status, 32)} |`;
    }),
  ];
  return rows.join('\n');
}

function isWriteAction(action: EventActionPlan['action']): boolean {
  return (
    action === 'create' ||
    action === 'update' ||
    action === 'invite' ||
    action === 'add_guest' ||
    action === 'guest_status'
  );
}

export async function runEventsCommand(
  input: EventsCommandInput,
  deps: EventsCommandDeps,
): Promise<EventsCommandResult> {
  const now = (deps.now ?? (() => new Date()))();
  const context = input.context?.trim() || undefined;
  const location = input.location?.trim() || undefined;
  const time = input.time?.trim() || undefined;
  const allowAutoRetrieve = input.allowAutoRetrieve !== false;
  const scrape = input.scrape !== false;
  const allowWrites = input.allowWrites !== false;

  const parsedPeople = parsePeopleInput(input.people, input.discordMentions);

  // Fast path: bare `/events` with no user context, people, location, or time always lists upcoming events directly,
  // so untrusted recent channel messages can never trigger calendar writes on a bare invocation.
  if (!context && parsedPeople.length === 0 && !location && !time) {
    const result = await deps.luma.listEvents({ filter: 'upcoming', limit: 15, now });
    const output = formatEventList(result.entries, 'Upcoming events');
    return {
      action: 'list',
      output,
      events: result.entries,
      people: [],
      plan: { action: 'list', filter: 'upcoming', limit: 15 },
    };
  }

  // Parallel: scrape $people + auto-retrieve upcoming Luma events & any URLs in $context.
  const [scrapedPeople, upcomingResult, contextPages] = await Promise.all([
    scrapePeople(parsedPeople, deps, scrape),
    allowAutoRetrieve
      ? deps.luma.listEvents({ filter: 'upcoming', limit: 15, now }).catch(() => ({ entries: [] as LumaEvent[], hasMore: false }))
      : Promise.resolve({ entries: [] as LumaEvent[], hasMore: false }),
    allowAutoRetrieve ? fetchContextPages(context, deps.fetchFn) : Promise.resolve([] as ContextPage[]),
  ]);

  const retrieved: AutoRetrievedContext = {
    channelMessages: allowAutoRetrieve ? (input.channelMessages ?? []) : [],
    memorySnippets: allowAutoRetrieve ? (input.memorySnippets ?? []) : [],
    contextPages,
    upcomingEvents: upcomingResult.entries,
  };

  let plan: EventActionPlan | null = null;
  if (deps.openrouterApiKey && deps.model) {
    const userPrompt = [
      `NOW: ${now.toISOString()}`,
      `DEFAULT_TIMEZONE: ${deps.luma.defaultTimezone}`,
      `REQUESTER: ${input.requester || 'user'}`,
      `USER_CONTEXT:\n${context ?? '(none)'}`,
      `LOCATION: ${location ?? '(none)'}`,
      `TIME: ${time ?? '(none)'}`,
      `AUTO_RETRIEVED_CONTEXT:\n${formatRetrievedPromptBlock(retrieved)}`,
      `UPCOMING_EVENTS:\n${formatUpcomingPromptBlock(retrieved.upcomingEvents)}`,
      `PEOPLE_DOSSIERS:\n${formatPeoplePromptBlock(scrapedPeople)}`,
    ].join('\n\n');
    try {
      const reply = await openRouterChat(
        [
          { role: 'system', content: EVENTS_PLANNER_PROMPT },
          { role: 'user', content: userPrompt },
        ],
        {
          apiKey: deps.openrouterApiKey,
          model: deps.model,
          fetchFn: deps.fetchFn,
          temperature: 0.1,
          maxTokens: 1200,
          emptyResponseMessage: 'Event planner returned an empty response.',
        },
      );
      plan = parseEventActionPlan(reply, time);
    } catch {
      plan = null;
    }
  }

  if (!plan) {
    plan = fallbackEventPlan(context, scrapedPeople, location, time);
  }

  if (isWriteAction(plan.action) && !allowWrites) {
    return {
      action: plan.action,
      output: 'Luma write commands are disabled in DM temp mode. Run `/events` in a server channel.',
      ephemeral: true,
      people: scrapedPeople,
      plan,
    };
  }

  if (plan.action === 'clarify') {
    const peopleTable = formatPeopleTable(scrapedPeople);
    return {
      action: 'clarify',
      output: peopleTable ? `${plan.question}\n\n${peopleTable}` : plan.question,
      people: scrapedPeople,
      plan,
    };
  }

  if (plan.action === 'list') {
    const filter = plan.filter ?? 'upcoming';
    const limit = plan.limit ?? 15;
    const result =
      filter === 'upcoming' && limit <= 15 && allowAutoRetrieve && upcomingResult.entries.length > 0
        ? { entries: upcomingResult.entries.slice(0, limit), hasMore: false }
        : await deps.luma.listEvents({ filter, limit, now });
    const label = filter === 'past' ? 'Past events' : filter === 'all' ? 'All events' : 'Upcoming events';
    const parts = [formatEventList(result.entries, label)];
    const peopleTable = formatPeopleTable(scrapedPeople);
    if (peopleTable) parts.push(peopleTable);
    return {
      action: 'list',
      output: parts.join('\n\n'),
      events: result.entries,
      people: scrapedPeople,
      plan,
    };
  }

  if (plan.action === 'calendar') {
    const calendar = await deps.luma.getCalendar();
    return {
      action: 'calendar',
      output: formatCalendarInfo(calendar),
      people: scrapedPeople,
      plan,
    };
  }

  if (plan.action === 'view') {
    const event = await deps.luma.getEvent(plan.event);
    const parts = [formatEventDetail(event)];
    let guests: LumaGuest[] | undefined;
    if (plan.includeGuests) {
      const guestRes = await deps.luma.listGuests(event.id, { limit: 25 });
      guests = guestRes.entries;
      parts.push(formatGuestList(guestRes.entries, event.id));
    }
    const peopleTable = formatPeopleTable(scrapedPeople);
    if (peopleTable) parts.push(peopleTable);
    return {
      action: 'view',
      output: parts.join('\n\n'),
      ephemeral: true,
      event,
      ...(guests ? { guests } : {}),
      people: scrapedPeople,
      plan,
    };
  }

  if (plan.action === 'guests') {
    const res = await deps.luma.listGuests(plan.event, {
      status: plan.status,
      limit: plan.limit ?? 25,
    });
    const parts = [formatGuestList(res.entries, res.eventId)];
    const peopleTable = formatPeopleTable(scrapedPeople);
    if (peopleTable) parts.push(peopleTable);
    return {
      action: 'guests',
      output: parts.join('\n\n'),
      ephemeral: true,
      guests: res.entries,
      people: scrapedPeople,
      plan,
    };
  }

  const resolveNowKeyword = (value: string | undefined): string | undefined => {
    if (!value) return value;
    return /^(?:right\s+)?now$/i.test(value.trim()) ? now.toISOString() : value;
  };
  const explicitMeetingUrl = location && /^https?:\/\//i.test(location) ? location : undefined;
  const explicitAddress = location && !explicitMeetingUrl ? location : undefined;

  if (plan.action === 'create') {
    const inviteEmails = new Set<string>(plan.inviteEmails ?? []);
    if (inviteEmails.size > 0 && plan.inviteMessage && plan.inviteMessage.length > 200) {
      throw new LumaResolveError('Invite message must be at most 200 characters.');
    }
    const joinedDescription = buildJoinedDescription(plan.description, scrapedPeople);
    const event = await deps.luma.createEvent({
      name: plan.name,
      startAt: resolveNowKeyword(plan.startAt)!,
      endAt: resolveNowKeyword(plan.endAt),
      timezone: plan.timezone,
      location: plan.location ?? explicitAddress,
      meetingUrl: plan.meetingUrl ?? explicitMeetingUrl,
      description: joinedDescription,
      visibility: plan.visibility,
      maxCapacity: plan.maxCapacity,
    });

    let invited = 0;
    let skipped: LumaSkippedGuest[] = [];
    const invitedSet = new Set<string>();
    if (inviteEmails.size > 0) {
      const inviteRes = await deps.luma.inviteGuests(
        event.id,
        [...inviteEmails].map((email) => ({ email })),
        { message: plan.inviteMessage },
      );
      invited = inviteRes.invited;
      skipped = inviteRes.skipped;
      const skippedEmails = new Set(skipped.map((s) => s.email?.toLowerCase()).filter(Boolean));
      for (const email of inviteEmails) {
        if (!skippedEmails.has(email)) invitedSet.add(email);
      }
    }

    const unemailedPeople = scrapedPeople.filter((p) => !p.email);
    const parts = [`Created Luma event:\n\n${formatEventDetail(event)}`];
    if (inviteEmails.size > 0) {
      const skippedNote = skipped.length ? ` (${skipped.length} skipped)` : '';
      parts.push(`Sent ${invited} Luma invite(s)${skippedNote}.`);
    }
    const peopleTable = formatPeopleTable(scrapedPeople, invitedSet);
    if (peopleTable) parts.push(peopleTable);

    return {
      action: 'create',
      output: parts.join('\n\n'),
      event,
      people: scrapedPeople,
      plan,
      invited,
      skipped,
      unemailedPeople,
    };
  }

  if (plan.action === 'update') {
    const inviteEmails = new Set<string>(plan.inviteEmails ?? []);
    if (inviteEmails.size > 0 && plan.inviteMessage && plan.inviteMessage.length > 200) {
      throw new LumaResolveError('Invite message must be at most 200 characters.');
    }
    let baseDescription = plan.description;
    if (baseDescription === undefined && scrapedPeople.length > 0) {
      const existing = await deps.luma.getEvent(plan.event);
      baseDescription = existing.description_md ?? existing.description ?? undefined;
    }
    const joinedDescription =
      baseDescription !== undefined || scrapedPeople.length > 0
        ? baseDescription === '' && scrapedPeople.length === 0
          ? ''
          : buildJoinedDescription(baseDescription, scrapedPeople)
        : undefined;
    const updateStartAt = resolveNowKeyword(plan.startAt ?? time);
    const updateLocation = plan.location ?? explicitAddress;
    const updateMeetingUrl = plan.meetingUrl !== undefined ? plan.meetingUrl : explicitMeetingUrl;
    const hasEventFieldUpdate = Boolean(
      plan.name ||
        updateStartAt ||
        plan.endAt ||
        plan.timezone ||
        updateLocation ||
        updateMeetingUrl !== undefined ||
        joinedDescription !== undefined ||
        plan.visibility ||
        plan.maxCapacity !== undefined,
    );
    const event = hasEventFieldUpdate
      ? await deps.luma.updateEvent(plan.event, {
          name: plan.name,
          startAt: updateStartAt,
          endAt: resolveNowKeyword(plan.endAt),
          timezone: plan.timezone,
          location: updateLocation,
          meetingUrl: updateMeetingUrl,
          description: joinedDescription,
          visibility: plan.visibility,
          maxCapacity: plan.maxCapacity,
        })
      : await deps.luma.getEvent(plan.event);

    let invited = 0;
    let skipped: LumaSkippedGuest[] = [];
    const invitedSet = new Set<string>();
    if (inviteEmails.size > 0) {
      const inviteRes = await deps.luma.inviteGuests(
        event.id,
        [...inviteEmails].map((email) => ({ email })),
        { message: plan.inviteMessage },
      );
      invited = inviteRes.invited;
      skipped = inviteRes.skipped;
      const skippedEmails = new Set(skipped.map((s) => s.email?.toLowerCase()).filter(Boolean));
      for (const email of inviteEmails) {
        if (!skippedEmails.has(email)) invitedSet.add(email);
      }
    }

    const parts = [`Updated Luma event:\n\n${formatEventDetail(event)}`];
    if (inviteEmails.size > 0) {
      const skippedNote = skipped.length ? ` (${skipped.length} skipped)` : '';
      parts.push(`Sent ${invited} Luma invite(s)${skippedNote}.`);
    }
    const peopleTable = formatPeopleTable(scrapedPeople, invitedSet);
    if (peopleTable) parts.push(peopleTable);

    return {
      action: 'update',
      output: parts.join('\n\n'),
      event,
      people: scrapedPeople,
      plan,
      invited,
      skipped,
      unemailedPeople: scrapedPeople.filter((p) => !p.email),
    };
  }

  if (plan.action === 'invite') {
    const emailSet = new Set<string>(plan.emails.map((e) => e.toLowerCase()));
    for (const p of scrapedPeople) {
      if (p.email) emailSet.add(p.email.toLowerCase());
    }
    const guests = [...emailSet].map((email) => ({ email }));
    if (guests.length === 0) {
      throw new LumaResolveError('No email addresses found in `$people` or scraped profiles to invite.');
    }
    const res = await deps.luma.inviteGuests(plan.event, guests, { message: plan.message });
    const skippedEmails = new Set(res.skipped.map((s) => s.email?.toLowerCase()).filter(Boolean));
    const invitedSet = new Set([...emailSet].filter((e) => !skippedEmails.has(e)));
    const skippedNote = res.skipped.length ? ` (${res.skipped.length} skipped)` : '';
    const parts = [`Sent ${res.invited} Luma invite(s) for \`${res.eventId}\`${skippedNote}.`];
    const peopleTable = formatPeopleTable(scrapedPeople, invitedSet);
    if (peopleTable) parts.push(peopleTable);
    return {
      action: 'invite',
      output: parts.join('\n\n'),
      people: scrapedPeople,
      plan,
      invited: res.invited,
      skipped: res.skipped,
      unemailedPeople: scrapedPeople.filter((p) => !p.email),
    };
  }

  if (plan.action === 'add_guest') {
    const res = await deps.luma.addGuests(plan.event, plan.guests, {
      approvalStatus: plan.approvalStatus,
    });
    const skippedNote = res.skipped.length ? ` (${res.skipped.length} skipped)` : '';
    const parts = [`Added ${res.added} guest(s) to \`${res.eventId}\`${skippedNote}.`];
    const peopleTable = formatPeopleTable(scrapedPeople);
    if (peopleTable) parts.push(peopleTable);
    return {
      action: 'add_guest',
      output: parts.join('\n\n'),
      people: scrapedPeople,
      plan,
      skipped: res.skipped,
    };
  }

  // guest_status
  const res = await deps.luma.updateGuestStatus(plan.event, plan.guest, plan.status, {
    message: plan.message,
  });
  return {
    action: 'guest_status',
    output: `Updated guest \`${safe(res.guest)}\` on \`${res.eventId}\` → **${res.status}**.`,
    people: scrapedPeople,
    plan,
  };
}
